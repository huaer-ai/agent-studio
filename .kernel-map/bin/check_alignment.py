#!/usr/bin/env python3
"""kernel-map alignment check: does the flesh obey the DNA?

Reads the kernel (kernel.yaml or kernel.toml, an instance of the kernel metamodel; see kernel_model.py)
and checks the code against it. Deterministic: no language model is involved, so the
check is independent of whoever (or whatever) wrote the code.

The kernel and the code are two strands that must pair element by element: every
object, state machine and action has an anchor in code, every rule an enforcement,
every acceptance example a test, every external dependency a port. The checker
reports broken pairs, code that contradicts the kernel, and the kernel's own gaps.
An older flat spec (kernel.toml without `metamodel`, or a ```toml kernel-spec block
in KERNEL.md) is still read as is.

Usage:
  python3 check_alignment.py [--root DIR] [--spec FILE] [--base REF] [--scope all|changed]
                             [--no-commands | --commands none|fast|stop|ci|all] [--strict] [--json] [--out FILE]
  python3 check_alignment.py --hook post --agent A   # after each edit: check the files just edited
  python3 check_alignment.py --hook stop --agent A   # before the agent finishes: full check, keep it going while misaligned

  A is the coding agent whose hook dialect to speak: claude, codex, agy (Antigravity),
  opencode, gemini, cursor. See agent_io.py; install_loop.py wires everything up.
  --scope changed reports only files changed since --base: use it to adopt the check
  in a repository that is already misaligned, without being blocked by old debt.

Severities:
  违规      flesh is misaligned with the kernel. The AI must fix it. Fails the check.
  内核缺口  the kernel itself is incomplete (an invariant nobody enforces, an acceptance
            example without a test, an anchor inside the kernel that does not exist, a
            KERNEL.md that no longer matches the kernel file). Only a human can close it.
            Fails with --strict.
  需人审    kernel files changed (vs --base). Fails with --strict; in hook mode it is a 违规.
  提示      worth a look; never fails.

Exit codes: 0 aligned · 1 not aligned · 2 hook feedback (exit-2 dialects) · 3 spec error
(including a kernel file that breaks the metamodel: run kernel_model.py validate).
Standard library only (kernel.toml needs Python 3.11+); keep inventory.py, agent_io.py, kernel_model.py
and kernel_yaml.py next to this file.
"""
import argparse
import fnmatch
import json
import math
import os
import posixpath
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import inventory as inv  # noqa: E402
import agent_io  # noqa: E402
import kernel_model as km  # noqa: E402

SEV_ORDER = ["违规", "需人审", "内核缺口", "提示"]
COMMENT_LINE = re.compile(r"^\s*(//|#|\*|/\*|--)")

DEFAULT_GUARDS = {
    "弱化类型": r"\bas\s+any\b|:\s*any\b|<any>|@ts-ignore|@ts-nocheck|@ts-expect-error|#\s*type:\s*ignore|"
              r"//\s*nolint|eslint-disable|#\s*noqa|@SuppressWarnings|#\s*pyright:\s*ignore",
    "吞掉异常": r"except(\s+[\w.]+(\s+as\s+\w+)?)?\s*:\s*pass\b|catch\s*(\(\s*\w*\s*\))?\s*\{\s*\}|"
              r"\.catch\(\s*\(\s*\)\s*=>\s*(\{\s*\}|null|undefined)\s*\)|_\s*=\s*err\b",
    "跳过测试": r"\b(it|test|describe)\.(skip|only)\(|\bx(it|describe|test)\(|@pytest\.mark\.skip|"
              r"\bt\.Skip(Now)?\(|@Disabled\b|@Ignore\b|\bunittest\.skip",
}


class SpecError(Exception):
    pass


# ---------------------------------------------------------------- spec

def load_spec(root, spec_path=None):
    """Return (check config, source path, Model or None). A metamodel kernel is validated first:
    a kernel that breaks the metamodel cannot be checked against."""
    try:
        model, legacy, src = km.load(root, spec_path)
    except km.ModelError as e:
        raise SpecError(str(e))
    if model is None:
        validate(legacy, src)
        return legacy, src, None
    errors = [f for f in km.validate(model) if f["level"] == "错误"]
    if errors:
        raise SpecError(f"{src} 不符合内核元模型（{len(errors)} 处错误）：\n" +
                        "\n".join(f"  [{f['code']}] {f['where']}  {f['message']}" for f in errors[:20]) +
                        ("\n  ……" if len(errors) > 20 else "") +
                        "\n先修正它们：python3 .kernel-map/bin/kernel_model.py validate")
    spec = km.compile_check(model)
    validate(spec, src)
    return spec, src, model


def validate(spec, where):
    names = set()
    for m in spec.get("modules", []):
        if not m.get("name") or not m.get("paths"):
            raise SpecError(f"{where}：每个 [[modules]] 都需要 name 和 paths")
        names.add(m["name"])
    for m in spec.get("modules", []):
        for d in m.get("may_depend_on", []):
            if d != "*" and d not in names:
                raise SpecError(f"{where}：模块 {m['name']} 的 may_depend_on 里有未定义的模块 {d}")
    for s in spec.get("states", []):
        if not s.get("name") or not s.get("values"):
            raise SpecError(f"{where}：每个 [[states]] 都需要 name 和 values")
        if s.get("raw_literals", "warn") not in ("forbid", "warn", "allow"):
            raise SpecError(f"{where}：{s['name']} 的 raw_literals 只能是 forbid / warn / allow")
    if spec.get("loop", {}).get("scope", "all") not in ("all", "changed"):
        raise SpecError(f"{where}：[check.loop]（旧格式 [loop]）的 scope 只能是 all 或 changed")
    for i in spec.get("invariants", []):
        if not i.get("id"):
            raise SpecError(f"{where}：每个 [[invariants]] 都需要 id")


# ---------------------------------------------------------------- helpers

def path_match(rel, pat):
    return km.path_match(rel, pat)


def any_match(rel, pats):
    return any(path_match(rel, p) for p in pats or [])


def read(root, rel, limit=None):
    try:
        with open(os.path.join(root, rel), encoding="utf-8", errors="replace") as f:
            return f.read(limit) if limit else f.read()
    except OSError:
        return ""


def git(root, *args):
    try:
        return subprocess.run(["git", "-C", root, "-c", "core.quotepath=false", *args], capture_output=True, text=True,
                              encoding="utf-8", errors="replace", check=True).stdout
    except (subprocess.CalledProcessError, FileNotFoundError):
        return None


def index_repo(root):
    """(non-skipped files, {code/test/schema file: (category, lang)}, Resolver) of the tree under `root`. The resolver
    still knows ignored files (an import of one is internal, not a package); the caller drops ignored ones."""
    files, _ = inv.list_files(root)
    all_files = [r for r in files if not inv.is_skipped(r)]
    surveyed = {}
    for rel in files:
        if inv.is_skipped(rel) or not os.path.isfile(os.path.join(root, rel)):
            continue
        cat = inv.classify(rel)
        if cat in ("code", "test", "schema"):
            surveyed[rel] = (cat, inv.LANG_BY_EXT.get(os.path.splitext(rel)[1].lower(), ""))
    configs = [r for r in files if posixpath.basename(r) in inv.RESOLVER_CONFIGS
               and not inv.is_skipped(r) and "node_modules" not in r]
    resolver = inv.Resolver(root, list(surveyed) + configs)
    for rel, (cat, lang) in surveyed.items():
        head = read(root, rel, 4096) if lang in ("java", "kotlin", "scala") else ""
        resolver.index(rel, lang, head)
    resolver.load_configs()
    return all_files, surveyed, resolver


class Ctx:
    def __init__(self, root, spec, model=None):
        self.root = root
        self.spec = spec
        self.model = model
        self.kernel_paths = list(spec.get("kernel", {}).get("paths", [])) + ["KERNEL.md"] + list(km.SPEC_FILES)
        self.kernel_test_only_paths = list(spec.get("kernel", {}).get("test_only_paths", []))
        self.modules = spec.get("modules", [])
        self.mod_by_name = {m["name"]: m for m in self.modules}
        self.states = spec.get("states", [])
        self.concepts = set(spec.get("concepts", {}).get("names", []))
        self.homes = spec.get("concepts", {}).get("homes", {})       # concept -> the one file allowed to define it
        self.avoid = spec.get("avoid", {})                           # banned name -> the element it would alias
        self.deps = spec.get("dependencies", [])                     # external packages and their ports
        self.check_tests = bool(spec.get("check_tests", False))
        if model is not None:                                    # `check.ignore`: one implementation, in the model
            self.ignored = model.ignored
        else:                                                    # an older flat spec carries it in spec["check"]
            chk = spec.get("check") if isinstance(spec, dict) else None
            pats = inv.clean_ignore(chk.get("ignore")) if isinstance(chk, dict) else []
            self.ignored = lambda rel: inv.ignored(rel, pats)
        self.all_files, surveyed, self.resolver = index_repo(root)
        self.files = {rel: v for rel, v in surveyed.items() if not self.ignored(rel)}
        self._texts, self._consts = {}, None

    def text(self, rel):
        if rel not in self._texts:
            self._texts[rel] = read(self.root, rel)
        return self._texts[rel]

    def const_defs(self):
        """Constant id -> (path, line, symbol, right-hand side or None) for every constant whose anchor is found."""
        if self._consts is None:
            self._consts = {}
            for c in self.spec.get("constants", []):
                path, _, sym = c["anchor"].partition("::")
                if path in self.files or os.path.isfile(os.path.join(self.root, path)):
                    hit = inv.definition_rhs(self.text(path), sym)
                    if hit:
                        self._consts[c["id"]] = (path, hit[0], inv.symbol_name(sym), hit[1])
        return self._consts

    def module_of(self, rel):
        best, best_len = None, -1
        for m in self.modules:
            for p in m["paths"]:
                if path_match(rel, p) and len(p) > best_len:
                    best, best_len = m["name"], len(p)
        return best

    def is_kernel(self, rel):
        if any_match(rel, self.kernel_paths):
            return True
        if self.kernel_test_only_paths and any_match(rel, self.kernel_test_only_paths):
            return km.is_test_path(rel)
        return False


