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
    norm_path, path_matches = _km.norm_path, _km.path_matches
except Exception:                       # an old lone copy (.claude/hooks/guard_kernel.py): the same rules, inline
    def norm_path(p):
        s = re.sub(r"/{2,}", "/", str(p or "").strip().replace("\\", "/"))
        while s.startswith("./") or s.startswith("/"):
            s = s[2:] if s.startswith("./") else s[1:]
        while "/./" in s:
            s = s.replace("/./", "/")
        return s

    def path_matches(rel, pattern):
        rel, pat = norm_path(rel), norm_path(pattern)
        return bool(pat) and (rel == pat or rel.startswith(pat.rstrip("/") + "/"))

GUARD_FILE = ".kernel-paths"
ALWAYS = [
    GUARD_FILE, "KERNEL.md", "kernel.yaml", "kernel.yml", "kernel.toml", ".kernel-map/bin/",
    ".claude/settings.json", ".claude/settings.local.json", ".claude/hooks/guard_kernel.py",
    ".codex/hooks.json", ".codex/config.toml", ".agents/hooks.json", ".gemini/settings.json",
    ".cursor/hooks.json", ".opencode/plugins/kernel-map.js", ".github/workflows/kernel-alignment.yml",
]


def map_paths(project):
    """Human-owned paths of a repo with several systems, repo-relative: the map's own files and every system's kernel
    paths (SystemMap.kernel_paths), plus, from the raw map, each system directory's kernel files so a map that does not
    load cannot open the guard up. None when `project` holds no map."""
    try:
        import kernel_model
        data, _src, legacy = kernel_model.read_spec(project)
    except Exception:
        return None
    if legacy or not isinstance(data, dict) or not isinstance(data.get("systems"), dict):
        return None
    out = []
    try:
        out += [norm_path(x) for x in kernel_model.load_map(project).kernel_paths()]
    except Exception:
        pass
    for sys_def in data["systems"].values():
        p = norm_path(sys_def.get("path") if isinstance(sys_def, dict) else "")
        if p:
            out += [p + "/" + f for f in ("kernel.yaml", "kernel.yml", "kernel.toml", "KERNEL.md", GUARD_FILE)]
            try:                                    # the system's own .kernel-paths, relative to its directory
                with open(os.path.join(project, p, GUARD_FILE), encoding="utf-8") as f:
                    out += [p + "/" + norm_path(ln.split("#", 1)[0]) for ln in f if norm_path(ln.split("#", 1)[0])]
            except OSError:
                pass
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


def load_patterns(project):
    pats = ALWAYS + spec_paths(project)
    try:
        with open(os.path.join(project, GUARD_FILE), encoding="utf-8") as f:
            for line in f:
                line = line.split("#", 1)[0].strip()
                if norm_path(line):
                    pats.append(norm_path(line))
    except OSError:
        pass
    return pats


def matches(rel, pat):
    """`rel` is the path `pat` names, or sits in the directory it names (by path segment), or fits its glob.
    Both sides are normalized first: `./src/domain` protects `src/domain/x.ts`."""
    rel, pat = norm_path(rel), norm_path(pat)
    if not pat:
        return False
    if any(ch in pat for ch in "*?["):
        return fnmatch.fnmatch(rel, pat) or (pat.endswith("/**") and path_matches(rel, pat[:-3]))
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
    return agent_io.pre_allow(ev)


if __name__ == "__main__":
    sys.exit(main())
