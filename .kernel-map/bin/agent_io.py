"""Speak each coding agent's hook dialect, so one set of checks runs everywhere.

The guard and the alignment checker read a hook event from stdin and answer in
the dialect of the agent that called them. Supported:

  claude    Claude Code       PreToolUse / PostToolUse / Stop     exit 2 + stderr
  codex     OpenAI Codex      PreToolUse / PostToolUse / Stop     exit 2 + stderr (edits arrive as apply_patch)
  gemini    Gemini CLI        BeforeTool / AfterTool / AfterAgent exit 2 + stderr
  opencode  OpenCode          via the kernel-map plugin, which sends Claude-style JSON and reads exit 2 + stderr
  agy       Antigravity       PreToolUse / Stop                   JSON on stdout: decision deny / continue
  cursor    Cursor-style      preToolUse / postToolUse / stop     permission deny · additional_context · followup_message

Pass --agent explicitly in each tool's hook config. Without it the dialect is
guessed from the payload shape.
"""
import json
import os
import re
import subprocess
import sys

AGENTS = ("claude", "codex", "gemini", "opencode", "agy", "cursor")
EXIT2 = {"claude", "codex", "gemini", "opencode"}

EDIT_TOOLS = {
    "Edit", "MultiEdit", "Write", "NotebookEdit",     # Claude Code, Cursor-style
    "apply_patch",                                    # Codex
    "write_file", "edit_file", "replace",             # Antigravity, Gemini CLI
    "edit", "write", "patch", "multiedit",            # OpenCode
    "search_replace", "str_replace", "str_replace_editor", "delete_file",  # other common names
}
EDIT_RE = re.compile(r"write|edit|patch|replace|create_file|delete_file|move_file|rename", re.I)
READ_RE = re.compile(r"read|view|search|list|grep|glob|find|todo", re.I)
PATH_KEYS = ("file_path", "filePath", "notebook_path", "path", "Path", "TargetFile", "target_file",
             "AbsolutePath", "absolute_path")
PATCH_FILE = re.compile(r"^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$|^\*\*\* Move to: (.+?)\s*$", re.M)
SPEC_FILES = ("kernel.yaml", "kernel.yml", "kernel.toml", "KERNEL.md")


class Event:
    def __init__(self, agent, raw, tool, args, paths, root):
        self.agent, self.raw, self.tool, self.args, self.paths, self.root = agent, raw, tool, args, paths, root


def detect(ev):
    if "toolCall" in ev or "conversationId" in ev or "workspacePaths" in ev:
        return "agy"
    if "cursor_version" in ev or "workspace_roots" in ev:
        return "cursor"
    if ev.get("hook_event_name") in ("BeforeTool", "AfterTool", "AfterAgent"):
        return "gemini"
    if ev.get("tool_name") == "apply_patch" or "turn_id" in ev:
        return "codex"
    return "claude"


def is_edit(tool):
    return bool(tool) and (tool in EDIT_TOOLS or (bool(EDIT_RE.search(tool)) and not READ_RE.search(tool)))


def extract_paths(args):
    out = []

    def add(p):
        if isinstance(p, str) and p.strip() and p.strip() not in out:
            out.append(p.strip())

    def walk(v, depth=0):
        if depth > 3:
            return
        if isinstance(v, dict):
            for k in PATH_KEYS:
                if k in v:
                    add(v[k])
            for x in v.values():
                if isinstance(x, (dict, list)):
                    walk(x, depth + 1)
                elif isinstance(x, str) and "*** " in x:
                    for m in PATCH_FILE.finditer(x):
                        add(m.group(1) or m.group(2))
        elif isinstance(v, list):
            for x in v:
                walk(x, depth + 1)
        elif isinstance(v, str) and "*** " in v:
            for m in PATCH_FILE.finditer(v):
                add(m.group(1) or m.group(2))

    walk(args)
    return out


def git_top(start):
    try:
        r = subprocess.run(["git", "-C", start, "rev-parse", "--show-toplevel"],
                           capture_output=True, text=True, timeout=10)
        return os.path.realpath(r.stdout.strip()) if r.returncode == 0 and r.stdout.strip() else None
    except (OSError, subprocess.SubprocessError):
        return None


def find_spec_dir(start, strict=False):
    """Nearest directory at or above `start` (up to the git root) holding a kernel file (kernel.yaml, kernel.toml) or KERNEL.md."""
    start = os.path.realpath(start)
    if not os.path.isdir(start):
        start = os.path.dirname(start)
    top = git_top(start)
    d = start
    while True:
        if any(os.path.isfile(os.path.join(d, f)) for f in SPEC_FILES):
            return d
        parent = os.path.dirname(d)
        if d == top or parent == d:
            break
        d = parent
    return None if strict else (top or start)


MAP_KEY = re.compile(r"^systems\s*:", re.M)


def map_root_above(d):
    """The system map at or above `d` (up to the git root): a kernel.yaml with a top-level `systems:`. A hook for an
    edit inside a system must run at the map root, where the hooks are installed; None when there is no map."""
    d = os.path.realpath(d)
    top, found = git_top(d), None
    while True:
        for name in ("kernel.yaml", "kernel.yml"):
            try:
                with open(os.path.join(d, name), encoding="utf-8") as f:
                    if MAP_KEY.search(f.read()):
                        found = d
            except OSError:
                pass
        parent = os.path.dirname(d)
        if d == top or parent == d:
            return found
        d = parent