def finding(sev, code, file, line, msg, fix=""):
    return {"severity": sev, "check": code, "file": file, "line": line, "message": msg, "fix": fix}


def import_line_pkg(text, pkg):
    for i, ln in enumerate(text.splitlines(), 1):
        if re.search(r"\b(import|from|require|use)\b", ln) and pkg in ln:
            return i
    return 1


def import_line(text, target):
    stem = os.path.splitext(os.path.basename(target))[0]
    if stem in ("index", "__init__", "mod"):
        stem = os.path.basename(os.path.dirname(target))
    for i, ln in enumerate(text.splitlines(), 1):
        if re.search(r"\b(import|from|require|use)\b", ln) and stem in ln:
            return i
    return 1


# ---------------------------------------------------------------- values written in code
# Business constants (value types with `const`) are compared with the one place in code that defines them
# (inventory.definition_rhs / code_value read it), and looked for where code writes the same duration again.

def close(a, b):
    return abs(a - b) <= 1e-9 * max(1.0, abs(a), abs(b))


def const_matches(c, sym, val):
    """(matches, what the code says) for a kernel constant and the value read from code."""
    base, k = c["base"], c["const"]
    kind, v = val
    if kind == "name":                     # another identifier: an enum member can be compared, anything else not
        return (str(v) == str(k)), None
    if base == "duration":
        want = km.duration_seconds(k)
        if want is None:
            return True, ""
        if kind == "seconds":
            return close(v, want), inv.fmt_seconds(v)
        if kind == "number":
            u = inv.name_unit(sym)
            if u:
                return close(v * u, want), inv.fmt_seconds(v * u)
            return close(v, want * 1000) or close(v, want), f"{inv.fmt_num(v)}（按毫秒是 {inv.fmt_seconds(v / 1000)}，按秒是 {inv.fmt_seconds(v)}）"
        return False, f"{v}"
    if base in ("int", "decimal", "float"):
        want = km.number(k)
        if want is None:
            return True, ""
        if kind == "string" and km.number(v) is not None:
            kind, v = "number", km.number(v)
        return (kind == "number" and close(v, want)), inv.fmt_num(v)
    if base == "bool":
        return (kind == "bool" and v == k), str(v).lower()
    if base in ("enum", "string", "str"):
        return (kind in ("string", "name") and str(v) == str(k)), str(v)
    return True, ""


def duration_spans(line, want):
    """Spans in a line of code that spell the duration `want` (seconds): a unit construct, a duration string,
    a product of two or more numbers (30 * 60 * 1000) equal to it in ms or s, or one number equal to it in ms."""
    hits = []
    for m in inv.SPAN.finditer(line):
        span = m.group(0)
        val = inv.code_value(span)
        if not val or val[0] not in ("seconds", "number"):
            continue
        timed = val[0] == "seconds"
        factors = len(re.findall(r"\*", span)) + 1
        if timed and close(val[1], want):
            hits.append(span)
        elif not timed and factors >= 2 and (close(val[1], want) or close(val[1], want * 1000)):
            hits.append(span)
        elif not timed and factors == 1 and want * 1000 >= 10000 and close(val[1], want * 1000):
            hits.append(span)
    return hits


def word_refs(ctx, name, files, skip=None):
    """(file, line) of each mention of `name` as a word in `files`, outside comments and the `skip` (file, line)."""
    rx = re.compile(r"(?<![\w$])" + re.escape(name) + r"(?![\w$])")
    out = []
    for rel in files:
        for i, ln in enumerate(ctx.text(rel).splitlines(), 1):
            if (rel, i) != skip and not COMMENT_LINE.match(ln) and rx.search(ln):
                out.append((rel, i))
    return out


# ---------------------------------------------------------------- per-file checks

def state_regexes(field):
    """(comparisons, literal assignment, any assignment). The comparison and literal regexes are inventory's, so
    the survey and the checker read states the same way; `any assignment` is `x.field = ...` / `x['field'] = ...`."""
    f = r"(?:" + field + r")"
    cmps, lit = inv.state_regexes(field)
    any_assign = re.compile(r"(?:\.[ \t]*" + f + r"|\[[ \t]*['\"]" + f + r"['\"][ \t]*\])[ \t]*=(?!=)")
    return cmps, lit, any_assign


