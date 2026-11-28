#!/usr/bin/env python3
"""Fast unit tests for the project-owned helper fs-ops extension.

Executes the exact combined helper bundle the broker builds (upstream source
plus the extension appended after the body) in an isolated module namespace,
then drives fs/rename and fs/remove through a stub server bound to a private
temp workspace. No preview, no SSH, no Docker.
"""

import hashlib
import json
import os
import pathlib
import stat
import sys
import tempfile
import types
import unittest

REPO = pathlib.Path(__file__).resolve().parents[2]
CANDIDATE = pathlib.Path(os.environ.get(
    'AGENT_STUDIO_HELPER_CANDIDATE',
    REPO / 'artifacts/m1/t103/fixture-9teakpr5/runtime/node_modules/dsh-ssh-remote'))
UPSTREAM = CANDIDATE / 'helper/dsh_remote_helper.py'
HELPER_SKIP = None if UPSTREAM.is_file() else (
    f'dsh-ssh-remote helper candidate not found at {CANDIDATE}; '
    'set AGENT_STUDIO_HELPER_CANDIDATE to an unpacked 0.13.3 release')
EXT = REPO / 'profiles/agent-studio-preview/remote-helper-ext/studio_fs_ext.py'


def load_combined():
    upstream = UPSTREAM.read_bytes().decode('utf-8')
    ext = EXT.read_bytes().decode('utf-8')
    bundled = upstream.rstrip('\n') + '\n\n' + ext.strip('\n') + '\n'
    module = types.ModuleType('bundled_helper_test')
    module.__file__ = str(UPSTREAM)
    exec(compile(bundled, '<bundled:test>', 'exec'), module.__dict__)
    return module


class StubServer:
    """The ext functions only need Server.workspace, its resources lock and
    the upstream dispatch's initialization flag."""

    initialized = True

    def __init__(self, workspace):
        self._workspace = workspace

    class _Lock:
        def __enter__(self):
            return None

        def __exit__(self, *args):
            return False

    resources_lock = _Lock()

    def ensure_open(self):
        return None

    def workspace(self, params):
        return self._workspace