def within(path, root):
    path, root = os.path.realpath(path), os.path.realpath(root)
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def project_root(ev, abs_paths):
    d = _project_root(ev, abs_paths)
    return (map_root_above(d) or d) if d else d


def _project_root(ev, abs_paths):
    if os.environ.get("KERNEL_MAP_ROOT"):
        return os.path.realpath(os.environ["KERNEL_MAP_ROOT"])
    for p in abs_paths:
        d = find_spec_dir(os.path.dirname(p), strict=True)
        if d:
            return d
    for k in ("CLAUDE_PROJECT_DIR", "GEMINI_PROJECT_DIR", "CURSOR_PROJECT_DIR"):
        v = os.environ.get(k)
        if v and os.path.isdir(v):
            return os.path.realpath(v)
    starts = [s for s in (ev.get("workspacePaths") or ev.get("workspace_roots") or []) if isinstance(s, str)]
    if isinstance(ev.get("cwd"), str):
        starts.append(ev["cwd"])
    starts.append(os.getcwd())
    if abs_paths:
        starts.sort(key=lambda s: not within(abs_paths[0], s))
    for s in starts:
        if s and os.path.isdir(s):
            return find_spec_dir(s)
    return os.getcwd()


def read_event(agent=None):
    raw = ""
    try:
        if not sys.stdin.isatty():
            raw = sys.stdin.read()
    except (OSError, ValueError):
        raw = ""
    try:
        ev = json.loads(raw) if raw.strip() else {}
    except ValueError:
        ev = {}
    if not isinstance(ev, dict):
        ev = {}
    agent = agent if agent in AGENTS else detect(ev)
    if isinstance(ev.get("toolCall"), dict):
        tool = ev["toolCall"].get("name") or ""
        args = ev["toolCall"].get("args") or {}
    else:
        tool = ev.get("tool_name") or ev.get("tool") or ""
        args = ev.get("tool_input") if "tool_input" in ev else ev.get("args") or {}
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            args = {"command": args}
    paths = extract_paths(args)
    if isinstance(ev.get("file_path"), str) and ev["file_path"] not in paths:   # Cursor-style afterFileEdit
        paths.append(ev["file_path"])
    roots = [s for s in (ev.get("workspacePaths") or ev.get("workspace_roots") or []) if isinstance(s, str)]
    base = ev.get("cwd") if isinstance(ev.get("cwd"), str) else (roots[0] if roots else os.getcwd())
    abs_paths = [os.path.realpath(os.path.join(base, p)) for p in paths]
    return Event(agent, ev, tool, args, abs_paths, project_root(ev, abs_paths))


def _json(obj):
    print(json.dumps(obj, ensure_ascii=False))


# Each function prints the agent's answer and returns the exit code to use.

def pre_allow(ev):
    if ev.agent == "agy":
        _json({"decision": "allow"})
    elif ev.agent == "cursor":
        _json({"permission": "allow"})
    return 0


def pre_deny(ev, reason):
    if ev.agent == "agy":
        _json({"decision": "deny", "reason": reason})
        return 0
    if ev.agent == "cursor":
        _json({"permission": "deny", "user_message": reason, "agent_message": reason})
        return 0
    sys.stderr.write(reason.rstrip() + "\n")
    return 2


def post_ok(ev):
    if ev.agent in ("agy", "cursor"):
        _json({})
    return 0


def post_feedback(ev, text):
    if ev.agent == "cursor":
        _json({"additional_context": text})
        return 0
    if ev.agent == "agy":           # Antigravity's PostToolUse cannot talk back; the Stop hook will.
        _json({})
        return 0
    sys.stderr.write(text.rstrip() + "\n")
    return 2


def stop_allow(ev, notice=None):
    """Let the agent stop. A `notice` (the circuit breaker's) must still reach the person: Claude-style dialects
    show `systemMessage`; Antigravity and Cursor have no display field for a Stop that allows, so it goes to stderr
    (their hook log) with exit 0, beside the empty JSON they require."""
    if ev.agent in ("agy", "cursor"):
        _json({})
        if notice:
            sys.stderr.write(notice.rstrip() + "\n")
    elif notice:
        _json({"systemMessage": notice})
    return 0


ABORT_RE = re.compile(r"cancel|abort|interrupt|error|fail|exception|timeout|timed.?out", re.I)


def stop_aborted(ev):
    """True when the Stop event says the run ended because the user cancelled or it errored (Antigravity
    `terminationReason`, Cursor `status`, and their spellings): asking to continue then would fight the user."""
    for k in ("terminationReason", "termination_reason", "stopReason", "stop_reason", "status"):
        v = ev.raw.get(k)
        if isinstance(v, str) and ABORT_RE.search(v):
            return True
    return False


def session_id(ev):
    """The hook's session id, made safe for a file name; '' when the agent sends none."""
    for k in ("session_id", "sessionId", "sessionID", "conversationId", "conversation_id"):
        v = ev.raw.get(k)
        if isinstance(v, (str, int)) and str(v).strip():
            return re.sub(r"[^A-Za-z0-9_.-]", "_", str(v))[:80]
    return ""


def stop_continue(ev, text):
    if ev.agent == "agy":
        _json({"decision": "continue", "reason": text})
        return 0
    if ev.agent == "cursor":
        _json({"followup_message": text})
        return 0
    sys.stderr.write(text.rstrip() + "\n")
    return 2
