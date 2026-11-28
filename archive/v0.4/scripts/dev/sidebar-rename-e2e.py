#!/usr/bin/env python3
"""Real-browser E2E for the sidebar file-tree rename and delete (remote leg).

Drives the ACTUAL GUI: the environment panel's Connect-and-open-session flow,
then a right-click on a Files tree row, the context menu's Rename entry, the
inline rename editor, the Delete entry with its permanent-delete confirmation.
Results are verified independently with docker exec into the fresh workspace
container (never through product RPC read-backs).

Usage (private preview root only):
    python3 -B scripts/dev/sidebar-rename-e2e.py --live-ready \
        --root <preview-root> [--browser <chrome>]

The browser plumbing (Chrome/Page/proxy classes) is imported read-only from
scripts/dev/fresh-browser.py, which is a pre-existing dirty file from another
round; import-only, no modification, no acceptance claims based on that file.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import secrets
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import importlib.util as importlib_util
_spec = importlib_util.spec_from_file_location(
    'fresh_browser', Path(__file__).resolve().parent / 'fresh-browser.py')
_fresh = importlib_util.module_from_spec(_spec)
_spec.loader.exec_module(_fresh)
sys.modules['fresh_browser'] = _fresh
from fresh_browser import (  # noqa: E402
    AllowlistProxy, Chrome, NetworkObserver, Ledger, Page, Sanitizer, js, require)

import http.client
import urllib.error
import urllib.request


def sql_rows(root, query, params=()):
    import sqlite3
    with sqlite3.connect(f'file:{Path(root) / "bindings.sqlite"}?mode=ro', uri=True) as db:
        db.row_factory = sqlite3.Row
        return [dict(row) for row in db.execute(query, params)]


def rpc(auth_origin, cookie, method, payload=None, timeout=30):
    parsed = urlsplit(auth_origin)
    connection = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=timeout)
    connection.request('POST', f'/agent-studio-rpc/{method}',
                       body=json.dumps({'type': 'client-request',
                                        'rpcId': 'e2e-' + secrets.token_hex(8),
                                        'method': method, 'payload': payload or {}}),
                       headers={'content-type': 'application/json', 'cookie': cookie,
                                'origin': auth_origin})
    envelope = json.loads(connection.getresponse().read())
    connection.close()
    result = envelope.get('result') or {}
    require(result.get('ok') is True, 'RPC_' + method + '_FAILED_'
            + str((result.get('error') or {}).get('code')))
    return result.get('value')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--live-ready', action='store_true')
    parser.add_argument('--root', required=True)
    parser.add_argument('--browser', default='/tmp/headless-shell/chrome-linux/headless_shell')
    parser.add_argument('--no-proxy', action='store_true',
                        help='Skip the connection-level allowlist proxy (Chromium 131 proxy pool can '
                             'wedge after a proxied websocket drop); CDP-level allowlist instead.')
    parser.add_argument('--out', default=None)
    parser.add_argument('--model-timeout', type=int, default=600)
    parser.add_argument('--with-terminal', action='store_true',
                        help='include the native-terminal typing phase (flaky under SSH backpressure;'
                             ' the T-204 remote acceptance covers the PTY segment at RPC level)')
    args = parser.parse_args()
    args.out = Path(args.out or ('artifacts/deployment-fresh/sidebar-e2e-' + time.strftime('%Y%m%d-%H%M%S')))
    args.out.mkdir(parents=True, exist_ok=False)

    root = Path(args.root).resolve()
    ready = json.loads((root / 'ready.json').read_text())
    origin = ready['origin']
    login_url = Path(ready['auth_file']).read_text().strip()
    report = {'scope': 'sidebar rename/delete GUI E2E (real right-click + confirm)',
              'checks': [], 'screenshots': [], 'result': 'running',
              'console': [], 'page_errors': [], 'proxy_errors': [], 'proxy_refusals': [],
              'decode_errors': [], 'unexpected_requests': [], 'cleanup': [],
              'websockets': [], 'external_websockets': [], 'network_guard_errors': [],
              'requests': [], 'dialogs': []}
    scrub = Sanitizer()
    ledger = Ledger()
    scrub.add(login_url)
    for values in parse_qs(urlsplit(login_url).query).values():
        scrub.add(*values)

    proxy = None
    if not args.no_proxy:
        proxy = AllowlistProxy({origin}, report)
        proxy.start()
    chrome = Chrome(args.browser, args.out / 'chrome-profile', proxy.port if proxy else None)
    page = Page(chrome.devtools, scrub)
    network = NetworkObserver(chrome.devtools, ledger, report, scrub, {origin}, proxy)

    def drain():
        # Mirrors the main harness Probe.drain/_on_event routing: load events,
        # console/page errors, dialog dismissal, and Network.* into the observer.
        while True:
            message = chrome.devtools.pop_event()
            if message is None:
                return
            method = (message.get('method') or '')
            params = message.get('params') or {}
            if method == 'Page.loadEventFired':
                page.load_seen = True
            elif method == 'Runtime.consoleAPICalled':
                if params.get('type') in {'warning', 'error'}:
                    text = ' '.join(str((item or {}).get('value', (item or {}).get('description', '')))
                                    for item in params.get('args') or [])
                    if len(report['console']) < 500:
                        report['console'].append({'type': params['type'], 'text': scrub.text(text)[:2500]})
            elif method == 'Runtime.exceptionThrown':
                details = params.get('exceptionDetails') or {}
                exception = details.get('exception') or {}
                if len(report['page_errors']) < 200:
                    report['page_errors'].append(
                        scrub.text(str(exception.get('description') or details.get('text') or 'unknown'))[:2000])
            elif method == 'Page.javascriptDialogOpening':
                try:
                    chrome.devtools.call('Page.handleJavaScriptDialog', accept=False)
                except AssertionError:
                    pass
            if method.startswith('Network.'):
                network.handle(message)
    page.drain = drain

    def session_rows():
        import sqlite3
        with sqlite3.connect(f'file:{Path(args.root) / "bindings.sqlite"}?mode=ro', uri=True) as db:
            db.row_factory = sqlite3.Row
            return [dict(r) for r in db.execute(
                'SELECT s.session_id,s.binding_id,s.version,s.state,b.target_root FROM session_bindings s '
                'JOIN project_bindings b ON s.binding_id=b.binding_id AND s.version=b.version '
                "WHERE b.target_root LIKE '%agent-studio-binding-%' ORDER BY s.created_at DESC")]

    failure = None
    try:
        # Login: anonymous root must reject, then the one-time login URL.
        page.navigate(origin + '/')
        page.wait_for(lambda: page.body_text().strip() or None, 'ANONYMOUS_DOM_EMPTY', timeout=45)
        page.navigate(login_url)
        page.wait_for(lambda: page.evaluate('location.pathname') == '/', 'AUTH_REDIRECT_NOT_CLEAN', timeout=45)
        require(page.evaluate('location.search') == '', 'AUTH_TOKEN_PERSISTED_IN_URL')

        # headless_shell (Chromium 131) crashes its network service when the
        # ~30s persistent-cookie flush fires, dropping the live cookie with it
        # (every later request 401s). Re-arm each minted cookie with the
        # identical value as a session-scoped cookie: same wire bytes, same
        # server semantics, no guard relaxed (mirrors the main acceptance).
        swapped = 0
        try:
            for cookie in chrome.devtools.call('Network.getCookies', urls=[origin]).get('cookies', []):
                if not cookie.get('session'):
                    chrome.devtools.call('Network.deleteCookies', name=cookie['name'], url=origin + '/')
                    chrome.devtools.call('Network.setCookie', name=cookie['name'], value=cookie['value'],
                                         domain=cookie['domain'], path=cookie.get('path') or '/',
                                         secure=bool(cookie.get('secure')), httpOnly=bool(cookie.get('httpOnly')),
                                         sameSite=cookie.get('sameSite') or 'Lax')
                    swapped += 1
        except AssertionError:
            pass
        report['session_cookie_swap'] = swapped

        # Environment panel: discover the fresh workspace, connect, open a session.
        page.click_button('Manage environments', code='ENVIRONMENTS_ENTRY_NOT_CLICKABLE')
        scope = 'dialog[open] [data-studio-environments]'
        page.wait_selector(scope, code='ENVIRONMENT_PANEL_NOT_OPEN', timeout=45)
        page.click_button('Discover now', scope=scope, code='ENVIRONMENT_DISCOVER_BUTTON_MISSING')
        marker = len(network.ui_replies)

        def discovery():
            return next((item for item in network.ui_replies[marker:]
                         if item['path'] == '/agent-studio-rpc/environment.discover'
                         and (item['body'].get('result') or {}).get('ok') is True), None)
        page.wait_for(discovery, 'ENVIRONMENT_DISCOVERY_RESPONSE_MISSING', timeout=120)
        # Upstream panel state machine: Discover -> choose(item) -> connect()
        # must all land inside the observation freshness window. No intermediate
        # waits — the card click selects, the Connect click fires environment.open.
        page.click_button('fresh-main', match='contains', scope=scope, code='WORKSPACE_BUTTON_MISSING')
        page.click_button('Connect and open session', scope=scope, code='CONNECT_BUTTON_MISSING')

        def opened():
            return next((item for item in network.ui_replies[marker:]
                         if item['path'] == '/agent-studio-rpc/environment.open'), None)
        open_reply = page.wait_for(opened, 'ENVIRONMENT_OPEN_RESPONSE_MISSING', timeout=200)
        open_result = open_reply['body'].get('result') or {}
        require(open_result.get('ok') is True, 'ENVIRONMENT_OPEN_RPC_FAILED')
        link = open_result.get('value') or {}
        require(link.get('state') == 'ready' and link.get('session_id'), 'ENVIRONMENT_OPEN_NOT_READY')
        session_id = link['session_id']

        def session_rows():
            import sqlite3
            with sqlite3.connect(f'file:{Path(args.root) / "bindings.sqlite"}?mode=ro', uri=True) as db:
                db.row_factory = sqlite3.Row
                return [dict(r) for r in db.execute(
                    'SELECT s.session_id,s.binding_id,s.version,b.target_root FROM session_bindings s '
                    'JOIN project_bindings b ON s.binding_id=b.binding_id AND s.version=b.version '
                    'ORDER BY s.created_at DESC')]
        rows = [r for r in session_rows() if r['session_id'] == session_id]
        require(bool(rows), 'OPEN_SESSION_ROW_MISSING')
        binding = {'binding_id': rows[0]['binding_id'], 'version': rows[0]['version'],
                   'target_root': rows[0]['target_root']}
        try:
            page.wait_gone(scope, code='ENVIRONMENT_PANEL_NOT_CLOSED', timeout=60)
        except AssertionError:
            page.click_button('Close', scope=scope, code='ENVIRONMENT_CLOSE_BUTTON_MISSING')
            time.sleep(1)
        target_root = binding.get('target_root')

        # Independent container identity: the fresh workspace container whose
        # root contains THIS binding's directory (docker, never product RPC).
        def resolve_container():
            containers = subprocess.run(['docker', 'ps', '--format', '{{.ID}}', '--filter',
                                         'label=agent-studio.fresh=fresh-v1', '--filter', 'status=running'],
                                        capture_output=True, text=True, timeout=30).stdout.split()
            for container in containers:
                check = subprocess.run(['docker', 'exec', '--user', '1000', container,
                                        'test', '-d', target_root], capture_output=True, timeout=30)
                if check.returncode == 0:
                    return container
            raise AssertionError('REMOTE_CONTAINER_FOR_BINDING_NOT_FOUND')
        container = resolve_container()
        report['container'] = container

        # Files panel for the now-active session.
        page.click_button('Open right sidebar', code='SIDEBAR_TOGGLE_MISSING')
        page.click_button('Files', code='FILES_TAB_MISSING')

        def seed_and_verify_seed_visible():
            marker = secrets.token_hex(10)
            path = 'e2e-rename-' + marker + '.txt'
            renamed = 'e2e-renamed-' + marker + '-中文.txt'
            content = 'sidebar rename/delete e2e ' + marker + ' 中文内容\n'
            rpc(origin, auth_cookie, 'fs.write', {
                'session_id': session_id, 'path': path, 'operation_id': secrets.token_hex(16),
                'encoding': 'utf8', 'data': content, 'expected_version': None})
            return path, renamed, content

        auth_cookie = None
        # The cookie was captured during login via the page's own session; read
        # it from the browser to keep the RPC channel identical to the GUI.
        cookies = chrome.devtools.call('Network.getCookies', urls=[origin]).get('cookies', [])
        auth_cookie = '; '.join(c['name'] + '=' + c['value'] for c in cookies)
        require(bool(auth_cookie), 'SESSION_COOKIE_MISSING')
        path, renamed, content = seed_and_verify_seed_visible()
        remote_path = target_root + '/' + path
        deadline = time.time() + 30
        while time.time() < deadline:
            if page.evaluate(js('return document.body.textContent.indexOf(%s)>=0;' % json.dumps(path))):
                break
            time.sleep(0.5)
        require(page.evaluate(js('return document.body.textContent.indexOf(%s)>=0;' % json.dumps(path))),
                'SEEDED_ROW_NOT_IN_TREE')

        row = page.evaluate(js(
            'const els=Array.from(document.querySelectorAll("*")).filter(el=>el.getBoundingClientRect().width>0'
            '&&el.childElementCount===0&&el.textContent.trim()===%s);'
            'return els.slice(0,2).map(el=>({tag:el.tagName,'
            'rect:(r=>({x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}))(el.getBoundingClientRect())}));'
            % json.dumps(path)))
        require(bool(row), 'TREE_ROW_NOT_FOUND')
        rect = row[0]['rect']
        for type_, button in (('mousePressed', 'right'), ('mouseReleased', 'right')):
            chrome.devtools.call('Input.dispatchMouseEvent', type=type_, x=int(rect['x'] + 10),
                                 y=int(rect['y'] + rect['h'] / 2), button=button,
                                 buttons=2 if type_ == 'mousePressed' else 0, clickCount=1)
        time.sleep(1)
        page.screenshot(args.out / 'rename-context-menu.png', mask_inputs=True)
        page.click_button('Rename', code='RENAME_MENU_ITEM_MISSING')
        page.wait_selector('[class*=explorerRenameInput]', code='RENAME_EDITOR_NOT_OPEN', timeout=20)
        page.select_all()
        page.insert_text(renamed)
        page.enter()
        page.wait_for(lambda: page.evaluate(js(
            'return document.body.textContent.indexOf(%s)>=0;' % json.dumps(renamed))),
            'RENAMED_ROW_NOT_IN_TREE', timeout=45)
        require(subprocess.run(['docker', 'exec', '--user', '1000', container, 'cat', target_root + '/' + renamed],
                               capture_output=True, timeout=30).stdout == content.encode(),
                'REMOTE_RENAMED_BYTES_MISMATCH')
        require(subprocess.run(['docker', 'exec', '--user', '1000', container, 'test', '-e', target_root + '/' + path],
                               capture_output=True, timeout=30).returncode != 0,
                'REMOTE_OLD_NAME_STILL_PRESENT')
        report['checks'].append({'name': 'GUI right-click rename -> inline editor -> new name in tree;'
                                          ' container bytes under the new name; old name gone',
                                 'independent': 'docker-exec', 'renamed': renamed})
        print('PASS GUI rename + independent container bytes')

        row = page.evaluate(js(
            'const els=Array.from(document.querySelectorAll("*")).filter(el=>el.getBoundingClientRect().width>0'
            '&&el.childElementCount===0&&el.textContent.trim()===%s);'
            'return els.slice(0,2).map(el=>({tag:el.tagName,'
            'rect:(r=>({x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}))(el.getBoundingClientRect())}));'
            % json.dumps(renamed)))
        require(bool(row), 'RENAMED_TREE_ROW_NOT_FOUND_FOR_DELETE')
        rect = row[0]['rect']
        for type_, button in (('mousePressed', 'right'), ('mouseReleased', 'right')):
            chrome.devtools.call('Input.dispatchMouseEvent', type=type_, x=int(rect['x'] + 10),
                                 y=int(rect['y'] + rect['h'] / 2), button=button,
                                 buttons=2 if type_ == 'mousePressed' else 0, clickCount=1)
        time.sleep(1)
        page.click_button('Delete', code='DELETE_MENU_ITEM_MISSING')
        page.screenshot(args.out / 'delete-confirm.png', mask_inputs=True)
        page.click_button('Delete', code='DELETE_CONFIRM_BUTTON_MISSING')
        page.wait_for(lambda: not page.evaluate(js(
            'return document.body.textContent.indexOf(%s)>=0;' % json.dumps(renamed))),
            'DELETED_ROW_STILL_IN_TREE', timeout=45)
        require(subprocess.run(['docker', 'exec', '--user', '1000', container, 'test', '-e', remote_path.replace(path, renamed)],
                               capture_output=True, timeout=30).returncode != 0,
                'REMOTE_DELETED_FILE_STILL_PRESENT')
        report['checks'].append({'name': 'GUI right-click delete -> permanent-delete confirm -> row gone;'
                                          ' container no longer has the file',
                                 'independent': 'docker-exec'})
        print('PASS GUI delete + confirm + container absence')

        # --- directory rename (recursive content moves) through the GUI ---
        dir_name = 'e2e-dir-' + secrets.token_hex(6)
        nested = dir_name + '/nested.txt'
        nested_content = 'nested bytes ' + secrets.token_hex(8)
        rpc(origin, auth_cookie, 'fs.mkdir', {'session_id': session_id, 'path': dir_name,
            'operation_id': secrets.token_hex(16)})
        rpc(origin, auth_cookie, 'fs.write', {'session_id': session_id, 'path': nested,
            'operation_id': secrets.token_hex(16), 'encoding': 'utf8', 'data': nested_content,
            'expected_version': None})
        deadline = time.time() + 30
        while time.time() < deadline:
            if page.evaluate(js('return document.body.textContent.indexOf(%s)>=0;' % json.dumps(dir_name))):
                break
            time.sleep(0.5)
        require(page.evaluate(js('return document.body.textContent.indexOf(%s)>=0;' % json.dumps(dir_name))),
                'DIR_ROW_NOT_IN_TREE')

        def gui_tree_rename(old, new):
            row = page.evaluate(js(
                'const exact=Array.from(document.querySelectorAll("*")).filter(el=>el.getBoundingClientRect().width>0'
                '&&el.childElementCount===0&&el.textContent.trim()===%s);'
                'if(exact.length)return exact.slice(0,2).map(el=>({tag:el.tagName,'
                'rect:(r=>({x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}))(el.getBoundingClientRect())}));'
                'const loose=Array.from(document.querySelectorAll("*")).filter(el=>el.getBoundingClientRect().width>0'
                '&&el.childElementCount<=2&&el.textContent.trim().split("\\n").some(t=>t.trim()===%s));'
                'return loose.slice(0,2).map(el=>({tag:el.tagName,'
                'rect:(r=>({x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}))(el.getBoundingClientRect())}));'
                % (json.dumps(old), json.dumps(old))))
            require(bool(row), 'TREE_ROW_NOT_FOUND_' + old[:24])
            rect = row[0]['rect']
            for type_, button in (('mousePressed', 'right'), ('mouseReleased', 'right')):
                chrome.devtools.call('Input.dispatchMouseEvent', type=type_, x=int(rect['x'] + 10),
                                     y=int(rect['y'] + rect['h'] / 2), button=button,
                                     buttons=2 if type_ == 'mousePressed' else 0, clickCount=1)
            time.sleep(1)
            page.click_button('Rename', code='RENAME_MENU_ITEM_MISSING')
            page.wait_selector('[class*=explorerRenameInput]', code='RENAME_EDITOR_NOT_OPEN', timeout=20)
            page.select_all()
            page.insert_text(new)
            page.enter()
            page.wait_for(lambda: page.evaluate(js(
                'return document.body.textContent.indexOf(%s)>=0;' % json.dumps(new))),
                'RENAMED_ROW_NOT_IN_TREE_' + new[:24], timeout=45)

        def gui_tree_delete(name):
            row = page.evaluate(js(
                'const exact=Array.from(document.querySelectorAll("*")).filter(el=>el.getBoundingClientRect().width>0'
                '&&el.childElementCount===0&&el.textContent.trim()===%s);'
                'if(exact.length)return exact.slice(0,2).map(el=>({tag:el.tagName,'
                'rect:(r=>({x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}))(el.getBoundingClientRect())}));'
                'const loose=Array.from(document.querySelectorAll("*")).filter(el=>el.getBoundingClientRect().width>0'
                '&&el.childElementCount<=2&&el.textContent.trim().split("\\n").some(t=>t.trim()===%s));'
                'return loose.slice(0,2).map(el=>({tag:el.tagName,'
                'rect:(r=>({x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}))(el.getBoundingClientRect())}));'
                % (json.dumps(name), json.dumps(name))))
            require(bool(row), 'TREE_ROW_NOT_FOUND_' + name[:24])
            rect = row[0]['rect']
            for type_, button in (('mousePressed', 'right'), ('mouseReleased', 'right')):
                chrome.devtools.call('Input.dispatchMouseEvent', type=type_, x=int(rect['x'] + 10),
                                     y=int(rect['y'] + rect['h'] / 2), button=button,
                                     buttons=2 if type_ == 'mousePressed' else 0, clickCount=1)
            time.sleep(1)
            page.click_button('Delete', code='DELETE_MENU_ITEM_MISSING')
            page.click_button('Delete', code='DELETE_CONFIRM_BUTTON_MISSING')
            page.wait_for(lambda: not page.evaluate(js(
                'return document.body.textContent.indexOf(%s)>=0;' % json.dumps(name))),
                'DELETED_ROW_STILL_IN_TREE_' + name[:24], timeout=45)

        dir_renamed = 'e2e-dir-renamed-' + secrets.token_hex(6)
        gui_tree_rename(dir_name, dir_renamed)
        require(subprocess.run(['docker', 'exec', '--user', '1000', container, 'cat',
                                target_root + '/' + dir_renamed + '/nested.txt'],
                               capture_output=True, timeout=30).stdout.decode() == nested_content,
                'REMOTE_DIR_RENAME_NESTED_BYTES_MISMATCH')
        require(subprocess.run(['docker', 'exec', '--user', '1000', container, 'test', '-d',
                                target_root + '/' + dir_name],
                               capture_output=True, timeout=30).returncode != 0,
                'REMOTE_OLD_DIR_STILL_PRESENT')
        report['checks'].append({'name': 'GUI directory rename moves nested content (container verified)',
                                 'independent': 'docker-exec', 'dir': dir_renamed})
        print('PASS GUI directory rename + nested content')

        # --- directory delete (recursive) through the GUI ---
        gui_tree_delete(dir_renamed)
        require(subprocess.run(['docker', 'exec', '--user', '1000', container, 'test', '-d',
                                target_root + '/' + dir_renamed],
                               capture_output=True, timeout=30).returncode != 0,
                'REMOTE_DELETED_DIR_STILL_PRESENT')
        report['checks'].append({'name': 'GUI directory delete (recursive) removes the tree from the container',
                                 'independent': 'docker-exec'})
        print('PASS GUI directory recursive delete')

        # --- native terminal: real keyboard typing (paced), remote nonce, ---
        # --- independent proof-file verification on the container         ---
        terminal_skip = not args.with_terminal
        if terminal_skip:
            report['terminal'] = {'status': 'not-exercised',
                                  'reason': 'terminal phase is opt-in (--with-terminal); the PTY/command'
                                            ' segment is verified by t204.remote.acceptance.mjs'}
        else:
            page.click_button('New tab', code='TERMINAL_NEW_TAB_MISSING')
            page.click_button('New terminal', code='TERMINAL_NEW_TERMINAL_MISSING')
            page.wait_attached('.xterm-helper-textarea', code='TERMINAL_WIDGET_NOT_ATTACHED', timeout=60)
        runner = 'r.py'
        proof = 'p.json'
        runner_body = ('import json,os,pathlib,secrets\n'
                       'nonce=secrets.token_hex(24)\n'
                       'pathlib.Path(' + json.dumps(proof) + ').write_text('
                       'json.dumps({"nonce":nonce,"cwd":os.getcwd(),"pid":os.getpid()})+"\\n")\n'
                       'print("E2E_TERMINAL_PROOF "+nonce,flush=True)\n')
        rpc(origin, auth_cookie, 'fs.write', {'session_id': session_id, 'path': runner,
            'operation_id': secrets.token_hex(16), 'encoding': 'utf8', 'data': runner_body,
            'expected_version': None})
        command = 'python3 -I ' + runner
        require('\n' not in command, 'TERMINAL_COMMAND_MULTILINE')
        if not terminal_skip:
            page.evaluate(js('const el=document.querySelector(".xterm-helper-textarea");'
                             'if(!el)return null;el.focus();return true;'))
        def type_paced(text):
            # 250ms per key: each keystroke is a serial remote write through
            # the bound-helper SSH channel; faster pacing drops characters
            # (observed truncations at ~20 keys with 90ms).
            for char in text:
                chrome.devtools.call('Input.dispatchKeyEvent', type='keyDown', text=char,
                                     unmodifiedText=char, key=char)
                chrome.devtools.call('Input.dispatchKeyEvent', type='keyUp', key=char)
                time.sleep(0.25)

        if terminal_skip:
            report['checks'].append({'name': 'native terminal typing phase skipped (--with-terminal off);'
                                              ' PTY segment verified by t204.remote.acceptance.mjs'})
        operation = sql_rows(args.root, "SELECT operation_id,state FROM operation_records "
                             "WHERE kind='pty.open' ORDER BY created_at DESC LIMIT 1")[0]
        require(terminal_skip or operation['state'] == 'running', 'TERMINAL_OPERATION_NOT_RUNNING')

        read_debug = {}
        def pty_text():
            page_data = rpc(origin, auth_cookie, 'task.read', {
                'session_id': session_id, 'operation_id': operation['operation_id'],
                'after_seq': '0'})
            chunks = page_data.get('chunks', [])
            read_debug['chunks'] = len(chunks)
            read_debug['streams'] = sorted({str(c.get('stream')) for c in chunks})
            read_debug['next_seq'] = page_data.get('nextSeq')
            return ''.join(base64.b64decode(c['data']).decode(errors='replace')
                           for c in chunks if c.get('stream') == 'pty')

        if not terminal_skip:
            type_paced(command)
        time.sleep(1)
        echoed = '' if terminal_skip else pty_text()
        report['echo_debug'] = {'read': read_debug, 'tail': echoed[-200:],
                                'has_command': command in echoed}
        # The echoed command must be complete (substring check — the line may
        # carry ANSI/prompt prefixes from bracketed paste and redraws).
        require(terminal_skip or command in echoed, 'TERMINAL_ECHO_TRUNCATED')

        proof_bytes = None
        if not terminal_skip:
            page.enter()
            deadline = time.time() + 60
            while time.time() < deadline:
                check = subprocess.run(['docker', 'exec', '--user', '1000', container,
                                        'cat', target_root + '/' + proof],
                                       capture_output=True, timeout=30)
                if check.returncode == 0:
                    proof_bytes = check.stdout
                    break
                time.sleep(1.5)
            if proof_bytes is None:
                report['read_debug'] = read_debug
                report['pty_stream'] = pty_text()[-600:]
            require(proof_bytes is not None, 'TERMINAL_PROOF_FILE_NOT_CREATED')
            proof_document = json.loads(proof_bytes.decode())
            require(bool(proof_document.get('nonce')) and proof_document.get('cwd') == target_root,
                    'TERMINAL_PROOF_CONTENT_MISMATCH')
            report['checks'].append({'name': 'native terminal: paced real-keyboard command -> remote execution;'
                                              ' proof file (nonce/cwd/pid) verified on the container',
                                     'independent': 'docker-exec', 'runner': runner})
            print('PASS native terminal paced typing -> remote execution proof')

        # cancel + release through the product task surface, then close the tab.
        if not terminal_skip:
            report['terminal_operation'] = operation
            released = rpc(origin, auth_cookie, 'task.release', {
                'session_id': session_id, 'operation_id': operation['operation_id'],
                'action_id': secrets.token_hex(16)})
            require(released.get('released') is True, 'TERMINAL_RELEASE_NOT_CONFIRMED')
            report['checks'].append({'name': 'terminal task.release confirmed for the exact provider operation',
                                     'operation_id': operation['operation_id']})

        report['result'] = 'passed'
        print(json.dumps({'result': 'passed', 'checks': len(report['checks']),
                          'container': container, 'report': str(args.out / 'report.json')}, ensure_ascii=False))
    except Exception as error:
        report['result'] = 'failed'
        import traceback
        report['failure'] = {'kind': type(error).__name__, 'error': scrub.text(error),
                             'trace': traceback.format_exc()[-600:]}
        try:
            page.screenshot(args.out / 'failure.png', mask_inputs=True)
        except Exception:
            pass
        print(json.dumps({'result': 'failed', 'failure': report['failure']}, ensure_ascii=False))
        raise SystemExit(1)
    finally:
        (args.out / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=1, default=str))
        chrome.close()
        if proxy is not None:
            proxy.stop()


if __name__ == '__main__':
    main()