def check_file(ctx, rel, text):
    out = []
    if ctx.ignored(rel):
        return out
    cat, lang = ctx.files.get(rel, (inv.classify(rel), inv.LANG_BY_EXT.get(os.path.splitext(rel)[1].lower(), "")))
    if cat not in ("code", "test"):
        return out
    is_test = cat == "test"
    kernel_file = ctx.is_kernel(rel)
    lines = text.splitlines()
    mlines = inv.mask_code(text, lang, strings="sql").splitlines()   # comments blanked, SQL / prose strings masked

    # 边界
    src_mod = ctx.module_of(rel)
    if not is_test and src_mod and lang in inv.RESOLVED_LANGS:
        allowed = set(ctx.mod_by_name[src_mod].get("may_depend_on", []))
        for tgt in sorted(ctx.resolver.resolve(rel, lang, text)):
            tmod = ctx.module_of(tgt)
            if not tmod or tmod == src_mod:
                continue
            if "*" not in allowed and tmod not in allowed:
                ok = ", ".join(sorted(allowed)) or "（不依赖任何模块）"
                out.append(finding("违规", "边界", rel, import_line(text, tgt),
                                   f"模块 {src_mod} 依赖了 {tmod}（`{tgt}`）；内核只允许 {src_mod} → {ok}",
                                   f"改为通过 {ok} 提供的接口完成；如果确实需要这条依赖，停下来向人提议修改边界"))

    # 依赖泄漏：外部依赖的包只许在它的端口里被 import
    if not is_test and ctx.deps and lang in inv.RESOLVED_LANGS:
        imported = inv.external_imports(rel, lang, text, ctx.resolver)
        for d in ctx.deps:
            if any_match(rel, d["port"]):
                continue
            hit = sorted(p for p in d["packages"] if p in imported or any(i.startswith(p + "/") or i.startswith(p + ".")
                                                                         for i in imported))
            if hit:
                where = ", ".join(d["port"]) or "（内核没写端口）"
                out.append(finding("违规", "依赖泄漏", rel, import_line_pkg(text, hit[0]),
                                   f"直接使用外部依赖 {d['name']}（{', '.join(hit)}）；它只许在 {where} 里使用",
                                   f"改为调用 {where} 提供的接口；如果端口缺这个能力，在端口里补，而不是在这里直连"))

    if is_test and not ctx.check_tests:
        return out

    # 状态集合
    by_field = {}
    for s in ctx.states:
        if s.get("applies_to") and not any_match(rel, s["applies_to"]):
            continue
        if s.get("field"):
            by_field.setdefault(s["field"], []).append(s)
    for field, sets in by_field.items():
        allowed_vals = {v for s in sets for v in s["values"]}
        names = "/".join(s["name"] for s in sets)
        cmps, lit, any_assign = state_regexes(field)
        undeclared, bypass = {}, []
        for i, ln in enumerate(lines, 1):
            if COMMENT_LINE.match(ln):
                continue
            vals = []
            code = mlines[i - 1] if i - 1 < len(mlines) else ln       # a comparison in a comment or a string is no state
            for cmp_ in cmps:
                for m in inv.state_matches(cmp_, ln, code):
                    vals += inv.strings_in(m.group(1))
            for m in inv.state_matches(lit, ln, code):
                vals.append(m.group(2))
            for v in vals:
                if v not in allowed_vals and not v.isdigit():
                    undeclared.setdefault(v, i)
            owner_zone = [s.get("owner", "") for s in sets] + [p for s in sets for p in s.get("assign_only_in", [])]
            restricted = [s for s in sets if s.get("assign_only_in")]
            code = mlines[i - 1] if i - 1 < len(mlines) else ln       # `WHERE state='x'` in a SQL string is no assignment
            if restricted and not any_match(rel, owner_zone) and (any_assign.search(code) or lit.search(code)):
                bypass.append(i)
        for v, i in undeclared.items():
            out.append(finding("违规", "未声明状态", rel, i,
                               f"字段 `{field}` 被比较或赋值为 '{v}'，但 {names} 只有：{', '.join(sorted(allowed_vals))}",
                               "改用已声明的状态；如果这是一个新状态，停下来向人提议修改内核"))
        if bypass:
            zone = ", ".join(sorted({p for s in restricted for p in s.get("assign_only_in", [])}))
            out.append(finding("违规", "绕过迁移", rel, bypass[0],
                               f"直接给 `{field}` 赋值（第 {', '.join(map(str, bypass[:6]))} 行）；状态只能在 {zone} 里改变",
                               f"调用 {zone} 提供的迁移或构造函数，不要直接赋值"))

    for s in ctx.states:
        mode = s.get("raw_literals", "warn")
        if mode == "allow" or rel == s.get("owner") or kernel_file:
            continue
        if s.get("applies_to") and not any_match(rel, s["applies_to"]):
            continue
        vals = set(s["values"])
        field = s.get("field")
        hits = []
        for i, ln in enumerate(lines, 1):
            if COMMENT_LINE.match(ln):
                continue
            code = mlines[i - 1] if i - 1 < len(mlines) else ln       # a value in a trailing comment, a JSON / SQL string: not code
            found = [v for v in inv.strings_in(code) if v in vals]
            if not found:
                continue
            ctx_hit = (field and re.search(r"\b(?:" + field + r")\b", code)) or \
                re.search(r"\bcase\b|\bwhen\b|===?|!==?|\bin\s*[\(\[\{]", code)
            if ctx_hit:
                hits.append((i, found[0]))
        if hits:
            sev = "违规" if mode == "forbid" else "提示"
            where = ", ".join(f"{i}:'{v}'" for i, v in hits[:6])
            out.append(finding(sev, "裸状态值", rel, hits[0][0],
                               f"以裸字符串使用 {s['name']} 的取值（{where}）",
                               f"从 `{s.get('owner', '内核')}` 导入 {s['name']}，用它的成员或判断函数代替字面量"))

    # 概念重定义 / 术语漂移 / 私自定义状态集
    if not kernel_file:
        defs = inv.extract_defs(text, lang, rel, cat)
        for d in defs:
            if d["name"] in ctx.avoid:
                out.append(finding("违规", "术语漂移", rel, d["line"],
                                   f"`{d['name']}` 是内核禁用的名字：内核把这个概念叫 `{ctx.avoid[d['name']]}`",
                                   f"改用 `{ctx.avoid[d['name']]}`；如果它其实是另一个概念，停下来请人把它写进内核"))
            if d["name"] in ctx.concepts and ctx.homes.get(d["name"]) == rel:
                continue
            if d["name"] in ctx.concepts:
                out.append(finding("违规", "重定义概念", rel, d["line"],
                                   f"在内核之外定义了内核概念 `{d['name']}`",
                                   "删除这个定义，从内核导入；如果它其实是另一个概念，改名并请人把它写进内核"))
            if len(d["values"]) >= 2:
                dv = {v.lower() for v in d["values"]}
                for s in ctx.states:
                    sv = {v.lower() for v in s["values"]}
                    if len(dv & sv) >= 2 and len(dv & sv) / len(dv | sv) >= 0.5:
                        out.append(finding("违规", "私有状态集", rel, d["line"],
                                           f"`{d['name']}` 与内核的 {s['name']} 取值重叠，是一套私自定义的状态",
                                           f"删除它，改用 {s['name']}"))
                        break

    # 业务常量又写成数值；派生属性被赋值
    if not is_test:
        out += check_values(ctx, rel, text, lines, consts=not kernel_file, mlines=mlines, lang=lang)   # a derived value is never written, kernel file or not

    # 体量
    limit = ctx.spec.get("limits", {}).get("max_file_lines")
    if limit and not any_match(rel, ctx.spec.get("limits", {}).get("exclude", [])):
        n = sum(1 for ln in lines if ln.strip())
        if n > limit:
            out.append(finding("提示", "超长", rel, 1, f"{n} 行，超过上限 {limit}",
                               "按职责拆分，或在接口不变的前提下整块重生成"))
    return out


def check_values(ctx, rel, text, lines, consts=True, mlines=None, lang=""):
    """`mlines`: the lines with comments blanked and prose / SQL / JSON strings masked (same length), so a number in
    a comment or a `.paid_at = ` inside a string is no hit."""
    out = []
    if mlines is None:
        mlines = inv.mask_code(text, lang, strings="sql").splitlines()
    mlines = list(mlines) + [""] * (len(lines) - len(mlines))

    defs = ctx.const_defs()
    for c in (ctx.spec.get("constants", []) if consts else []):
        want = km.duration_seconds(c["const"]) if c["base"] == "duration" else None
        if not want:
            continue
        d = defs.get(c["id"])
        sym = d[2] if d else inv.symbol_name(c["anchor"].partition("::")[2])
        sym_rx = re.compile(r"(?<![\w$])" + re.escape(sym) + r"(?![\w$])") if sym else None
        hits = []
        for i, ln in enumerate(lines, 1):
            if (d and (rel, i) == (d[0], d[1])) or COMMENT_LINE.match(ln) or (sym_rx and sym_rx.search(mlines[i - 1])):
                continue
            spans = duration_spans(mlines[i - 1], want)
            if spans:
                hits.append((i, spans[0].strip()))
        if hits:
            sev = "违规" if rel in c["used_in"] else "提示"
            where = "，".join(f"{i}:`{sp}`" for i, sp in hits[:6])
            label = f"{c['term']}（{c['id']} = {c['const']}）" if c["term"] else f"{c['id']}（{c['const']}）"
            msg = f"把{label}又写成了数值：{where}"
            if sev == "违规":
                msg += f"；内核说{'、'.join(c['used_by'])}用的就是这个常量"
            out.append(finding(sev, "硬编码常量", rel, hits[0][0], msg,
                               f"改为引用 `{sym}`（定义在 `{c['anchor'].partition('::')[0]}`）；"
                               "如果这里是另一个碰巧相等的时长，给它起自己的名字"))
    for dv in ctx.spec.get("derived", []):
        opath, _, osym = dv["anchor"].partition("::")
        if rel == opath:
            continue
        names = {dv["object"], inv.symbol_name(osym)} - {""}
        bare = inv.mask_code(text, lang)          # the names count where they are code, not in a comment or a string
        if not any(re.search(r"(?<![\w$])" + re.escape(n) + r"(?![\w$])", bare) for n in names):
            continue
        p = re.escape(dv["prop"])
        rx = re.compile(r"(?:\.[ \t]*" + p + r"|\[[ \t]*['\"]" + p + r"['\"][ \t]*\])[ \t]*[+\-*/]?=(?![=>])")
        hits = [i for i, ln in enumerate(lines, 1) if not COMMENT_LINE.match(ln) and rx.search(mlines[i - 1])]
        if hits:
            out.append(finding("违规", "写派生值", rel, hits[0],
                               f"给派生属性 `{dv['object']}.{dv['prop']}` 赋值（第 {', '.join(map(str, hits[:6]))} 行）；"
                               f"它由 {dv['derived']} 算出，读的时候计算，不存储",
                               "删掉赋值，需要它时调用计算它的函数或 getter；如果它其实要存下来，"
                               "停下来请人把它改成普通属性加一条不变量"))
    return out


# ---------------------------------------------------------------- global checks

def locate(root, ref):
    """'path' or 'path::Symbol' -> (exists, line). A directory counts as existing."""
    path, _, marker = ref.partition("::")
    full = os.path.join(root, path)
    if os.path.isdir(full):
        return True, 0
    if not os.path.isfile(full):
        return False, 0
    if not marker:
        return True, 0
    rx = re.compile(r"(?<![\w$])" + re.escape(marker) + r"(?![\w$])")
    code = bool(lang_of(path))                       # in source, a mention inside a comment is not the definition
    for i, ln in enumerate(read(root, path).splitlines(), 1):
        if rx.search(ln) and not (code and COMMENT_LINE.match(ln)):
            return True, i
    return False, 0


