# Agent Studio project-owned helper protocol extension. Version 1 (2026-11-05).
#
# This file is NOT part of the upstream dsh-ssh-remote helper: it is appended
# to the bundled helper.py by the central broker/helper-channel build (both
# hash-locked in helper-sources.json and pinned by HELPER_SHA), so it executes
# inside the helper module namespace AFTER the upstream body — Server,
# RpcError, path_parts, fail_os, statmod and os are the upstream globals.
#
# The upstream dispatch (Server.dispatch) is an if-chain ending in
# E_METHOD_NOT_FOUND; this extension wraps it with two additional
# workspace-contained operations that the sidebar file tree needs and the
# upstream protocol lacks:
#
#   fs/rename {workspaceId, path, name} -> {path, displayPath}
#       Renames one tree row WITHIN its directory to `name` (the client
#       contract refuses taken destinations, so the POSIX rename is executed
#       with RENAME_NOREPLACE; an existing destination is never overwritten).
#   fs/remove {workspaceId, path} -> {removed, path}
#       Deletes one tree row: symlinks are unlinked as links, files unlinked,
#       directories removed recursively (entry names only — symlink rows are
#       never followed, so directory cycles are impossible).
#   ext/info -> {extension, version, methods}
#       Capability probe; a helper without this file answers E_METHOD_NOT_FOUND
#       and the central side must degrade to the explicit unsupported code.
#
# Every operation re-enters through the upstream containment utilities
# (Server.workspace, Workspace.parent/dirfd with per-component O_NOFOLLOW,
# read-only workspace refusal), so the path cannot leave the registered
# binding root. The upstream VERSION string is unchanged.

import ctypes as _studio_ctypes


def _studio_rename_noreplace(old_name, new_name, old_dir_fd, new_dir_fd):
    """renameat2(RENAME_NOREPLACE): atomic create-only rename. An existing
    destination is refused (E_EXISTS), never overwritten. Kernels without
    renameat2 (ENOSYS) fail explicitly instead of degrading to a racy check."""
    syscall_numbers = {"x86_64": 316, "aarch64": 276}
    number = syscall_numbers.get(_studio_platform.machine())
    if number is None:
        raise RpcError("E_UNSUPPORTED", "renameat2 is not available on this architecture")
    libc = _studio_ctypes.CDLL(None, use_errno=True)
    result = libc.syscall(
        _studio_ctypes.c_long(number),
        _studio_ctypes.c_int(old_dir_fd), _studio_ctypes.c_char_p(os.fsencode(old_name)),
        _studio_ctypes.c_int(new_dir_fd), _studio_ctypes.c_char_p(os.fsencode(new_name)),
        _studio_ctypes.c_uint(1))
    if result != 0:
        err = _studio_ctypes.get_errno()
        if err == errno.ENOSYS:
            raise RpcError("E_UNSUPPORTED", "renameat2 is not supported by this kernel")
        if err == errno.EEXIST:
            raise RpcError("E_EXISTS", "destination name is already taken")
        # Normalize through the upstream mapping (E_NOT_FOUND/E_NOT_FILE/...)
        # so every failure carries a proper E_* wire code.
        raise fail_os(OSError(err, os.strerror(err)))


_RESERVED_NAMES = frozenset({'.agent-studio-binding.json'})


def _studio_check_not_reserved(name):
    if name in _RESERVED_NAMES:
        raise RpcError("E_RESERVED", "this file is a binding ownership marker and cannot be renamed or removed")


