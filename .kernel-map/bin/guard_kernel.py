#!/usr/bin/env python3
"""Pre-edit hook: keep the kernel human-owned, in any coding agent.

Blocks the agent's file-editing tool calls on kernel paths:
  - the human-owned paths of the kernel (kernel.yaml / kernel.toml): kernel modules,
    kernel.guard, the acceptance tests and contract specs; or [kernel] paths of an older flat spec;
  - a repo with several systems (a map at the root): the kernel paths of every system, repo-relative;
  - globs listed in <project>/.kernel-paths (one per line, '#' comments allowed);
  - always: KERNEL.md, kernel.yaml, kernel.toml, .kernel-paths, the checker scripts in .kernel-map/bin/,
    and the hook configs that wire them up (so the agent cannot switch the checks off).

Works as a PreToolUse-style hook for Claude Code, Codex, Antigravity (agy), Gemini CLI,
Cursor-style hooks, and OpenCode (through the kernel-map plugin). Pass --agent so the
answer is given in that tool's dialect; see agent_io.py. Install with install_loop.py.

Humans editing in their own editor are not affected: hooks only see the agent's tool calls.
Turn it off on purpose for one session: start the agent with KERNEL_GUARD=off.
Limits: a shell command can still write files; keep CI and CODEOWNERS on the same paths.
"""
import argparse
import fnmatch
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import agent_io  # noqa: E402

try:                                    # installed next to its siblings in .kernel-map/bin/: one implementation of paths
    import kernel_model as _km
    norm_path, path_matches, is_test_path = _km.norm_path, _km.path_matches, _km.is_test_path
except Exception:                       # an old lone copy (.claude/hooks/guard_kernel.py): the same rules, inline
    def norm_path(p):
        s = re.sub(r"/{2,}", "/", str(p or "").strip().replace("\\", "/"))
        while s.startswith("./") or s.startswith("/"):
            s = s[2:] if s.startswith("./") else s[1:]
        while "/./" in s:
            s = s.replace("/./", "/")
        return s

    def _glob_match(rel, pat):
        if fnmatch.fnmatch(rel, pat):
            return True
        trailing_dir = pat.endswith("/")
        pparts = [seg for seg in pat.rstrip("/").split("/") if seg]
        if trailing_dir:
            pparts += ["*", "**"]
        rparts = rel.split("/")

        def expand(st):
            out = set(st)
            changed = True
            while changed:
                changed = False
                for i in list(out):
                    if i < len(pparts) and pparts[i] == "**" and (i + 1) not in out:
                        out.add(i + 1)
                        changed = True
            return out

        states = expand({0})
        for seg in rparts:
            nxt = set()
            for i in states:
                if i >= len(pparts):
                    continue
                if pparts[i] == "**":
                    nxt.add(i)
                elif fnmatch.fnmatchcase(seg, pparts[i]):
                    nxt.add(i + 1)
            states = expand(nxt)
            if not states:
                return False
        return len(pparts) in states

    def path_matches(rel, pattern):
        raw_pat = str(pattern if pattern is not None else "").strip().replace("\\", "/")
        rel = norm_path(rel)
        pat = "." if raw_pat in (".", "./") else norm_path(raw_pat)
        if not rel or not pat:
            return False
        if pat == ".":
            return rel != ".." and not rel.startswith("../")
        if any(ch in pat for ch in "*?["):
            return _glob_match(rel, pat)
        return rel == pat or rel.startswith(pat.rstrip("/") + "/")

    _TEST_DIRS = {"test", "tests", "__tests__", "spec", "specs", "e2e", "acceptance",
                  "integration", "testing", "testdata", "fixtures", "__mocks__", "cypress", "playwright"}
    _TEST_FILE = re.compile(
        r"(^test_.*\.py$|_test\.(py|go|rs|dart|rb|c|cc|cpp|cxx)$|"
        r"\.(test|spec)\.(?:[cm]?[jt]sx?|py|rb|php|cs|java|kt|kts|scala|go|rs|swift|dart)$|"
        r"Tests?\.(java|kt|kts|scala|php|cs|swift)$|_spec\.rb$|\.feature$)")

    def is_test_path(path):
        parts = norm_path(path).split("/")
        return bool({x.lower() for x in parts[:-1]} & _TEST_DIRS) or bool(_TEST_FILE.search(parts[-1]))

GUARD_FILE = ".kernel-paths"
TEST_ONLY_PREFIX = "test-only:"
ALWAYS = [
    GUARD_FILE, "KERNEL.md", "kernel.yaml", "kernel.yml", "kernel.toml", ".kernel-map/bin/",
    ".claude/settings.json", ".claude/settings.local.json", ".claude/hooks/guard_kernel.py",
    ".codex/hooks.json", ".codex/config.toml", ".agents/hooks.json", ".gemini/settings.json",
    ".cursor/hooks.json", ".opencode/plugins/kernel-map.js", ".github/workflows/kernel-alignment.yml",
]


def _read_guard_file(path, prefix=""):
    """Read a .kernel-paths file into (blanket_patterns, test_only_patterns). Lines prefixed with `test-only:`
    protect only test files inside that path."""
    blanket, test_only = [], []
    try:
        with open(path, encoding="utf-8") as f:
            for raw in f:
                line = raw.split("#", 1)[0].strip()
                if not line:
                    continue
                is_to = line.lower().startswith(TEST_ONLY_PREFIX)
                body = line[len(TEST_ONLY_PREFIX):].strip() if is_to else line
                raw_body = body.replace("\\", "/")
                p = "." if raw_body in (".", "./") else norm_path(raw_body)
                if not p:
                    continue
                full = (prefix.rstrip("/") + "/" if prefix else ".") if p == "." else (prefix + p)
                (test_only if is_to else blanket).append(full)
    except OSError:
        pass
    return blanket, test_only