def check_constants(ctx):
    """Each business constant's one definition in code holds the kernel's value, and code refers to it."""
    out = []
    defs = ctx.const_defs()
    code_files = [r for r, (cat, _) in ctx.files.items() if cat == "code"]
    for c in ctx.spec.get("constants", []):
        path, _, sym = c["anchor"].partition("::")
        found, at = locate(ctx.root, c["anchor"])
        if not sym or not found:
            continue                                     # 配对断裂 reports it
        name, d = inv.symbol_name(sym), defs.get(c["id"])
        label = f"{c['id']}（{c['term']}）" if c["term"] else c["id"]
        val = inv.code_value(d[3]) if d and d[3] else None
        if val and val[0] == "name" and str(val[1]) != str(c["const"]):
            val = None
        if d is None or val is None:
            said = f"`{name}` 的值是 `{d[3][:60]}`，不是检查器能读的字面量" if d and d[3] else f"在 `{path}` 里找不到给 `{name}` 赋值的那一行"
            out.append(finding("提示", "常量无法核对", path, d[1] if d else at, f"常量 {label}：{said}，核对不了它是否等于 {c['const']}",
                               "写成字面量或算式；如果它来自配置文件，让锚点指向配置文件里的那一项"))
        else:
            ok, said = const_matches(c, name, val)
            if not ok:
                kernel = ctx.is_kernel(path)
                out.append(finding("内核缺口" if kernel else "违规", "常量漂移", path, d[1],
                                   f"常量 {label}在内核里是 {c['const']}，代码里 `{name} = {d[3][:60]}` 是 {said}",
                                   f"人来决定哪个对：改 `{name}`，或改内核里 {c['id']} 的 const" if kernel else
                                   f"把 `{name}` 改成 {c['const']}；如果代码才是对的，停下来请人改内核里 {c['id']} 的 const"))
        if word_refs(ctx, name, code_files, (d[0], d[1]) if d else (path, at)):
            continue
        if c["used_by"]:
            # report it where the fix goes: the first place that should use it and that the AI may edit
            fixable = [x for x in c["used_in"] if os.path.isfile(os.path.join(ctx.root, x)) and not ctx.is_kernel(x)]
            out.append(finding("违规" if fixable else "内核缺口", "常量未使用", fixable[0] if fixable else path,
                               0 if fixable else (d[1] if d else at),
                               f"内核说{'、'.join(c['used_by'])}用到常量 {label}，但代码里除了定义，没有任何地方引用 `{name}`",
                               f"在实现它们的地方（{', '.join(f'`{x}`' for x in c['used_in']) or '对应的代码'}）引用 `{name}`，不要另写数值"))
        else:
            out.append(finding("提示", "常量未使用", path, d[1] if d else at, f"常量 {label} 在代码里除了定义没人引用",
                               "删掉它，或在用到这个参数的地方引用它；内核里也该有规则（uses）或触发（after）引用它"))
    return out


def cron_in_code(ctx, cron):
    want = " ".join(cron.split())
    for rel in ctx.all_files:
        if rel in ctx.files or os.path.splitext(rel)[1].lower() in (".yaml", ".yml", ".json", ".toml"):
            if want in " ".join(ctx.text(rel).split()):
                return True
    return False


def check_triggers(ctx):
    """An automatic trigger is wired: whoever runs it (the system role, or the triggering action in `same`
    mode) calls the action's entry point."""
    out = []
    code_files = [r for r, (cat, _) in ctx.files.items() if cat == "code"]
    for tr in ctx.spec.get("triggers", []):
        apath, _, asym = tr["anchor"].partition("::")
        found, at = locate(ctx.root, tr["anchor"])
        if not asym or not found:
            continue                                     # 配对断裂 reports it
        name = inv.symbol_name(asym)
        ref_files = {f for f, _ in word_refs(ctx, name, code_files, (apath, at))}
        runners = [(r["role"], km.anchor_path(r["anchor"])) for r in tr["runners"]
                   if os.path.isfile(os.path.join(ctx.root, km.anchor_path(r["anchor"])))]
        for t in tr["triggers"]:
            if t["mode"] == "same" and t["done"]:
                place = km.anchor_path(t["done_anchor"])
                if not place or not os.path.isfile(os.path.join(ctx.root, place)) or place in ref_files:
                    continue
                why = f"要在 {t['done']} 成功后、同一事务里执行，但 {t['done']} 所在的 `{place}` 里没有调用 `{name}`"
                fix = f"在 {t['done']} 的实现里、提交之前调用 `{name}`"
            else:
                wired = any(p in ref_files for _, p in runners) if runners else bool(ref_files)
                if wired or (t["every"] and cron_in_code(ctx, t["every"])):
                    continue
                if runners:
                    place = runners[0][1]
                    why = f"应由 {runners[0][0]} 自动执行（{t['text']}），但 `{place}` 里没有调用 `{name}`"
                    fix = f"在 `{place}` 里按“{t['text']}”调度 `{name}`"
                else:
                    place = apath
                    why = f"应自动执行（{t['text']}），但代码里没有任何地方调用 `{name}`"
                    fix = (f"在执行它的地方按“{t['text']}”调度 `{name}`；内核里也该给它一个带 anchor 的系统角色"
                           "（actors 里 kind: system 的角色）")
            kernel = ctx.is_kernel(place)
            out.append(finding("内核缺口" if kernel else "违规", "触发未接线", place, 0, f"动作 {tr['action']} {why}",
                               ("它在内核路径里，只有人能改：" if kernel else "") + fix))
    return out


def lang_of(path):
    return inv.LANG_BY_EXT.get(os.path.splitext(path)[1].lower(), "")


def action_body(ctx, anchor):
    """(path, line, source) of an action's definition in code, or None when it cannot be found."""
    path, _, sym = anchor.partition("::")
    name = inv.symbol_name(sym)
    if not name or not os.path.isfile(os.path.join(ctx.root, path)):
        return None
    text = ctx.text(path)
    line = inv.def_line(text, name, inv.symbol_owner(sym))
    return (path, line, inv.body_of(text, line)) if line else None


def check_invariants(ctx):
    """Every action that could break an invariant calls the assertion that enforces it; every action that moves an
    object into a state with a state condition sets (or clears) the properties the condition names."""
    out = []
    for iv in ctx.spec.get("preserve", []):
        label = f"{iv['id']}（{iv['def']}）" if iv["def"] else iv["id"]
        calls = [inv.symbol_name(a.partition("::")[2]) for a in iv["calls"] if locate(ctx.root, a)[0]]
        for act in iv["actions"] if calls else []:
            hit = action_body(ctx, act["anchor"])
            if not hit or inv.symbol_name(act["anchor"].partition("::")[2]) in calls:
                continue
            path, line, body = hit
            code = inv.mask_code(body, lang_of(path))        # a mention in a comment or a string is not a call
            if any(re.search(r"(?<![\w$])" + re.escape(c) + r"(?![\w$])", code) for c in calls):
                continue
            kernel = ctx.is_kernel(path)
            names = "、".join(f"`{c}`" for c in calls)
            out.append(finding("内核缺口" if kernel else "违规", "不变量未守住", path, line,
                               f"动作 {act['action']} 会{'、'.join(act['why'])}，可能让 {label}不成立；但它的实现里没有调用强制它的 {names}",
                               ("它在内核路径里，只有人能改：" if kernel else "") +
                               f"在 {act['action']} 改完数据、提交之前调用 {names}；如果它经由别的函数间接调用，把那个函数也写进 {iv['id']} 的 enforced_by"))
        for ent in iv["entering"]:
            hit = action_body(ctx, ent["anchor"])
            if not hit:
                continue
            path, line, body = hit
            code = inv.mask_code(body, lang_of(path), strings=False)
            need_set = ent.get("missing", iv["present"] + iv["absent"])   # the plan leaves out what a guard or the source states already guarantee
            missing = [ref for ref in need_set
                       if not re.search(r"(?<![\w$])" + re.escape(ref.partition(".")[2]) + r"(?![\w$])", code)]
            if not missing:
                continue
            need = "、".join(f"{ref} {'有值' if ref in iv['present'] else '为空'}" for ref in missing)
            kernel = ctx.is_kernel(path)
            out.append(finding("内核缺口" if kernel else "违规", "不变量未守住", path, line,
                               f"动作 {ent['action']} 让对象进入 {ent['state']}，{label}要求这时 {need}；但它的实现里没有出现 "
                               + "、".join(f"`{r.partition('.')[2]}`" for r in missing),
                               ("它在内核路径里，只有人能改：" if kernel else "") +
                               f"在 {ent['action']} 里、改状态的同一处给 " + "、".join(f"`{r.partition('.')[2]}`" for r in missing)
                               + " 赋值（或清空）"))
    return out


def has_acceptance_or_stop_cmd(chk_or_spec, acceptance_cmd=None):
    """True when `acceptance_cmd` or at least one `stop`/`ci` command is wired (`when: fast` alone does not count)."""
    if isinstance(acceptance_cmd, dict) and isinstance(acceptance_cmd.get("run"), str) and acceptance_cmd["run"].strip():
        return True
    if isinstance(acceptance_cmd, str) and acceptance_cmd.strip():
        return True
    if not isinstance(chk_or_spec, dict):
        return False
    cmds = chk_or_spec.get("commands")
    if not isinstance(cmds, (list, tuple)):
        return False
    for c in cmds:
        nc = km.normalize_command(c, allow_str=False)
        if nc and nc.get("when", "stop") in ("stop", "ci"):
            return True
    return False