def _studio_ext_rename(server, p):
    ws = server.workspace(p)
    if ws.access == "read-only":
        raise RpcError("E_PERMISSION_DENIED", "workspace is read-only")
    parts = path_parts(p.get("path", ""))
    if not parts:
        raise RpcError("E_INVALID_PARAMS", "the workspace root cannot be renamed")
    _studio_check_not_reserved(parts[-1])
    name = p.get("name")
    if (not isinstance(name, str) or not name or name in (".", "..")
            or "/" in name or "\\" in name or "\0" in name or len(name.encode("utf-8")) > 255):
        raise RpcError("E_INVALID_NAME", "invalid destination name")
    _studio_check_not_reserved(name)
    source_dir = ws.dirfd(parts[:-1])
    try:
        target_dir = ws.dirfd(parts[:-1])
        try:
            try:
                _studio_rename_noreplace(parts[-1], name, source_dir, target_dir)
            except FileNotFoundError:
                raise RpcError("E_NOT_FOUND", "renamed row no longer exists")
            except OSError as exc:
                # EEXIST is normalised inside _studio_rename_noreplace; what
                # escapes is already an RpcError with a proper E_* code.
                raise fail_os(exc) if isinstance(exc, OSError) and not isinstance(exc, RpcError) else exc
        finally:
            os.close(target_dir)
    finally:
        os.close(source_dir)
    return {"path": "/".join(parts[:-1] + [name]),
            "displayPath": os.path.join(ws.path, *parts[:-1], name)}


def _studio_ext_remove_tree(parent_fd, name, depth):
    """Recursively remove one directory entry below parent_fd. Symlink rows
    are unlinked as links (never followed), so the walk cannot cycle; depth
    is bounded by the real directory tree."""
    if depth > 256:
        raise RpcError("E_TOO_LARGE", "directory nesting exceeds the removal limit")
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
    try:
        for entry in os.scandir(fd):
            try:
                entry_name = entry.name.encode("utf-8")
            except UnicodeEncodeError as exc:
                raise RpcError("E_PATH_ENCODING", "directory contains a non-UTF-8 name") from exc
            if entry.is_dir(follow_symlinks=False):
                _studio_ext_remove_tree(fd, entry_name, depth + 1)
            else:
                os.unlink(entry_name, dir_fd=fd)
    except OSError as exc:
        raise fail_os(exc)
    finally:
        os.close(fd)
    try:
        os.rmdir(name, dir_fd=parent_fd)
    except OSError as exc:
        # A concurrent create between scandir and rmdir lands here.
        raise fail_os(exc)


def _studio_ext_remove(server, p):
    ws = server.workspace(p)
    if ws.access == "read-only":
        raise RpcError("E_PERMISSION_DENIED", "workspace is read-only")
    parts = path_parts(p.get("path", ""))
    if not parts:
        raise RpcError("E_INVALID_PARAMS", "the workspace root cannot be removed")
    _studio_check_not_reserved(parts[-1])
    parent = ws.dirfd(parts[:-1])
    try:
        name = parts[-1]
        try:
            st = os.stat(name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            raise RpcError("E_NOT_FOUND", "path does not exist")
        except OSError as exc:
            raise fail_os(exc)
        try:
            if statmod.S_ISDIR(st.st_mode):
                _studio_ext_remove_tree(parent, name, 0)
            else:
                os.unlink(name, dir_fd=parent)
        except FileNotFoundError:
            raise RpcError("E_NOT_FOUND", "path was already removed by a concurrent delete")
        except OSError as exc:
            raise fail_os(exc)
    finally:
        os.close(parent)
    return {"removed": True, "path": "/".join(parts)}


# --- dispatch patch (executed once, at bundle load, after Server exists) ----
_studio_platform = platform
_Server = globals().get("Server")
if _Server is not None and not getattr(_Server, "_studio_fs_ext", False):
    _studio_orig_dispatch = _Server.dispatch

    def _studio_patched_dispatch(self, method, p):
        if method in ("fs/rename", "fs/remove", "ext/info"):
            with self.resources_lock:
                self.ensure_open()
            if method == "ext/info":
                return {"extension": "agent-studio-fs-ops", "version": 1,
                        "methods": ["fs/rename", "fs/remove"]}
            if method == "fs/rename":
                return _studio_ext_rename(self, p)
            return _studio_ext_remove(self, p)
        return _studio_orig_dispatch(self, method, p)

    _Server.dispatch = _studio_patched_dispatch
    _Server._studio_fs_ext = True