@unittest.skipIf(HELPER_SKIP is not None, HELPER_SKIP or '')
class StudioFsExtTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_combined()
        cls.upstream_sha = hashlib.sha256(UPSTREAM.read_bytes()).hexdigest()
        cls.ext_sha = hashlib.sha256(EXT.read_bytes()).hexdigest()

    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix='studio-fs-ext-'))
        self.ws = self.mod.Workspace(str(self.root), 'workspace-write')
        self.server = StubServer(self.ws)

    def tearDown(self):
        self.ws.close()
        for child in self.root.iterdir():
            if child.is_dir() and not child.is_symlink():
                import shutil
                shutil.rmtree(child)
            else:
                child.unlink()
        self.root.rmdir()

    def call(self, method, params):
        return self.mod.Server.dispatch(self.server, method, params)

    def test_extension_patch_is_loaded_and_versioned(self):
        self.assertTrue(getattr(self.mod.Server, '_studio_fs_ext', False))
        info = self.call('ext/info', {'workspaceId': 'w1'})
        self.assertEqual(info['extension'], 'agent-studio-fs-ops')
        self.assertEqual(info['version'], 1)

    def test_rename_moves_file_on_disk(self):
        (self.root / 'old.txt').write_text('payload', encoding='utf-8')
        result = self.call('fs/rename', {'workspaceId': 'w1', 'path': 'old.txt', 'name': 'new.txt'})
        self.assertEqual(result['path'], 'new.txt')
        self.assertFalse((self.root / 'old.txt').exists())
        self.assertEqual((self.root / 'new.txt').read_text(encoding='utf-8'), 'payload')

    def test_rename_refuses_taken_destination_without_touching_it(self):
        (self.root / 'a.txt').write_text('A', encoding='utf-8')
        (self.root / 'b.txt').write_text('B', encoding='utf-8')
        with self.assertRaises(self.mod.RpcError) as caught:
            self.call('fs/rename', {'workspaceId': 'w1', 'path': 'a.txt', 'name': 'b.txt'})
        self.assertEqual(caught.exception.code, 'E_EXISTS')
        self.assertEqual((self.root / 'a.txt').read_text(encoding='utf-8'), 'A')
        self.assertEqual((self.root / 'b.txt').read_text(encoding='utf-8'), 'B')

    def test_rename_unicode_and_nested(self):
        (self.root / 'dir').mkdir()
        (self.root / 'dir' / '旧-文件.txt').write_text('内容', encoding='utf-8')
        result = self.call('fs/rename', {'workspaceId': 'w1', 'path': 'dir/旧-文件.txt', 'name': '新-名.txt'})
        self.assertEqual(result['path'], 'dir/新-名.txt')
        self.assertEqual((self.root / 'dir' / '新-名.txt').read_text(encoding='utf-8'), '内容')

    def test_rename_symlink_row_moves_the_link_only(self):
        target = self.root / 'real.txt'
        target.write_text('keep', encoding='utf-8')
        (self.root / 'link').symlink_to(target)
        self.call('fs/rename', {'workspaceId': 'w1', 'path': 'link', 'name': 'moved-link'})
        self.assertFalse((self.root / 'link').exists())
        self.assertTrue((self.root / 'moved-link').is_symlink())
        self.assertEqual(target.read_text(encoding='utf-8'), 'keep')

    def test_rename_rejections(self):
        (self.root / 'x.txt').write_text('x', encoding='utf-8')
        for params, code in [
                ({'path': '', 'name': 'root'}, 'E_INVALID_PARAMS'),
                ({'path': 'x.txt', 'name': '..'}, 'E_INVALID_NAME'),
                ({'path': 'x.txt', 'name': 'a/b'}, 'E_INVALID_NAME'),
                ({'path': 'x.txt', 'name': ''}, 'E_INVALID_NAME'),
                ({'path': 'missing.txt', 'name': 'y.txt'}, 'E_NOT_FOUND')]:
            with self.assertRaises(self.mod.RpcError) as caught:
                self.call('fs/rename', {'workspaceId': 'w1', **params})
            self.assertEqual(caught.exception.code, code, params)

    def test_remove_file_and_directory_recursively(self):
        (self.root / 'file.txt').write_text('gone', encoding='utf-8')
        nested = self.root / 'tree' / 'deep'
        nested.mkdir(parents=True)
        (nested / 'leaf.txt').write_text('leaf', encoding='utf-8')
        (self.root / 'tree' / 'top.txt').write_text('top', encoding='utf-8')
        self.call('fs/remove', {'workspaceId': 'w1', 'path': 'file.txt'})
        self.assertFalse((self.root / 'file.txt').exists())
        self.call('fs/remove', {'workspaceId': 'w1', 'path': 'tree'})
        self.assertFalse((self.root / 'tree').exists())

    def test_remove_symlink_row_keeps_target(self):
        target = self.root / 'data.txt'
        target.write_text('precious', encoding='utf-8')
        (self.root / 'alias').symlink_to(target)
        self.call('fs/remove', {'workspaceId': 'w1', 'path': 'alias'})
        self.assertFalse((self.root / 'alias').exists())
        self.assertEqual(target.read_text(encoding='utf-8'), 'precious')

    def test_remove_rejections(self):
        (self.root / 'keep.txt').write_text('keep', encoding='utf-8')
        for params, code in [
                ({'path': ''}, 'E_INVALID_PARAMS'),
                ({'path': 'missing.txt'}, 'E_NOT_FOUND')]:
            with self.assertRaises(self.mod.RpcError) as caught:
                self.call('fs/remove', {'workspaceId': 'w1', **params})
            self.assertEqual(caught.exception.code, code, params)
        self.assertTrue((self.root / 'keep.txt').exists())

    def test_unknown_method_still_refused_by_upstream(self):
        with self.assertRaises(self.mod.RpcError) as caught:
            self.call('fs/destroy-everything', {'workspaceId': 'w1'})
        self.assertEqual(caught.exception.code, 'E_METHOD_NOT_FOUND')

    def test_read_only_workspace_refuses_mutations(self):
        ws = self.mod.Workspace(str(self.root), 'read-only')
        try:
            server = StubServer(ws)
            (self.root / 'f.txt').write_text('x', encoding='utf-8')
            for method, params in [('fs/rename', {'path': 'f.txt', 'name': 'g.txt'}),
                                   ('fs/remove', {'path': 'f.txt'})]:
                with self.assertRaises(self.mod.RpcError) as caught:
                    self.mod.Server.dispatch(server, method, {'workspaceId': 'w1', **params})
                self.assertEqual(caught.exception.code, 'E_PERMISSION_DENIED')
            self.assertTrue((self.root / 'f.txt').exists())
        finally:
            ws.close()

    def test_bundled_digest_chain(self):
        upstream = UPSTREAM.read_bytes().decode('utf-8')
        ext = EXT.read_bytes().decode('utf-8')
        combined = (upstream.rstrip('\n') + '\n\n' + ext.strip('\n') + '\n').encode('utf-8')
        # The upstream portion keeps its pinned digest; the extension is the
        # only appended delta and carries its own locked digest.
        self.assertEqual(hashlib.sha256(upstream.encode('utf-8')).hexdigest(), self.upstream_sha)
        self.assertEqual(hashlib.sha256(ext.encode('utf-8')).hexdigest(), self.ext_sha)
        self.assertNotEqual(hashlib.sha256(combined).hexdigest(), self.upstream_sha)


if __name__ == '__main__':
    unittest.main()