def check_kernel_gaps(ctx, parent_has_acceptance_cmd=False):
    out = check_constants(ctx) + check_triggers(ctx) + check_invariants(ctx)
    for invt in ctx.spec.get("invariants", []):
        refs = invt.get("enforced_by", [])
        kind = invt.get("label", "不变量")
        label = f"{invt['id']}（{invt.get('rule', '')}）"
        if not refs:
            if not invt.get("silent_empty") and not ctx.model:   # a metamodel kernel reports this itself (C2/C9/C10 below)
                out.append(finding("内核缺口", "不变量无强制", "", 0, f"不变量 {label} 没有任何类型、约束、断言或测试来强制",
                                   "人来决定由什么强制它，写进 enforced_by"))
            continue
        for ref in refs:
            path, _, marker = ref.partition("::")
            ok, _ = locate(ctx.root, ref)
            if ok:
                continue
            if not os.path.exists(os.path.join(ctx.root, path)):
                out.append(finding("内核缺口", f"{kind}无强制", path, 0, f"{kind} {label} 声称由 `{path}` 强制或定义，但文件不存在"))
            else:
                out.append(finding("内核缺口", f"{kind}无强制", path, 0,
                                   f"{kind} {label} 声称由 `{path}` 中的 `{marker}` 强制，但找不到它"))
    # 配对：内核里的每个对象、状态机、动作、角色、错误类型，在代码里都要有它的另一半
    for a in ctx.spec.get("anchors", []):
        ok, _ = locate(ctx.root, a["anchor"])
        if ok:
            continue
        path = a["anchor"].partition("::")[0]
        if ctx.is_kernel(path):
            out.append(finding("内核缺口", "配对断裂", path, 0,
                               f"{a['kind']} {a['id']} 的锚点 `{a['anchor']}` 在代码里找不到（它在内核路径里，只有人能补）",
                               f"人在内核代码里补上它，或改正 {ctx.model.src if ctx.model else '内核'} 里的 anchor"))
        else:
            out.append(finding("违规", "配对断裂", path, 0,
                               f"内核要求 {a['kind']} {a['id']} 由 `{a['anchor']}` 实现，但代码里没有它",
                               f"在 `{path}` 里实现它（名字必须一致），不要换个名字或位置另起一套"))
    if ctx.model is not None:
        for g in km.validate(ctx.model):
            if g["level"] == "缺口":
                out.append(finding("内核缺口", g["code"].split(" ", 1)[-1], ctx.model.src, 0, f"{g['where']}：{g['message']}",
                                   g["fix"]))
        n_open = len(ctx.model.open_decisions())
        if n_open:
            out.append(finding("提示", "待决", ctx.model.src, 0, f"内核还有 {n_open} 个待决问题："
                               + "、".join(sorted(ctx.model.open_decisions(), key=km.natural_key)),
                               "这些问题回答之前，相关的违规可能修不对；先请人决定"))
        view = os.path.join(os.path.dirname(os.path.join(ctx.root, ctx.model.src)), km.VIEW_FILE)
        rel_view = os.path.relpath(view, ctx.root)
        if not os.path.isfile(view):
            out.append(finding("内核缺口", "视图缺失", rel_view, 0, f"没有 {km.VIEW_FILE}：人和 AI 都读不到内核",
                               f"运行 `{km.RENDER_CMD}` 并提交"))
        elif read(ctx.root, rel_view) != km.render_view(ctx.model):      # the form `check.view` says, rendered once per model
            out.append(finding("内核缺口", "视图过期", rel_view, 0, f"{km.VIEW_FILE} 与 {ctx.model.src} 不一致（被手改过，或改了模型没重新生成）",
                               f"改内核只改 {ctx.model.src}，然后运行 `{km.RENDER_CMD}` 并提交"))
    acc = ctx.spec.get("acceptance", {})
    if acc.get("ids"):
        adir = acc.get("dir", "tests/acceptance/")
        test_only = bool(acc.get("test_only", False))
        acc_files = [r for r in ctx.files if path_match(r, adir)
                     and (not test_only or ctx.files[r][0] == "test" or km.is_test_path(r))]
        feat_files = [r for r in inv.list_files(ctx.root)[0]
                      if path_match(r, adir) and r not in ctx.files and not ctx.ignored(r) and r.endswith(".feature")]
        acc_texts = {r: read(ctx.root, r) for r in acc_files}
        texts = list(acc_texts.values()) + [read(ctx.root, r) for r in feat_files]
        blob = "\n".join(texts)
        for i in acc["ids"]:
            if not re.search(r"(?<![A-Za-z0-9])" + re.escape(i) + r"(?![A-Za-z0-9])", blob):   # E5 in test_E5_x, "E5 ...", E5:
                out.append(finding("内核缺口", "验收无测试", adir, 0, f"验收例子 {i} 在 `{adir}` 里没有对应的测试",
                                   "由人批准一个以该编号标记的验收测试"))
        if not parent_has_acceptance_cmd and not has_acceptance_or_stop_cmd(ctx.spec, acc.get("cmd")):
            out.append(finding("提示", "验收未接线命令", adir, 0,
                               f"已声明 {len(acc['ids'])} 条验收例子，但未配置 `check.acceptance_cmd` 或 `when: stop|ci` 验收命令：当前只检查编号文本存在，未实际执行验收测试",
                               "在 `check` 中配置 `acceptance_cmd`（或在 `check.commands` 中加入 `stop`/`ci` 验收命令），让检查器真正运行验收测试"))
        max_mocks = ctx.spec.get("limits", {}).get("max_acceptance_mocks", 5)
        if isinstance(max_mocks, int) and not isinstance(max_mocks, bool) and max_mocks >= 0:
            acc_id_re = re.compile(r"(?<![A-Za-z0-9])(?:" + "|".join(re.escape(i) for i in acc["ids"]) + r")(?![A-Za-z0-9])")
            for r in acc_files:
                cat, lang = ctx.files.get(r, ("", ""))
                if cat != "test" and not km.is_test_path(r):
                    continue
                raw_text = acc_texts[r]
                if test_only and not acc_id_re.search(raw_text):
                    continue
                masked = inv.mask_code(raw_text, lang, strings="sql")
                mc = sum(1 for ln in masked.splitlines() if inv.RE_MOCK.search(ln))
                if mc > max_mocks:
                    out.append(finding("提示", "验收高Mock", r, 1,
                                       f"验收测试里有 {mc} 行出现 mock/stub（超过提示阈值 {max_mocks}）：可能测的是假桩而不是真实系统行为",
                                       "验收例子（E*）应优先走真实边界与真实组件串联；仅在外部网络/第三方 API 边界打桩，内部核心组件不要用假 Mock 替代"))
    return out


def changed_files(root, base):
    if git(root, "rev-parse", "--verify", "--quiet", base) is None:
        return None
    status = {}
    for ln in (git(root, "diff", "--relative", "--name-status", "--no-renames", base) or "").splitlines():
        parts = ln.split("\t")
        if len(parts) >= 2:
            status[parts[-1]] = parts[0][0]
    for ln in (git(root, "ls-files", "-o", "--exclude-standard") or "").splitlines():
        if ln.strip():
            status[ln.strip()] = "A"
    return status


def added_lines(root, base, status, only=None):
    out = {}
    diff = git(root, "diff", "--relative", "-U0", "--no-renames", base, *(["--", *only] if only else [])) or ""
    cur, ln_no = None, 0
    for line in diff.splitlines():
        if line.startswith("+++ "):
            cur = line[6:] if line.startswith("+++ b/") else None
        elif line.startswith("@@"):
            m = re.search(r"\+(\d+)", line)
            ln_no = int(m.group(1)) if m else 0
        elif cur and line.startswith("+"):
            out.setdefault(cur, []).append((ln_no, line[1:]))
            ln_no += 1
    for rel, st in status.items():
        if st == "A" and rel not in out and os.path.isfile(os.path.join(root, rel)) and (not only or rel in only):
            out[rel] = list(enumerate(read(root, rel).splitlines(), 1))
    return out


def guard_patterns(ctx):
    guards_cfg = ctx.spec.get("guards", {})
    enabled = guards_cfg.get("forbid", list(DEFAULT_GUARDS))
    patterns = {k: re.compile(v) for k, v in DEFAULT_GUARDS.items() if k in enabled}
    for c in guards_cfg.get("custom", []):
        patterns[c["name"]] = re.compile(c["pattern"])
    return patterns


def guard_findings(ctx, patterns, rel, lines):
    """Weak types, swallowed exceptions, skipped tests among the added `lines` [(n, text)] of one source file.
    Only source and test files: a Markdown doc or a config may say `as any` or `catch {}` without it being code."""
    if ctx.files.get(rel, ("",))[0] not in ("code", "test"):
        return []
    hits = {}
    whole = ctx.text(rel).splitlines() if "吞掉异常" in patterns else []
    prev_n, prev = None, ""
    for n, text in lines:
        for name, rx in patterns.items():
            if rx.search(text):
                hits.setdefault(name, []).append(n)
        if "吞掉异常" in patterns and re.match(r"^\s*(?:pass|\.\.\.)\s*(?:#.*)?$", text):
            # `except ...:` and `pass` on adjacent lines: the line above is read from the file when the diff
            # only carries the added ones (the `except` may be old), else it must be the previous added line
            above = prev if prev_n == n - 1 else (whole[n - 2] if 2 <= n <= len(whole) + 1 else "")
            if re.match(r"^\s*except\b.*:\s*(?:#.*)?$", above):
                hits.setdefault("吞掉异常", []).append(n)
        prev_n, prev = n, text
    return [finding("违规", name, rel, ns[0], f"新增代码里出现“{name}”（第 {', '.join(map(str, ns[:6]))} 行）",
                    "去掉它，正面解决类型、异常或测试的问题；确有必要时请人批准")
            for name, ns in hits.items()]