def map_paths(project):
    """Human-owned paths of a repo with several systems, repo-relative: the map's own files and every system's kernel
    paths (SystemMap.kernel_paths), plus, from the raw map, each system directory's kernel files so a map that does not
    load cannot open the guard up. None when `project` holds no map."""
    try:
        import kernel_model
        data, src, legacy = kernel_model.read_spec(project)
    except Exception:
        return None
    if legacy or not isinstance(data, dict) or not isinstance(data.get("systems"), dict):
        return None
    out = []
    try:
        out += [norm_path(x) for x in kernel_model.SystemMap(project, data, src).kernel_paths()]
    except Exception:
        pass
    for sys_def in data["systems"].values():
        p = norm_path(sys_def.get("path") if isinstance(sys_def, dict) else "").rstrip("/")
        if p and p != ".":
            out += [p + "/" + f for f in ("kernel.yaml", "kernel.yml", "kernel.toml", "KERNEL.md", GUARD_FILE)]
            blanket, _ = _read_guard_file(os.path.join(project, p, GUARD_FILE), prefix=p + "/")
            out += blanket
    return out


def spec_paths(project):
    """Human-owned paths. From a metamodel kernel (kernel.yaml / kernel.toml): kernel modules, kernel.guard,
    the acceptance tests and contract specs (see kernel_model.Model.kernel_paths). From an older flat spec:
    [kernel] paths."""
    mapped = map_paths(project)
    if mapped is not None:
        return mapped
    try:
        import kernel_model
        data, _src, legacy = kernel_model.read_spec(project)
        if not legacy:   # read even an invalid model: the guard must not open up because of a typo
            return [norm_path(x) for x in kernel_model.Model(data).kernel_paths()]
    except Exception:
        pass
    try:
        import tomllib
    except ImportError:
        return []
    for name in ("kernel.toml", "KERNEL.md"):
        try:
            with open(os.path.join(project, name), encoding="utf-8") as f:
                text = f.read()
        except OSError:
            continue
        if name.endswith(".md"):
            m = re.search(r"```toml[ \t]+kernel-spec[ \t]*\n(.*?)\n```", text, re.S)
            if not m:
                continue
            text = m.group(1)
        try:
            return [norm_path(x) for x in tomllib.loads(text).get("kernel", {}).get("paths", []) if isinstance(x, str)]
        except Exception:
            return []
    return []


def spec_test_only_paths(project):
    """Acceptance directories that overlap non-kernel modules: only test files inside them are human-owned."""
    out = []
    try:
        import kernel_model
        data, src, legacy = kernel_model.read_spec(project)
    except Exception:
        return out
    if legacy or not isinstance(data, dict):
        return out
    if isinstance(data.get("systems"), dict):
        try:
            out += [norm_path(x) for x in kernel_model.SystemMap(project, data, src).acceptance_test_only_paths()]
        except Exception:
            pass
        for sys_def in data["systems"].values():
            p = norm_path(sys_def.get("path") if isinstance(sys_def, dict) else "").rstrip("/")
            if p and p != ".":
                _, to = _read_guard_file(os.path.join(project, p, GUARD_FILE), prefix=p + "/")
                out += to
    else:
        try:
            out += [norm_path(x) for x in kernel_model.Model(data).acceptance_test_only_paths()]
        except Exception:
            pass
    return out


def load_patterns(project):
    blanket, _ = _read_guard_file(os.path.join(project, GUARD_FILE))
    return ALWAYS + spec_paths(project) + blanket


def load_test_only_patterns(project):
    _, test_only = _read_guard_file(os.path.join(project, GUARD_FILE))
    return spec_test_only_paths(project) + test_only


def matches(rel, pat):
    """`rel` is the path `pat` names, or sits in the directory it names (by path segment), or fits its glob.
    Both sides are normalized first: `./src/domain` protects `src/domain/x.ts`."""
    return path_matches(rel, pat)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--agent", choices=agent_io.AGENTS, help="hook dialect; guessed from the payload if omitted")
    args = ap.parse_args()
    ev = agent_io.read_event(args.agent)
    if os.environ.get("KERNEL_GUARD", "").lower() in ("off", "0", "false"):
        return agent_io.pre_allow(ev)
    if not agent_io.is_edit(ev.tool) or not ev.paths:
        return agent_io.pre_allow(ev)
    project = ev.root
    pats = load_patterns(project)
    test_only_pats = load_test_only_patterns(project)
    for target in ev.paths:
        rel = norm_path(os.path.relpath(target, os.path.realpath(project)))
        if rel == ".." or rel.startswith("../"):
            continue
        for pat in pats:
            if matches(rel, pat):
                what = "内核检查本身（脚本或钩子配置）" if pat in ALWAYS[5:] else "内核"
                return agent_io.pre_deny(ev, (
                    f"kernel-guard: `{rel}` 属于{what}（匹配 `{pat}`），只能由人修改。\n"
                    "请不要绕过。改为：在回复里写出你建议的内核改动（改什么、为什么、影响哪些模块），"
                    "等用户亲手修改或明确同意后再继续。"))
        if is_test_path(rel):
            for pat in test_only_pats:
                if matches(rel, pat):
                    return agent_io.pre_deny(ev, (
                        f"kernel-guard: `{rel}` 属于验收测试（匹配 `{pat}`），只能由人修改。\n"
                        "请不要绕过。改为：在回复里写出你建议的验收用例改动，等用户亲手修改或明确同意后再继续。"))
    return agent_io.pre_allow(ev)


if __name__ == "__main__":
    sys.exit(main())