def check_diff(ctx, base, hook_mode, status=None):
    out = []
    status = changed_files(ctx.root, base) if status is None else status
    if status is None:
        return [finding("提示", "基线", "", 0, f"无法读取 git 基线 `{base}`，跳过改动相关检查")], set()
    patterns = guard_patterns(ctx)
    for rel, st in sorted(status.items()):
        if ctx.is_kernel(rel):
            out.append(finding("违规" if hook_mode else "需人审", "内核改动", rel, 0,
                               f"内核文件被{'删除' if st == 'D' else '修改'}",
                               "AI 不应修改内核：撤销这处改动，在回复里提出建议，由人修改" if hook_mode else
                               "确认这是人有意的内核变更；再用本检查列出受影响的模块"))
        elif st == "D" and inv.classify(rel) == "test" and not ctx.ignored(rel):
            out.append(finding("违规", "删除测试", rel, 0, "删除了测试文件", "恢复它；测试只能由人决定删除"))
        elif st == "A" and rel in ctx.files and ctx.files[rel][0] == "code" and not ctx.module_of(rel) \
                and not ctx.ignored(rel):
            out.append(finding("违规", "无主新文件", rel, 0, "新文件不属于内核规格里的任何模块",
                               "把它放进已有模块的目录；如果需要新模块，停下来向人提议"))
    for rel, lines in added_lines(ctx.root, base, status).items():
        if inv.is_skipped(rel) or ctx.ignored(rel):
            continue
        out += guard_findings(ctx, patterns, rel, lines)      # kernel files too: they deserve these checks most
        if ctx.is_kernel(rel):
            continue
        limit = ctx.spec.get("limits", {}).get("max_file_lines")
        if limit and rel in ctx.files and not any_match(rel, ctx.spec.get("limits", {}).get("exclude", [])):
            n = sum(1 for ln in read(ctx.root, rel).splitlines() if ln.strip())
            if n > limit:
                out.append(finding("违规", "超长", rel, 1, f"改动后 {n} 行，超过上限 {limit}",
                                   "拆分，或整块重生成成更小的单元"))
    return out, set(status)


def command_stages_for(stage):
    """Map bool or stage string to the set of command `when` stages eligible to execute."""
    if not stage or stage == "none":
        return set()
    if stage == "fast":
        return {"fast"}
    if stage == "stop":
        return {"fast", "stop"}
    return {"fast", "stop", "ci"}


def stop_command_stage(val):
    """Map `check.loop.run_commands` (bool or stage name) to the command stage for `--hook stop`.
    `True` (or omitted/None) runs fast + stop commands while leaving heavy `when: ci` commands for CLI/CI."""
    if val is None or val is True or val == "stop":
        return "stop"
    if not val or val == "none":
        return "none"
    if val == "fast":
        return "fast"
    if val in ("all", "ci"):
        return "all"
    return "stop"


def run_command_list(root, cmds, stage="all", default_when="stop",
                     default_fix="修好它；如果失败的是验收测试，说明行为与内核不符", allow_str=False):
    if not isinstance(cmds, (list, tuple)):
        return []
    allowed = command_stages_for(stage)
    if not allowed:
        return []
    out = []
    for raw in cmds:
        c = km.normalize_command(raw, default_when=default_when, allow_str=allow_str)
        if not c:
            continue
        when = c["when"]
        if when not in allowed:
            continue
        to = c.get("timeout")
        timeout = to if (isinstance(to, (int, float)) and not isinstance(to, bool) and math.isfinite(to) and to > 0) else 900
        try:
            r = subprocess.run(c["run"], shell=True, cwd=root, capture_output=True, text=True, timeout=timeout)
            code, text = r.returncode, (r.stdout + r.stderr)
        except subprocess.TimeoutExpired:
            code, text = -1, "超时"
        if code != 0:
            tail = "\n".join(text.strip().splitlines()[-25:])
            out.append(finding("违规", "命令", "", 0, f"`{c['name']}` 失败（退出码 {code}）：\n{tail}", default_fix))
    return out


ACCEPTANCE_CMD_FIX = "验收测试失败：实现行为未满足内核验收例子；请修正实现，不要修改或删除验收测试"


def run_commands(ctx, stage="all"):
    out = run_command_list(ctx.root, ctx.spec.get("commands"), stage=stage, allow_str=False)
    acmd = ctx.spec.get("acceptance", {}).get("cmd")
    if acmd:
        out += run_command_list(ctx.root, [acmd], stage=stage, default_when="ci",
                                default_fix=ACCEPTANCE_CMD_FIX, allow_str=True)
    return out


# ---------------------------------------------------------------- runs

def module_edges(ctx, rel, text, edges_out):
    """Module-to-module import edges of one file into `edges_out` {from: {to: {source files}}}."""
    cat, lang = ctx.files.get(rel, ("", ""))
    src_mod = ctx.module_of(rel)
    if cat != "code" or not src_mod or lang not in inv.RESOLVED_LANGS:
        return
    for tgt in ctx.resolver.resolve(rel, lang, text):
        tmod = ctx.module_of(tgt)
        if tmod and tmod != src_mod:
            edges_out.setdefault(src_mod, {}).setdefault(tmod, set()).add(rel)


def full_check(ctx, base=None, commands=True, hook_mode=False, scope="all", parent_has_acceptance_cmd=False):
    findings, edges = [], {}
    status = changed_files(ctx.root, base) if base else None
    only = set(status) if scope == "changed" and status is not None else None   # ratchet: scan just the changed files
    for rel, (cat, lang) in sorted(ctx.files.items()):
        if cat in ("code", "test"):
            if only is None or rel in only:
                findings += check_file(ctx, rel, read(ctx.root, rel))
            if cat == "code":
                module_edges(ctx, rel, ctx.text(rel), edges)   # cycles are a property of the whole graph, changed or not
    allowed = {m["name"]: set(m.get("may_depend_on", [])) for m in ctx.modules}
    for cyc in inv.tarjan(sorted(edges), {a: set(b) for a, b in edges.items()}):
        srcs = {f for a in cyc for b, fs in edges.get(a, {}).items() if b in cyc for f in fs}
        if only is not None and not (srcs & only):
            continue                                            # a cycle none of the changed files takes part in
        if all(("*" in allowed[a] or b in allowed[a]) for a in cyc for b in edges.get(a, ()) if b in cyc):
            findings.append(finding("提示", "循环", "", 0, f"规格允许了模块循环依赖：{' ⇄ '.join(cyc)}",
                                    "考虑收紧边界，让依赖单向"))
    unowned = [r for r, (cat, _) in ctx.files.items() if cat == "code" and not ctx.module_of(r)
               and (only is None or r in only)]
    if unowned and ctx.modules:
        findings.append(finding("提示", "无主代码", unowned[0], 0,
                                f"{len(unowned)} 个代码文件不属于任何模块，例如 {', '.join(unowned[:4])}",
                                "把它们归入模块，或在规格里补上模块"))
    findings += check_kernel_gaps(ctx, parent_has_acceptance_cmd=parent_has_acceptance_cmd)
    changed = None
    if base:
        diff_findings, changed = check_diff(ctx, base, hook_mode, status)
        findings += diff_findings
    if scope == "changed" and changed is not None:
        # Ratchet: report flesh findings only in files touched since the base.
        findings = [f for f in findings if f["severity"] not in ("违规", "提示")
                    or not f["file"] or f["file"] in changed or f["check"] in ("命令", "验收未接线命令")]
    if command_stages_for(commands):
        findings += run_commands(ctx, stage=commands)
    return dedupe(findings)


def dedupe(fs):
    seen, out = set(), []
    for f in fs:
        k = (f["severity"], f["check"], f["file"], f["line"], f["message"], f.get("system"))
        if k not in seen:
            seen.add(k)
            out.append(f)
    out.sort(key=lambda f: (SEV_ORDER.index(f["severity"]), f["check"], f["file"], f["line"]))
    return out


def verdict(findings, strict):
    bad = {"违规"} | ({"需人审", "内核缺口"} if strict else set())
    return not any(f["severity"] in bad for f in findings)


def render_groups(findings, for_ai=False):
    titles = {"违规": "违规（AI 应修复）", "需人审": "需人审（内核被改动）",
              "内核缺口": "内核缺口（只有人能补）", "提示": "提示"}
    lines = []
    for s in SEV_ORDER:
        group = [f for f in findings if f["severity"] == s]
        if not group or (for_ai and s == "提示"):
            continue
        lines.append(titles[s])
        for f in group:
            loc = f["file"] + (f":{f['line']}" if f["line"] else "") if f["file"] else "—"
            lines.append(f"  [{f['check']}] {loc}  {f['message']}")
            if f["fix"]:
                lines.append(f"      修法：{f['fix']}")
        lines.append("")
    return lines


def render(findings, spec_src, ok, for_ai=False, systems=None):
    """`systems` {sid: path} (map mode): the findings are grouped by system, the map's own and the code outside systems first."""
    counts = {s: sum(1 for f in findings if f["severity"] == s) for s in SEV_ORDER}
    head = "对齐" if ok else "不对齐"
    lines = [f"内核对齐检查：{head}（" + " · ".join(f"{s} {n}" for s, n in counts.items() if n) + "）"
             if findings else "内核对齐检查：对齐（无发现）", f"规格：{spec_src}", ""]
    if systems is None:
        return "\n".join(lines + render_groups(findings, for_ai)).rstrip() + "\n"
    lines[1] = f"规格：{spec_src}（系统地图：{' · '.join(systems) or '无系统'}）"
    for sid in [None] + list(systems):
        group = [f for f in findings if f.get("system") == sid]
        body = render_groups(group, for_ai)
        if body:
            lines.append("## 地图与系统外" if sid is None else f"## 系统 {sid}（{systems[sid]}）")
            lines += body
    return "\n".join(lines).rstrip() + "\n"


# ---------------------------------------------------------------- several systems (a system map at the root)

def load_system_map(root):
    """The system map at `root`, or None for an ordinary single-kernel repo. A map that cannot be read is a SpecError."""
    load = getattr(km, "load_map", None)
    if load is None:
        return None
    try:
        return load(root)
    except km.ModelError as e:
        raise SpecError(str(e))


def map_gap_findings(SM):
    """The map's own findings (S-codes). Errors stop the check, like a kernel that breaks the metamodel;
    gaps are 内核缺口; the rest are 提示. Then the root KERNEL.md against the rendered map."""
    errors, out = [], []
    for g in SM.validate():
        if g.get("level") == "错误":
            errors.append(g)
            continue
        out.append(finding("内核缺口" if g.get("level") == "缺口" else "提示", str(g.get("code", "")).split(" ", 1)[-1],
                           SM.src, 0, f"{g.get('where', '')}：{g.get('message', '')}", g.get("fix", "")))
    if errors:
        raise SpecError(f"{SM.src} 不符合系统地图的规则（{len(errors)} 处错误）：\n" +
                        "\n".join(f"  [{g.get('code')}] {g.get('where')}  {g.get('message')}" for g in errors[:20]) +
                        ("\n  ……" if len(errors) > 20 else ""))
    view = os.path.join(SM.root, km.VIEW_FILE)
    if not os.path.isfile(view):
        out.append(finding("内核缺口", "视图缺失", km.VIEW_FILE, 0, f"没有根目录的 {km.VIEW_FILE}：人和 AI 都读不到系统地图",
                           f"运行 `{km.RENDER_CMD}` 并提交"))
    elif read(SM.root, km.VIEW_FILE) != km.render_map(SM):
        out.append(finding("内核缺口", "视图过期", km.VIEW_FILE, 0, f"{km.VIEW_FILE} 与 {SM.src} 不一致（被手改过，或改了地图没重新生成）",
                           f"改地图只改 {SM.src}，然后运行 `{km.RENDER_CMD}` 并提交"))
    return out


def system_ctx(SM, sid):
    """(Ctx, source file) of one system, whose kernel is complete and relative to its own directory."""
    root = SM.kernel_root(sid)
    try:
        spec, src, model = load_spec(root)
    except SpecError as e:
        raise SpecError(f"系统 {sid}（{SM.systems[sid]['path']}）：{e}")
    return Ctx(root, spec, model), src


def tag(findings, SM, sid):
    """Make a system's findings repo-relative and say whose they are."""
    prefix = SM.systems[sid]["path"].strip("/")
    for f in findings:
        if f["file"] and prefix not in ("", "."):
            f["file"] = posixpath.join(prefix, f["file"])
        f["system"] = sid
    return findings


class RepoIndex:
    """Every source file of the whole repo and one resolver over it, for imports that cross systems."""

    def __init__(self, SM):
        self.SM = SM
        _, self.surveyed, self.resolver = index_repo(SM.root)
        self.ignores = {}

    def ignored(self, sid, inside):
        if sid not in self.ignores:
            self.ignores[sid] = inv.load_ignore(self.SM.kernel_root(sid))
        return inv.ignored(inside, self.ignores[sid])

    def map_ignored(self, rel):
        return inv.ignored(rel, inv.clean_ignore((self.SM.data.get("check") or {}).get("ignore")))


def cross_findings(idx, rels):
    """违规 for each import in `rels` (repo-relative) of a file inside another system that is not one of its exports."""
    SM, out = idx.SM, []
    for rel in sorted(rels):
        sid, inside = SM.system_of(rel)
        cat, lang = idx.surveyed.get(rel, ("", ""))
        if not sid or cat not in ("code", "test") or lang not in inv.RESOLVED_LANGS or idx.ignored(sid, inside):
            continue
        text, seen = read(SM.root, rel), set()
        for tgt in idx.resolver.resolve(rel, lang, text):
            tsid, _ = SM.system_of(tgt)
            if not tsid or tsid == sid or tgt in seen:
                continue
            seen.add(tgt)
            if any(km.path_matches(tgt, e) for e in SM.systems[tsid].get("exports") or []):
                continue
            out.append(dict(finding(
                "违规", "跨系统直接引用", rel, import_line(text, tgt),
                f"系统 {sid} 的代码直接引用了系统 {tsid} 的内部文件 `{tgt}`（不在它的 exports 里）",
                f"通过 {tsid} 的契约（provided_by 指向的接口）调用；或者让 {tsid} 在地图里把这条路径列进 exports"),
                system=sid))
    return out


def outside_findings(SM, idx, files, new_only=False):
    """Code outside every system's path and not ignored. 提示 as a count; 违规 per file for `new_only` (a new file)."""
    out = [r for r in sorted(files) if idx.surveyed.get(r, ("",))[0] == "code" and SM.system_of(r)[0] is None
           and not idx.map_ignored(r)]
    if not out:
        return []
    if new_only:
        return [finding("违规", "系统外代码", r, 0, "新文件不在地图里任何一个系统的路径下",
                        "放进已有系统的目录；如果需要新系统，停下来向人提议") for r in out]
    return [finding("提示", "系统外代码", out[0], 0, f"{len(out)} 个代码文件不属于任何系统，例如 {', '.join(out[:4])}",
                    "把它们归入系统，或在地图里补上系统")]


def map_check(SM, base=None, commands=True, hook_mode=False, scope="all", only_touched=False):
    """The full check of a repo with several systems: each system's own check with its directory as the root, the map's
    findings, imports across systems, and code outside every system. `only_touched`: just the systems with files
    changed since `base`."""
    findings = map_gap_findings(SM)
    status = changed_files(SM.root, base) if base else None
    only = set(status) if scope == "changed" and status is not None else None
    touched = {SM.system_of(r)[0] for r in status} if status is not None else None
    mchk = SM.data.get("check") if isinstance(SM.data.get("check"), dict) else {}
    macmd = km.normalize_command(mchk.get("acceptance_cmd"), default_name="验收测试", default_when="ci")
    root_has_acc = has_acceptance_or_stop_cmd(mchk, macmd)
    ctxs = {}
    for sid in SM.systems:
        if only_touched and touched is not None and sid not in touched:
            continue
        ctx, _ = ctxs[sid] = system_ctx(SM, sid)
        findings += tag(full_check(ctx, base=base, commands=commands, hook_mode=hook_mode, scope=scope,
                                   parent_has_acceptance_cmd=root_has_acc), SM, sid)
    idx = RepoIndex(SM)
    in_scope = [r for r in idx.surveyed if only is None or r in only]
    in_scope = [r for r in in_scope if SM.system_of(r)[0] in ctxs or SM.system_of(r)[0] is None]
    # the map itself changed (an `exports` tightened, a path moved): every system's imports are judged anew,
    # not only the touched systems' files
    map_changed = status is not None and any(km.norm_path(r) == km.norm_path(SM.src) for r in status)
    findings += cross_findings(idx, [r for r in idx.surveyed if SM.system_of(r)[0]] if map_changed else in_scope)
    findings += outside_findings(SM, idx, in_scope)
    if status is not None:                 # kernel files of the map itself and new code outside systems
        owned = [r for r in status if SM.system_of(r)[0] is None]
        for rel in sorted(owned):
            if any(km.path_matches(rel, k) for k in list(SM.kernel_paths()) + list(km.SPEC_FILES) + [km.VIEW_FILE]):
                findings.append(finding("违规" if hook_mode else "需人审", "内核改动", rel, 0,
                                        f"内核文件被{'删除' if status[rel] == 'D' else '修改'}",
                                        "AI 不应修改内核：撤销这处改动，在回复里提出建议，由人修改" if hook_mode else
                                        "确认这是人有意的内核变更；再用本检查列出受影响的系统"))
        findings += outside_findings(SM, idx, [r for r in owned if status[r] == "A"], new_only=True)
    if command_stages_for(commands):
        findings += run_command_list(SM.root, mchk.get("commands"), stage=commands, allow_str=False)
        if macmd:
            findings += run_command_list(SM.root, [macmd], stage=commands, default_when="ci",
                                         default_fix=ACCEPTANCE_CMD_FIX, allow_str=True)
    return dedupe(findings)


def map_post(SM, rels):
    """违规 findings of files just edited in a repo with several systems: each file is checked with its own system's
    kernel and its path inside the system, plus imports across systems; a file outside every system is ownerless."""
    fs, by_system, outside = [], {}, []
    for rel in rels:
        sid, inside = SM.system_of(rel)
        if sid:
            by_system.setdefault(sid, []).append(inside)
        else:
            outside.append(rel)
    for sid, inner in by_system.items():
        ctx, _ = system_ctx(SM, sid)
        inner = [r for r in inner if not ctx.ignored(r)]
        if inner:
            fs += tag(post_findings(ctx, inner), SM, sid)
    langs = {inv.LANG_BY_EXT.get(os.path.splitext(r)[1].lower(), "") for r in rels}
    if langs & inv.RESOLVED_LANGS or outside:
        idx = RepoIndex(SM)
        fs += cross_findings(idx, [r for r in rels if SM.system_of(r)[0]])
        fresh = [r for r in outside if git(SM.root, "ls-files", "--error-unmatch", r) is None]
        fs += outside_findings(SM, idx, fresh, new_only=True)
    return fs


OUT_DIR = os.path.join(".kernel-map", "out")


def write_report(root, text):
    d = os.path.join(root, OUT_DIR)
    os.makedirs(d, exist_ok=True)
    gi = os.path.join(d, ".gitignore")
    if not os.path.exists(gi):
        with open(gi, "w", encoding="utf-8") as f:
            f.write("# kernel-map scratch output, not part of the project\n*\n")
    with open(os.path.join(d, "alignment.md"), "w", encoding="utf-8") as f:
        f.write(text)


def post_findings(ctx, rels):
    """The 违规 findings of the files just edited (`rels` relative to ctx.root): per-file checks, the single-file diff
    guards (weak types, swallowed exceptions, skipped tests), and a new file that belongs to no module."""
    root, fs = ctx.root, []
    patterns = guard_patterns(ctx)
    for rel in rels:
        fs += [f for f in check_file(ctx, rel, read(root, rel)) if f["severity"] == "违规"]
        tracked = git(root, "ls-files", "--error-unmatch", rel)
        # the single-file diff guards (weak types, swallowed exceptions, skipped tests) right after the edit, not only at Stop
        if tracked is not None and git(root, "rev-parse", "--verify", "--quiet", "HEAD") is not None:
            added = added_lines(root, "HEAD", {}, only=[rel]).get(rel, [])
        else:                       # untracked, or no HEAD yet (a staged file in a fresh repo): new, guard the whole file
            added = list(enumerate(read(root, rel).splitlines(), 1))
        if added:
            fs += guard_findings(ctx, patterns, rel, added)
        if tracked is None and ctx.files.get(rel, ("",))[0] == "code" and not ctx.module_of(rel) and ctx.modules \
                and not ctx.ignored(rel):
            fs.append(finding("违规", "无主新文件", rel, 0, "新文件不属于内核规格里的任何模块",
                              "放进已有模块的目录；如果需要新模块，停下来向人提议"))
    return fs


def hook_post(agent, spec_path, root=None):
    ev = agent_io.read_event(agent)
    if not agent_io.is_edit(ev.tool) or not ev.paths:
        return agent_io.post_ok(ev)
    root = root or ev.root
    rels = []
    for target in ev.paths:
        rel = os.path.relpath(target, os.path.realpath(root)).replace(os.sep, "/")
        if not rel.startswith("..") and inv.classify(rel) in ("code", "test") and os.path.isfile(target):
            rels.append(rel)
    if not rels:
        return agent_io.post_ok(ev)
    try:
        SM = load_system_map(root)
        if SM:
            fs, src, systems = map_post(SM, rels), SM.src, {s: v["path"] for s, v in SM.systems.items()}
        else:
            spec, src, model = load_spec(root, spec_path)
            ctx = Ctx(root, spec, model)
            rels = [r for r in rels if not ctx.ignored(r)]
            fs, systems = post_findings(ctx, rels) if rels else [], None
    except SpecError:
        return agent_io.post_ok(ev)
    if not fs:
        return agent_io.post_ok(ev)
    return agent_io.post_feedback(ev, render(dedupe(fs), src, False, for_ai=True, systems=systems) +
                                  "请现在修正以上问题，让这些文件对齐内核。不要修改内核文件来“通过”检查。")


def _rm(path):
    try:
        os.remove(path)
    except OSError:
        pass


def hook_stop(agent, spec_path, root=None):
    ev = agent_io.read_event(agent)
    root = root or ev.root
    if agent_io.stop_aborted(ev):      # the user cancelled, or the run errored out: never ask it to carry on
        return agent_io.stop_allow(ev)
    try:
        SM = load_system_map(root)
        if SM:                         # the systems touched since the base, plus the map
            loop = (SM.data.get("check") or {}).get("loop") or {}
            systems = {s: v["path"] for s, v in SM.systems.items()}
            src = SM.src
            fs = map_check(SM, base=loop.get("base", "HEAD"), commands=stop_command_stage(loop.get("run_commands", True)),
                           hook_mode=True, scope=loop.get("scope", "all"), only_touched=True)
        else:
            spec, src, model = load_spec(root, spec_path)
            loop, systems = spec.get("loop", {}), None
            ctx = Ctx(root, spec, model)
            fs = full_check(ctx, base=loop.get("base", "HEAD"), commands=stop_command_stage(loop.get("run_commands", True)),
                            hook_mode=True, scope=loop.get("scope", "all"))
    except SpecError:
        return agent_io.stop_allow(ev)
    ok = verdict(fs, strict=False)
    write_report(root, render(fs, src, ok, systems=systems))
    sid = agent_io.session_id(ev)           # one counter per session: two agents in one repo do not share rounds
    counter = os.path.join(root, OUT_DIR, "stop-rounds" + (f"-{sid}" if sid else ""))
    if ok:
        _rm(counter)
        return agent_io.stop_allow(ev)
    try:
        with open(counter, encoding="utf-8") as f:
            rounds = int(f.read().strip() or 0)
    except (OSError, ValueError):
        rounds = 0
    rounds += 1
    try:
        max_rounds = max(0, int(loop.get("max_rounds", 2)))
    except (TypeError, ValueError):
        max_rounds = 2
    if rounds > max_rounds:
        _rm(counter)
        return agent_io.stop_allow(ev, (
            f"kernel-map：连续 {max_rounds} 轮修复后仍未对齐内核，按熔断规则停下。"
            "问题很可能在上游：内核模型本身不对，或缺了一条需要人做的决定。"
            f"详情见 {OUT_DIR}/alignment.md。"))
    with open(counter, "w", encoding="utf-8") as f:
        f.write(str(rounds))
    return agent_io.stop_continue(ev, render(fs, src, ok, for_ai=True, systems=systems) +
                                  f"\n第 {rounds}/{max_rounds} 轮：代码还没有对齐内核，先修正“违规”再结束。"
                                  "不要修改内核文件、测试或检查规则来“通过”。如果某条违规只有改内核才能解决，"
                                  "停下来向用户说明需要做什么决定。")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", default=None)
    ap.add_argument("--spec")
    ap.add_argument("--base", help="git 基线（如 HEAD、origin/main），用于检查本次改动")
    ap.add_argument("--no-commands", action="store_true")
    ap.add_argument("--commands", choices=["none", "fast", "stop", "ci", "all"], default="all",
                    help="要运行的 check.commands 级别：none 不运行 · fast 仅秒级快检 · stop 含收工检查 · ci/all 全部（含 ci 与 acceptance_cmd）")
    ap.add_argument("--strict", action="store_true", help="内核缺口与需人审也算失败")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--out")
    ap.add_argument("--scope", choices=["all", "changed"], default="all",
                    help="changed：只报告相对 --base 改动过的文件（在已失控的仓库里逐步收紧）")
    ap.add_argument("--hook", choices=["post", "stop"])
    ap.add_argument("--agent", choices=agent_io.AGENTS, help="钩子方言；省略时按输入猜测")
    args = ap.parse_args()
    if args.hook == "post":
        sys.exit(hook_post(args.agent, args.spec, os.path.abspath(args.root) if args.root else None))
    if args.hook == "stop":
        sys.exit(hook_stop(args.agent, args.spec, os.path.abspath(args.root) if args.root else None))
    if args.scope == "changed" and not args.base:
        ap.error("--scope changed 需要 --base")
    root = os.path.abspath(args.root) if args.root else agent_io.find_spec_dir(os.getcwd())
    systems = None
    cmd_stage = "none" if args.no_commands else args.commands
    try:
        SM = load_system_map(root)
        if SM:
            systems = {s: v["path"] for s, v in SM.systems.items()}
            src = SM.src
            fs = map_check(SM, base=args.base, commands=cmd_stage, scope=args.scope,
                           only_touched=args.scope == "changed")
        else:
            spec, src, model = load_spec(root, args.spec)
            ctx = Ctx(root, spec, model)
            fs = full_check(ctx, base=args.base, commands=cmd_stage, scope=args.scope)
    except SpecError as e:
        sys.stderr.write(f"规格错误：{e}\n")
        sys.exit(3)
    ok = verdict(fs, args.strict)
    out = {"aligned": ok, "spec": src, "findings": fs}
    if systems is not None:
        out["systems"] = systems
    text = json.dumps(out, ensure_ascii=False, indent=1) if args.json else render(fs, src, ok, systems=systems)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text)
    print(text)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
