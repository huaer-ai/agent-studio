#!/usr/bin/env python3
"""kernel-map inventory: a fast, read-only survey of a repository.

Purpose: find the system model (kernel) without reading every file, and
surface signals that the kernel has leaked into, or drifted from, the code
around it (the flesh). Every signal is a clue to check, never a verdict.

Usage:
  python3 inventory.py <repo> [--out DIR] [--top N] [--commits N] [--big-lines N]

Prints a markdown summary to stdout. With --out, also writes
inventory.md and inventory.json (full data) into DIR. Never modifies the repo.
Standard library only. Never reads .env-style files.
"""
import argparse
import ast
import fnmatch
import json
import os
import posixpath
import re
import subprocess
import sys
from collections import Counter, defaultdict

# ---------------------------------------------------------------- file types

LANG_BY_EXT = {
    ".py": "python", ".pyi": "python",
    ".ts": "ts", ".tsx": "ts", ".mts": "ts", ".cts": "ts",
    ".js": "js", ".jsx": "js", ".mjs": "js", ".cjs": "js",
    ".vue": "js", ".svelte": "js",
    ".go": "go",
    ".java": "java", ".kt": "kotlin", ".kts": "kotlin", ".scala": "scala",
    ".rs": "rust", ".rb": "ruby", ".php": "php", ".cs": "csharp",
    ".swift": "swift", ".dart": "dart",
}
SCHEMA_EXT = {".sql", ".prisma", ".proto", ".graphql", ".gql", ".avsc", ".xsd", ".thrift"}
CONFIG_EXT = {".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".xml"}
DOC_EXT = {".md", ".mdx", ".rst", ".txt", ".adoc"}

SKIP_DIRS = {
    ".git", "node_modules", "vendor", "third_party", "dist", "build", "out", "target",
    ".next", ".nuxt", ".svelte-kit", "coverage", "__pycache__", ".venv", "venv", "env",
    ".tox", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".idea", ".vscode",
    "__generated__", "generated", ".turbo", ".cache", "bower_components", "Pods",
    "DerivedData", ".gradle", ".terraform", ".kernel-map",
    # coding-agent config: skills, plugins and hooks are tooling, not the system
    ".claude", ".codex", ".opencode", ".agents", ".agent", ".gemini", ".cursor", ".windsurf",
}
SKIP_FILES = {
    "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "Cargo.lock",
    "go.sum", "composer.lock", "Gemfile.lock", "uv.lock", "bun.lockb",
}
SKIP_GLOBS = ["*.min.js", "*.min.css", "*.map", "*.pb.go", "*_pb2.py", "*_pb2_grpc.py",
              "*.generated.*", "*.g.dart", "*.freezed.dart"]
SECRET_GLOBS = [".env", ".env.*", "*.pem", "*.key", "*.p12", "id_rsa*", "*.keystore"]
MAX_BYTES = 512 * 1024

TEST_DIR_PARTS = {"test", "tests", "__tests__", "spec", "specs", "e2e", "acceptance",
                  "integration", "testing", "testdata", "fixtures", "__mocks__", "cypress",
                  "playwright"}
TEST_NAME_RE = re.compile(
    r"(^test_.*\.py$|_test\.(py|go|rs|dart|rb|c|cc|cpp|cxx)$|"
    r"\.(test|spec)\.(?:[cm]?[jt]sx?|py|rb|php|cs|java|kt|kts|scala|go|rs|swift|dart)$|"
    r"Tests?\.(java|kt|kts|scala|php|cs|swift)$|_spec\.rb$|\.feature$)")
ACCEPT_PARTS = {"e2e", "acceptance", "integration", "features", "cypress", "playwright", "contract", "contracts"}

KERNEL_DIR_HINTS = {"domain", "core", "kernel", "model", "models", "entity", "entities", "schema",
                    "schemas", "types", "typings", "contracts", "contract", "proto", "protos",
                    "migrations", "db", "invariants", "rules", "policy", "policies"}
KERNEL_NAME_HINTS = re.compile(r"(^|[._-])(types?|models?|schemas?|entit(y|ies)|domain|contracts?|"
                               r"enums?|states?|status(es)?|invariants?|rules?)([._-]|$)", re.I)
FLESH_DIR_HINTS = {"ui", "components", "component", "pages", "views", "screens", "layouts",
                   "handlers", "controllers", "scripts", "styles", "assets", "stories",
                   "examples", "demo", "widgets", "hooks"}
ROOTISH = {"src", "app", "apps", "lib", "libs", "packages", "internal", "pkg", "cmd", "services",
           "modules", "server", "client", "backend", "frontend", "source"}
GROUPISH = {"packages", "apps", "services", "libs", "modules"}

DOC_KERNEL_NAMES = re.compile(
    r"(?:^|[._\-\s])(?:readme|prd|product|vision|goals?|roadmap|requirements?|rfc|proposal|overview|brief|scope|"
    r"user[_-]?stories|stories|architecture|design|kernel|domain|claude|agents|"
    r"contributing|adr|specs?)(?:[._\-\s]|$)|(?:需求|产品|设计|架构|方案|规划|目标)", re.I)
INTENT_DIR_PARTS = {"adr", "adrs", "prd", "prds", "product", "design", "specs", "spec", "rfc", "rfcs"}
DOC_INTENT_HIGH = re.compile(r"(?:^|[._\-\s])(?:prd|product|vision|goals?|requirements?|roadmap|user[_-]?stories|stories)(?:[._\-\s]|$)|(?:需求|产品|目标|规划)", re.I)
DOC_DESIGN_MID = re.compile(r"(?:^|[._\-\s])(?:architecture|design|rfc|proposal|overview|brief|scope|kernel|domain|specs?)(?:[._\-\s]|$)|(?:设计|架构|方案)", re.I)

# ---------------------------------------------------------------- regexes

RE_STR_LIT = re.compile(r"""(['"`])([A-Za-z][\w\-]{1,40})\1""")
RE_ANY_STR = re.compile(r"""(['"])([^'"\n]{1,60})\1""")

RE_TS_DEF = re.compile(r"^[ \t]*(?:export[ \t]+)?(?:default[ \t]+)?(?:declare[ \t]+)?(?:abstract[ \t]+)?"
                       r"(?:const[ \t]+)?(interface|type|enum|class)[ \t]+([A-Za-z_$][\w$]*)", re.M)
RE_TS_UNION = re.compile(r"\btype\s+([A-Za-z_$][\w$]*)\s*=\s*((?:\|?\s*['\"][^'\"\n]+['\"]\s*)+)")
RE_TS_ENUM = re.compile(r"\benum\s+([A-Za-z_$][\w$]*)\s*\{([^}]*)\}")
RE_TS_CONST_ARR = re.compile(r"\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\[([^\]]*)\]\s*as\s+const")
RE_TS_CONST_OBJ = re.compile(r"\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\{([^{}]*)\}\s*as\s+const")
RE_ZOD = re.compile(r"^[ \t]*(?:export[ \t]+)?const[ \t]+([A-Za-z_$][\w$]*)[ \t]*=[ \t]*z\.(object|enum|union|"
                    r"discriminatedUnion|nativeEnum)\b", re.M)
RE_ZOD_ENUM = re.compile(r"\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*z\.enum\(\s*\[([^\]]*)\]")

RE_PY_CLASS = re.compile(r"^([ \t]*)class[ \t]+([A-Za-z_]\w*)[ \t]*(?:\(([^)]*)\))?[ \t]*:", re.M)
RE_PY_LITERAL = re.compile(r"^([A-Za-z_]\w*)\s*(?::\s*[\w\[\]]+\s*)?=\s*(?:typing\.)?Literal\[([^\]]*)\]", re.M)
RE_PY_ENUM_MEMBER = re.compile(r"^[ \t]+([A-Za-z_]\w*)[ \t]*=[ \t]*(['\"])([^'\"\n]+)\2")
PY_TYPELIKE_BASES = re.compile(r"\b(BaseModel|Enum|StrEnum|IntEnum|Flag|TypedDict|NamedTuple|Protocol|"
                               r"Model|DeclarativeBase|Schema|SQLModel|Struct|Document)\b|^Base$")

RE_GO_TYPE = re.compile(r"^type[ \t]+([A-Za-z_]\w*)[ \t]+(struct|interface|string|int|int8|int16|int32|"
                        r"int64|uint|uint8|uint16|uint32)\b", re.M)
RE_GO_CONST = re.compile(r"^[ \t]*([A-Za-z_]\w*)[ \t]+([A-Z]\w*)[ \t]*=[ \t]*\"([^\"\n]+)\"", re.M)

RE_GENERIC_DEF = re.compile(r"^[ \t]*(?:@\w+(?:\([^)]*\))?[ \t]+)*((?:[a-z]+[ \t]+)*)(class|interface|enum|"
                            r"record|object|struct|protocol|trait|module)[ \t]+([A-Z]\w*)", re.M)
RE_RS_DEF = re.compile(r"^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(struct|enum|trait|type)[ \t]+([A-Z]\w*)", re.M)

RE_SQL_TABLE = re.compile(r"create\s+table\s+(?:if\s+not\s+exists\s+)?[`\"\[]?([\w.]+)", re.I)
RE_SQL_ENUM = re.compile(r"create\s+type\s+[`\"]?([\w.]+)[`\"]?\s+as\s+enum\s*\(([^)]*)\)", re.I)
RE_PRISMA = re.compile(r"^(model|enum|type|view)\s+(\w+)\s*\{([^}]*)\}", re.M)
RE_PROTO = re.compile(r"^\s*(message|enum|service)\s+(\w+)", re.M)
RE_GQL = re.compile(r"^\s*(type|input|enum|interface|union|scalar)\s+(\w+)", re.M)

RE_STATE_NAME = re.compile(r"(status|state|phase|stage|step|lifecycle)$", re.I)

RE_CMP_LIT = [
    re.compile(r"""(?:===?|!==?|\bcase[ \t]+|\bwhen[ \t]+)[ \t]*(['"])([A-Za-z][\w\-]{1,40})\1"""),
    re.compile(r"""(['"])([A-Za-z][\w\-]{1,40})\1[ \t]*(?:===?|!==?)"""),
    re.compile(r"""\bin[ \t]*[\(\[\{][ \t]*(['"])([A-Za-z][\w\-]{1,40})\1"""),
    re.compile(r"""\.includes\([ \t]*(['"])([A-Za-z][\w\-]{1,40})\1"""),
]
# what may sit between a state field and its comparison operator: an accessor tail such as `]`, `)`, `.value`,
# `.lower()`, never another operand, so `row.state && row.code === 'x'` does not bind 'x' to `state`
_TAIL = (r"(?:['\"]?\]|\)|!|\??\.(?:value|name|lower|upper|strip|trim|casefold|toLowerCase|toUpperCase|toString)"
         r"(?:\([^()\n]*\))?)*[ \t]*")


def state_regexes(field):
    """(comparisons, literal assignment) for a state field regex. `comparisons` is a list of regexes whose group 1
    holds the quoted values: a single-value comparison (`===` `!==` `==` `!=`, exactly one string, so
    `requireThat(s === 'ready', 'msg')` does not read `'msg'` as a state), set membership (`in (...)`, `not in [...]`,
    bracket required) and `['a','b'].includes(field)` and the like. Each literal is bound to the field in the SAME
    comparison. `lit` (group 2 = the value) is a literal assignment `field = 'x'` / `field: 'x'`."""
    f = r"(?:" + field + r")"
    q = r"['\"][\w\-]+['\"]"
    single = re.compile(r"\b" + f + r"\b" + _TAIL + r"(?:===?|!==?)[ \t]*(" + q + r")")
    member = re.compile(r"\b" + f + r"\b" + _TAIL + r"(?:\bnot\s+in\b|\bin\b)[ \t]*[\(\[\{][ \t]*"
                        r"((?:" + q + r"[ \t]*,?[ \t]*)+)")
    includes = re.compile(r"[\[\(\{][ \t]*((?:" + q + r"[ \t]*,?[ \t]*)+)[\]\)\}]\)?[ \t]*\.(?:includes|has|indexOf|contains)\([^)\n]*\b"
                          + f + r"\b")
    lit = re.compile(r"\b" + f + r"\b['\"]?[ \t]*(?:=(?!=)|:)[ \t]*(['\"])([\w\-]+)\1")
    return [single, member, includes], lit


def state_matches(rx, raw, masked=None):
    """Matches of `rx` that really sit in code: found on the masked text (comments blanked, prose / SQL strings
    masked, same length), then confirmed on the raw text at the same position, so the values come from the raw
    literals but a field or operator inside a comment or a string never counts."""
    if masked is None:
        masked = raw
    out = []
    for m in rx.finditer(masked):
        r = rx.match(raw, m.start())
        if r and r.end() == m.end():
            out.append(r)
    return out


_STATE_ANY = r"\w*(?:status|state|phase|stage|step)\w*"
STATE_CMPS, _ = state_regexes(_STATE_ANY)
_, STATE_SET = state_regexes(r"\w*(?:status|state|phase|stage)\w*")
CMP_NOISE = {
    "string", "number", "boolean", "object", "function", "undefined", "symbol", "bigint",
    "true", "false", "null", "none", "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS",
    "production", "development", "test", "darwin", "linux", "win32", "utf8", "utf-8",
    "Enter", "Escape", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "click",
    "light", "dark", "default", "error", "success", "warning", "info", "debug", "main",
    "text", "json", "html", "content-type", "Content-Type", "application", "id", "name",
}
DUP_NAME_NOISE = {"Props", "State", "Options", "Config", "Params", "Args", "Context", "Meta",
                  "Base", "Error", "Errors", "Model", "Meta", "Config", "Settings", "Test",
                  "Mock", "Default", "Item", "Data", "Result", "Payload", "Input", "Output"}

RE_PY_IMPORT = re.compile(r"^[ \t]*import[ \t]+([\w.]+(?:[ \t]*,[ \t]*[\w.]+)*)", re.M)
RE_PY_FROM = re.compile(r"^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(?:\(([^)]*)\)|([^\n#(]+))", re.M)
RE_JS_IMPORTS = [
    re.compile(r"""(?:^|[;\s])(?:import|export)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]"""),
    re.compile(r"""(?:^|[;\s])import\s*['"]([^'"]+)['"]"""),
    re.compile(r"""\brequire\(\s*['"]([^'"]+)['"]\s*\)"""),
    re.compile(r"""\bimport\(\s*['"]([^'"]+)['"]\s*\)"""),
]
RE_PKG_SPEC = re.compile(r"^(?:\.{1,2}/|/)?[@\w][\w.\-@/~+:]*$|^\.{1,2}$")   # what a module specifier can look like
RE_GO_IMPORT_ONE = re.compile(r"^import[ \t]+(?:[\w.]+[ \t]+)?\"([^\"]+)\"", re.M)
RE_GO_IMPORT_BLOCK = re.compile(r"^import[ \t]*\(([^)]*)\)", re.M | re.S)
RE_JVM_PKG = re.compile(r"^[ \t]*package[ \t]+([\w.]+)", re.M)
RE_JVM_IMPORT = re.compile(r"^[ \t]*import[ \t]+(?:static[ \t]+)?([\w.]+(?:\.\*)?)", re.M)

RE_ROUTE = re.compile(r"(@(app|router|bp|blueprint)\.(get|post|put|patch|delete|route)\b|"
                      r"\b(app|router|server|fastify)\.(get|post|put|patch|delete|use|route)\(|"
                      r"@(Get|Post|Put|Patch|Delete|Controller|RestController|RequestMapping)\b|"
                      r"\bhttp\.HandleFunc\(|\bpath\(|\burlpatterns\b|createBrowserRouter|"
                      r"\bnew Hono\(|\bcreateRouter\(|export\s+(async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b)")
ENTRY_NAMES = re.compile(r"^(main|index|app|server|cli|manage|wsgi|asgi|program|bootstrap)\.[\w]+$", re.I)
RE_MOCK = re.compile(r"(\bmock\w*|\bMock\w*|(?<!\.)\bpatch\(|@patch\b|\bstub\w*|spyOn|MagicMock|vi\.fn|"
                     r"jest\.fn|sinon\.|mockk|Mockito|gomock|testify/mock)")


# ---------------------------------------------------------------- helpers

def norm(p):
    return p.replace(os.sep, "/")


def is_skipped(rel):
    parts = rel.split("/")
    if any(part in SKIP_DIRS for part in parts[:-1]):
        return "skip"
    name = parts[-1]
    if any(fnmatch.fnmatch(name, g) for g in SECRET_GLOBS):
        return "secret"
    if name in SKIP_FILES or any(fnmatch.fnmatch(name, g) for g in SKIP_GLOBS):
        return "skip"
    return None


def list_files(root):
    try:
        out = subprocess.run(["git", "-C", root, "-c", "core.quotepath=false", "ls-files", "-co", "--exclude-standard"],
                             capture_output=True, text=True, encoding="utf-8", errors="replace", check=True).stdout
        files = [norm(f) for f in out.splitlines() if f]
        if files:
            return files, True
    except (subprocess.CalledProcessError, FileNotFoundError):
        pass
    files = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for fn in filenames:
            files.append(norm(os.path.relpath(os.path.join(dirpath, fn), root)))
    return files, False


def git_churn(root, n):
    counts = Counter()
    total = 0
    try:
        out = subprocess.run(["git", "-C", root, "-c", "core.quotepath=false", "log", "--relative", "-n", str(n),
                              "--no-merges", "--name-only", "--pretty=format:@@commit"],
                             capture_output=True, text=True, encoding="utf-8", errors="replace", check=True).stdout
    except (subprocess.CalledProcessError, FileNotFoundError):
        return counts, 0
    for line in out.splitlines():
        if line == "@@commit":
            total += 1
        elif line.strip():
            counts[norm(line.strip())] += 1
    return counts, total


RESOLVER_CONFIGS = ("tsconfig.json", "jsconfig.json", "go.mod")  # files the import resolver reads


def classify(rel):
    parts = rel.split("/")
    name = parts[-1]
    if name in RESOLVER_CONFIGS:
        return "config"
    lower_parts = {p.lower() for p in parts[:-1]}
    ext = os.path.splitext(name)[1].lower()
    lname = name.lower()
    if (lower_parts & TEST_DIR_PARTS) or TEST_NAME_RE.search(name):
        if ext in LANG_BY_EXT or ext == ".feature":
            return "test"
    if ext in SCHEMA_EXT or name == "schema.prisma" or lname.endswith(".schema.json") or \
            (ext in {".yaml", ".yml", ".json"} and re.match(r"(openapi|swagger|asyncapi)", lname)):
        return "schema"
    if "migrations" in lower_parts and ext in LANG_BY_EXT | {".sql"}:
        return "schema"
    if ext in LANG_BY_EXT:
        return "code"
    if ext in DOC_EXT:
        return "doc"
    if ext in CONFIG_EXT:
        return "config"
    return "other"


def strings_in(text):
    return [m.group(2) for m in RE_ANY_STR.finditer(text)]


def mask_code(text, lang="", strings=True):
    """`text` with comments blanked (and, when `strings`, string contents replaced by `_`), same length and same
    line breaks, so a regex run on it never matches inside a comment or a string literal. `strings="sql"` masks
    only the strings that are not a bare word or key: with whitespace, `=`, brackets, a comma, a semicolon or a quote
    in them (SQL, prose, compact JSON like '{"status":"x"}'), so a key like `"status"` stays readable. Regex-level
    only: it knows `//` `/* */` `#` and the usual quotes, not regex literals or template substitutions. A Go
    backtick string is raw: a backslash in it escapes nothing."""
    py = lang == "python"
    out, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if (py and c == "#") or (not py and text.startswith("//", i)):
            j = text.find("\n", i)
            j = n if j < 0 else j
            out.append(" " * (j - i))
            i = j
            continue
        if not py and text.startswith("/*", i):
            j = text.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append(re.sub(r"[^\n]", " ", text[i:j]))
            i = j
            continue
        if c in "'\"`":
            if c == "'" and lang == "rust" and not re.match(r"'(?:\\.|[^\\'])'", text[i:i + 4]):
                out.append(c)
                i += 1
                continue
            q = c * 3 if py and text.startswith(c * 3, i) else c
            j = i + len(q)
            while j < n:
                if text[j] == "\\" and not (lang == "go" and q == "`"):
                    j += 2
                    continue
                if text.startswith(q, j) or (len(q) == 1 and q != "`" and text[j] == "\n"):
                    break
                j += 1
            j = min(j, n)
            body = text[i + len(q):j]
            if strings is True or (strings == "sql" and re.search(r"""[\s={}\[\]()<>,;"'`\\]""", body)):
                body = re.sub(r"[^\n]", "_", body)
            closed = text.startswith(q, j)
            out.append(q + body + (q if closed else ""))
            i = j + (len(q) if closed else 0)
            continue
        out.append(c)
        i += 1
    return "".join(out)


def ignored(rel, patterns):
    """True when `rel` falls under a `check.ignore` entry: the same path, or a directory it sits in (matched by
    path segment, so `gen` does not hit `generator.ts`), or a glob."""
    import kernel_model as km
    rel = km.norm_path(rel)
    for p in patterns or []:
        p = km.norm_path(p)
        if not p:
            continue
        if any(ch in p for ch in "*?["):
            if fnmatch.fnmatch(rel, p) or (p.endswith("/**") and km.path_matches(rel, p[:-3])):
                return True
        elif km.path_matches(rel, p):
            return True
    return False


def clean_ignore(v):
    """`check.ignore`: one path or a list of paths -> a list of non-empty strings."""
    if isinstance(v, str):
        v = [v]
    return [x.strip() for x in v if isinstance(x, str) and x.strip()] if isinstance(v, (list, tuple)) else []


def load_ignore(root):
    """`check.ignore` from the kernel file in `root`, read defensively from the raw data; [] when absent."""
    try:
        import kernel_model as km
        data, _, _ = km.read_spec(root, None)
        return clean_ignore((data.get("check") or {}).get("ignore"))
    except Exception:
        return []


def module_of(rel):
    parts = rel.split("/")
    if len(parts) == 1:
        return "(root)"
    prefix, i = [], 0
    while i < len(parts) - 1 and parts[i] in ROOTISH and len(prefix) < 4:
        prefix.append(parts[i])
        i += 1
        if prefix[-1] in GROUPISH and i < len(parts) - 1:
            prefix.append(parts[i])
            i += 1
    if prefix:
        if i < len(parts) - 1:
            prefix.append(parts[i])
        return "/".join(prefix)
    return parts[0] + ("/" + parts[1] if len(parts) > 2 else "")


def strip_jsonc(text):
    out, i, n, in_str = [], 0, len(text), False
    while i < n:
        c = text[i]
        if in_str:
            out.append(c)
            if c == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if c == '"':
                in_str = False
            i += 1
            continue
        if c == '"':
            in_str = True
            out.append(c)
            i += 1
        elif text.startswith("//", i):
            j = text.find("\n", i)
            i = n if j < 0 else j
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2)
            i = n if j < 0 else j + 2
        else:
            out.append(c)
            i += 1
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


# ---------------------------------------------------------------- definitions

def mk(kind, name, line, typelike, values=None, state=None):
    if state is None:
        state = bool(values) and bool(RE_STATE_NAME.search(name)) or \
            (kind in {"enum", "union", "literal"} and bool(RE_STATE_NAME.search(name)))
    return {"kind": kind, "name": name, "line": line, "typelike": typelike,
            "values": values or [], "state": bool(state)}


def lineno(text, pos):
    return text.count("\n", 0, pos) + 1


def defs_ts(text):
    out = []
    for m in RE_TS_DEF.finditer(text):
        kind, name = m.group(1), m.group(2)
        out.append(mk(kind, name, lineno(text, m.start()), kind in {"interface", "type", "enum"}))
    for m in RE_TS_UNION.finditer(text):
        vals = strings_in(m.group(2))
        for d in out:
            if d["name"] == m.group(1) and d["kind"] == "type":
                d["kind"], d["values"] = "union", vals
                d["state"] = True if RE_STATE_NAME.search(d["name"]) or len(vals) >= 2 else d["state"]
    for m in RE_TS_ENUM.finditer(text):
        vals = strings_in(m.group(2))
        for d in out:
            if d["name"] == m.group(1) and d["kind"] == "enum":
                d["values"], d["state"] = vals, True
    for rex in (RE_TS_CONST_ARR, RE_TS_CONST_OBJ, RE_ZOD_ENUM):
        for m in rex.finditer(text):
            vals = strings_in(m.group(2))
            if len(vals) >= 2:
                out.append(mk("const-enum", m.group(1), lineno(text, m.start()), True, vals,
                              state=bool(RE_STATE_NAME.search(m.group(1))) or rex is RE_ZOD_ENUM))
    for m in RE_ZOD.finditer(text):
        if not any(d["name"] == m.group(1) for d in out):
            out.append(mk("zod-" + m.group(2), m.group(1), lineno(text, m.start()), True))
    return out


def defs_py(text):
    out = []
    lines = text.splitlines()
    for m in RE_PY_CLASS.finditer(text):
        indent, name, bases = m.group(1), m.group(2), (m.group(3) or "")
        ln = lineno(text, m.start())
        above = "\n".join(lines[max(0, ln - 4):ln - 1])
        dataclass = bool(re.search(r"@(dataclasses\.)?dataclass|@attr\.s|@define|@frozen", above))
        typelike = dataclass or any(PY_TYPELIKE_BASES.search(b.strip()) for b in bases.split(","))
        vals = []
        is_enum = bool(re.search(r"\b(Enum|StrEnum|IntEnum|Flag)\b", bases))
        if is_enum:
            for body_line in lines[ln:]:
                if body_line.strip() and (len(body_line) - len(body_line.lstrip())) <= len(indent):
                    break
                mm = RE_PY_ENUM_MEMBER.match(body_line)
                if mm:
                    vals.append(mm.group(3))
        out.append(mk("enum" if is_enum else ("dataclass" if dataclass else "class"), name, ln,
                      typelike, vals, state=is_enum or bool(RE_STATE_NAME.search(name))))
    for m in RE_PY_LITERAL.finditer(text):
        vals = strings_in(m.group(2))
        out.append(mk("literal", m.group(1), lineno(text, m.start()), True, vals, state=len(vals) >= 2))
    return out


def defs_go(text):
    out = []
    for m in RE_GO_TYPE.finditer(text):
        kind = "struct" if m.group(2) == "struct" else ("interface" if m.group(2) == "interface" else "named")
        out.append(mk(kind, m.group(1), lineno(text, m.start()), kind != "interface"))
    by_type = defaultdict(list)
    for m in RE_GO_CONST.finditer(text):
        by_type[m.group(2)].append(m.group(3))
    for d in out:
        if d["kind"] == "named" and by_type.get(d["name"]):
            d["kind"], d["values"], d["state"] = "enum", by_type[d["name"]], True
    return out


def defs_generic(text, lang):
    out = []
    lines = text.splitlines()
    for m in RE_GENERIC_DEF.finditer(text):
        mods, kind, name = m.group(1) or "", m.group(2), m.group(3)
        if kind == "module" and lang != "ruby":
            continue
        ln = lineno(text, m.start())
        above = "\n".join(lines[max(0, ln - 4):ln])
        entity = bool(re.search(r"@(Entity|Table|Document|Embeddable|Data|Value|Serializable)\b", above))
        rest = lines[ln - 1] if ln - 1 < len(lines) else ""
        ar = lang == "ruby" and bool(re.search(r"<\s*(ApplicationRecord|ActiveRecord::Base)", rest))
        is_enum = kind == "enum" or "enum" in mods.split()
        typelike = is_enum or kind in {"record", "struct"} or entity or ar or \
            any(x in mods.split() for x in ("data", "sealed", "value"))
        out.append(mk("enum" if is_enum else kind, name, ln, typelike,
                      state=is_enum or bool(RE_STATE_NAME.search(name))))
    return out


def defs_rust(text):
    return [mk(m.group(1), m.group(2), lineno(text, m.start()), m.group(1) in {"struct", "enum"},
               state=m.group(1) == "enum") for m in RE_RS_DEF.finditer(text)]


def defs_schema(text, rel):
    out = []
    ext = os.path.splitext(rel)[1].lower()
    if ext == ".sql" or rel.lower().endswith(".py") and "migrations" in rel.lower():
        for m in RE_SQL_TABLE.finditer(text):
            out.append(mk("table", m.group(1), lineno(text, m.start()), True))
        for m in RE_SQL_ENUM.finditer(text):
            out.append(mk("enum", m.group(1), lineno(text, m.start()), True, strings_in(m.group(2)), True))
        if rel.lower().endswith(".py"):
            out += defs_py(text)
    elif ext == ".prisma":
        for m in RE_PRISMA.finditer(text):
            vals = []
            if m.group(1) == "enum":
                vals = [ln.strip().split()[0] for ln in m.group(3).splitlines()
                        if ln.strip() and not ln.strip().startswith(("//", "@@"))]
            out.append(mk(m.group(1), m.group(2), lineno(text, m.start()), True, vals, m.group(1) == "enum"))
    elif ext == ".proto":
        out += [mk(m.group(1), m.group(2), lineno(text, m.start()), m.group(1) != "service",
                   state=m.group(1) == "enum") for m in RE_PROTO.finditer(text)]
    elif ext in {".graphql", ".gql"}:
        out += [mk(m.group(1), m.group(2), lineno(text, m.start()), True,
                   state=m.group(1) == "enum") for m in RE_GQL.finditer(text)]
    return out


def extract_defs(text, lang, rel, category):
    if category == "schema":
        return defs_schema(text, rel)
    if lang in ("ts", "js"):
        return defs_ts(text)
    if lang == "python":
        return defs_py(text)
    if lang == "go":
        return defs_go(text)
    if lang == "rust":
        return defs_rust(text)
    return defs_generic(text, lang)


# ---------------------------------------------------------------- imports

class Resolver:
    JS_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte", ".d.ts"]

    def __init__(self, root, files):
        self.root = root
        self.files = set(files)
        self.py_index = {}
        self.py_suffix = defaultdict(list)
        self.jvm_index = {}
        self.jvm_pkg = defaultdict(list)
        self.go_module = None
        self.go_mods = []  # (module path, directory of its go.mod), longest module first
        self.go_dirs = defaultdict(list)
        self.aliases = []  # (prefix, [target_prefixes]): every config's, flat
        self.base_urls = []
        self.scoped = {}   # directory of a tsconfig/jsconfig -> {"aliases": [...], "base_urls": [...]}: its own, for its subtree

    def index(self, rel, lang, text):
        if lang == "python":
            mod = rel[:-3] if rel.endswith(".py") else rel[:-4]
            if mod.endswith("/__init__"):
                mod = mod[: -len("/__init__")]
            dotted = mod.replace("/", ".")
            self.py_index[dotted] = rel
            for root in ("src.", "lib.", "app."):
                if dotted.startswith(root):
                    self.py_index.setdefault(dotted[len(root):], rel)
            self.py_suffix[dotted.split(".")[-1]].append(dotted)
        elif lang in ("java", "kotlin", "scala"):
            m = RE_JVM_PKG.search(text)
            if m:
                stem = os.path.splitext(rel.split("/")[-1])[0]
                self.jvm_index[m.group(1) + "." + stem] = rel
                self.jvm_pkg[m.group(1)].append(rel)
        elif lang == "go" and not rel.endswith("_test.go"):
            self.go_dirs[posixpath.dirname(rel)].append(rel)

    def go_local_dir(self, spec):
        """Repo directory for a Go import path inside one of the repo's modules, else None."""
        for mod, d in self.go_mods:
            if spec == mod or spec.startswith(mod + "/"):
                rest = spec[len(mod):].lstrip("/")
                path = posixpath.join(d, rest) if d else rest
                return posixpath.normpath(path) if path else ""
        return None

    def load_configs(self):
        mods = sorted(f for f in self.files if posixpath.basename(f) == "go.mod")
        if os.path.isfile(os.path.join(self.root, "go.mod")) and "go.mod" not in mods:
            mods.insert(0, "go.mod")
        for gm in mods:
            try:
                with open(os.path.join(self.root, gm), encoding="utf-8", errors="replace") as f:
                    m = re.search(r"^module\s+(\S+)", f.read(), re.M)
            except OSError:
                continue
            if m:
                self.go_mods.append((m.group(1), posixpath.dirname(gm)))
        self.go_mods.sort(key=lambda x: -len(x[0]))
        self.go_module = self.go_mods[0][0] if self.go_mods else None
        for cfg in sorted(f for f in self.files if posixpath.basename(f) in RESOLVER_CONFIGS[:2]
                          and "node_modules" not in f):
            try:
                with open(os.path.join(self.root, cfg), encoding="utf-8", errors="replace") as f:
                    data = json.loads(strip_jsonc(f.read()))
            except (OSError, ValueError):
                continue
            opts = data.get("compilerOptions") or {}
            base = posixpath.normpath(posixpath.join(posixpath.dirname(cfg), opts.get("baseUrl", ".")))
            mine = self.scoped.setdefault(posixpath.dirname(cfg), {"aliases": [], "base_urls": []})
            if opts.get("baseUrl"):
                self.base_urls.append(base)
                mine["base_urls"].append(base)
            for pat, targets in (opts.get("paths") or {}).items():
                pre = pat.rstrip("*")
                tgts = [posixpath.normpath(posixpath.join(base, t.rstrip("*"))) + ("/" if t.endswith("/*") else "")
                        for t in targets if isinstance(t, str)]
                if pre and tgts:
                    self.aliases.append((pre, tgts))
                    mine["aliases"].append((pre, tgts))
        if not self.aliases:
            for pre in ("@/", "~/"):
                for d in ("src", "app"):
                    if any(f.startswith(d + "/") for f in self.files):
                        self.aliases.append((pre, [d + "/"]))
                        self.scoped.setdefault("", {"aliases": [], "base_urls": []})["aliases"].append((pre, [d + "/"]))
                        break

    def config_for(self, rel):
        """The aliases and baseUrls that apply to a file: the nearest enclosing tsconfig/jsconfig that sets any, and\n        only that one (a sibling package's `@/*` is not this package's). No such config: nothing applies."""
        d = posixpath.dirname(rel)
        while True:
            cfg = self.scoped.get(d)
            if cfg and (cfg["aliases"] or cfg["base_urls"]):
                return cfg["aliases"], cfg["base_urls"]
            if not d:
                return [], []
            d = posixpath.dirname(d)

    def _js_try(self, base):
        base = posixpath.normpath(base)
        if base in self.files:
            return base
        for ext in self.JS_EXTS:
            if base + ext in self.files:
                return base + ext
        for ext in self.JS_EXTS:
            if base + "/index" + ext in self.files:
                return base + "/index" + ext
        stem, ext = posixpath.splitext(base)
        if ext in (".js", ".jsx", ".mjs", ".cjs"):  # TS ESM style: import './x.js' -> x.ts
            for e in (".ts", ".tsx", ".mts", ".cts"):
                if stem + e in self.files:
                    return stem + e
        return None

    def resolve(self, rel, lang, text):
        targets = set()
        d = posixpath.dirname(rel)
        orig, text = text, mask_code(text, lang)     # a commented-out or quoted import is no edge; specs are read from `orig`
        if lang in ("ts", "js"):
            for rex in RE_JS_IMPORTS:
                for m in rex.finditer(text):
                    spec = orig[m.start(1):m.end(1)]
                    hit = None
                    if spec.startswith("."):
                        hit = self._js_try(posixpath.join(d, spec))
                    else:
                        aliases, base_urls = self.config_for(rel)
                        for pre, tgts in aliases:
                            if spec.startswith(pre):
                                for t in tgts:
                                    hit = self._js_try(t + spec[len(pre):]) if t.endswith("/") else self._js_try(t)
                                    if hit:
                                        break
                            if hit:
                                break
                        if not hit:
                            for b in base_urls:
                                hit = self._js_try(posixpath.join(b, spec))
                                if hit:
                                    break
                    if hit and hit != rel:
                        targets.add(hit)
        elif lang == "python":
            pkg = rel[:-3].replace("/", ".")
            if not rel.endswith("__init__.py"):
                pkg = pkg.rsplit(".", 1)[0] if "." in pkg else ""
            else:
                pkg = pkg[: -len(".__init__")]
            cands = []
            for m in RE_PY_IMPORT.finditer(text):
                for name in m.group(1).split(","):
                    cands.append(name.strip())
            for m in RE_PY_FROM.finditer(text):
                raw = (m.group(2) if m.group(2) is not None else m.group(3) or "")
                raw = re.sub(r"#[^\n]*", "", raw).replace("\\", " ").replace("\n", " ")
                base, names = m.group(1), [n.strip() for n in raw.split(",")]
                if base.startswith("."):
                    level = len(base) - len(base.lstrip("."))
                    parts = pkg.split(".") if pkg else []
                    parts = parts[: len(parts) - (level - 1)] if level > 1 else parts
                    base = ".".join([p for p in parts if p] + ([base.lstrip(".")] if base.lstrip(".") else []))
                for n in names:
                    if n and n != "*":
                        cands.append(base + "." + n.split(" as ")[0].strip())
                cands.append(base)
            for c in cands:
                hit = None
                probe = c
                while probe and not hit:
                    hit = self.py_index.get(probe)
                    if not hit:
                        for root in ("src.", "lib.", "app."):
                            hit = self.py_index.get(root + probe)
                            if hit:
                                break
                    probe = probe.rsplit(".", 1)[0] if "." in probe else ""
                if hit and hit != rel:
                    targets.add(hit)
        elif lang == "go" and self.go_mods:
            specs = [orig[m.start(1):m.end(1)] for m in RE_GO_IMPORT_ONE.finditer(text)]
            for m in RE_GO_IMPORT_BLOCK.finditer(text):
                specs += re.findall(r"\"([^\"]+)\"", orig[m.start(1):m.end(1)])
            for s in specs:
                dd = self.go_local_dir(s)
                if dd is not None:
                    for f in self.go_dirs.get(dd, []):
                        if f != rel:
                            targets.add(f)
        elif lang in ("java", "kotlin", "scala"):
            for m in RE_JVM_IMPORT.finditer(text):
                s = m.group(1)
                if s.endswith(".*"):
                    for f in self.jvm_pkg.get(s[:-2], []):
                        if f != rel:
                            targets.add(f)
                else:
                    probe = s
                    while probe and probe not in self.jvm_index and "." in probe:
                        probe = probe.rsplit(".", 1)[0]
                    hit = self.jvm_index.get(probe)
                    if hit and hit != rel:
                        targets.add(hit)
            pm = RE_JVM_PKG.search(text)
            if pm:  # same-package references need no import
                for f in self.jvm_pkg.get(pm.group(1), []):
                    stem = os.path.splitext(f.split("/")[-1])[0]
                    if f != rel and re.search(r"\b" + re.escape(stem) + r"\b", text):
                        targets.add(f)
        return targets


RESOLVED_LANGS = {"ts", "js", "python", "go", "java", "kotlin", "scala"}

DIM_CLUES = {
    "K6 权限与归属": re.compile(r"\b(authori[sz]e\w*|permission\w*|hasRole|has_role|isAdmin|is_admin|@PreAuthorize|"
                            r"@Secured|policy|policies|tenant\w*|owner_id|ownerId|rbac|acl)\b", re.I),
    "K7 一致性与并发": re.compile(r"(\btransaction\w*|@Transactional|\batomic\b|select_for_update|FOR UPDATE|"
                             r"\bmutex\b|\bLock\(|\block\(|idempoten\w*|\bupsert\b|ON CONFLICT|optimistic|"
                             r"\bversion\s*[+=]|compare_and_swap|\bCAS\b)", re.I),
    "K8 失败语义": re.compile(r"(\bretry\w*|\bbackoff\b|circuit.?breaker|\bcompensat\w*|\brollback\b|"
                         r"\bdead.?letter\b|\btimeout\b|catch\s*\(|\bexcept\b|recover\(\))", re.I),
}
RE_ENV = re.compile(r"process\.env\.([A-Z][A-Z0-9_]+)|process\.env\[['\"]([A-Z][A-Z0-9_]+)|"
                    r"import\.meta\.env\.([A-Z][A-Z0-9_]+)|os\.environ(?:\.get)?\(?\[?\s*['\"]([A-Z][A-Z0-9_]+)|"
                    r"os\.getenv\(\s*['\"]([A-Z][A-Z0-9_]+)|os\.Getenv\(\s*\"([A-Z][A-Z0-9_]+)|"
                    r"System\.getenv\(\s*\"([A-Z][A-Z0-9_]+)|ENV\[['\"]([A-Z][A-Z0-9_]+)")
NODE_BUILTINS = {"fs", "path", "os", "http", "https", "url", "util", "crypto", "stream", "events", "child_process",
                 "zlib", "net", "tls", "dns", "assert", "buffer", "querystring", "readline", "worker_threads",
                 "process", "timers", "perf_hooks", "cluster", "module", "vm", "string_decoder"}
JVM_STD = ("java.", "javax.", "jakarta.annotation.", "kotlin.", "kotlinx.", "jdk.", "scala.")


def external_imports(rel, lang, text, resolver):
    """Package names this file imports from outside the repo (the gradients it plugs into)."""
    out = set()
    if lang in ("ts", "js"):
        masked = mask_code(text, lang)        # an `import x from 'y'` inside a string or comment is not an import
        aliases, base_urls = resolver.config_for(rel)
        for rex in RE_JS_IMPORTS:
            for m in rex.finditer(masked):
                spec = text[m.start(1):m.end(1)]
                if not RE_PKG_SPEC.match(spec):
                    continue
                if spec.startswith((".", "/")) or any(spec.startswith(pre) for pre, _ in aliases):
                    continue
                if spec.startswith("node:"):
                    continue
                name = "/".join(spec.split("/")[:2]) if spec.startswith("@") else spec.split("/")[0]
                if name in NODE_BUILTINS or any(resolver._js_try(posixpath.join(b, spec)) for b in base_urls):
                    continue
                out.add(name)
    elif lang == "python":
        local = {k.split(".")[0] for k in resolver.py_index}
        std = getattr(sys, "stdlib_module_names", set())
        text = mask_code(text, lang)          # an `import` inside a docstring is not an import
        names = [n.strip().split(".")[0] for m in RE_PY_IMPORT.finditer(text) for n in m.group(1).split(",")]
        names += [m.group(1).split(".")[0] for m in RE_PY_FROM.finditer(text) if not m.group(1).startswith(".")]
        out.update(n.split(" ")[0] for n in names if n and n not in local and n not in std and n != "__future__")
    elif lang == "go":
        masked = mask_code(text, lang)
        specs = [text[m.start(1):m.end(1)] for m in RE_GO_IMPORT_ONE.finditer(masked)]
        for m in RE_GO_IMPORT_BLOCK.finditer(masked):
            specs += re.findall(r"\"([^\"]+)\"", text[m.start(1):m.end(1)])
        for sp in specs:
            first = sp.split("/")[0]
            if "." in first and resolver.go_local_dir(sp) is None:
                out.add("/".join(sp.split("/")[:3]))
    elif lang in ("java", "kotlin", "scala"):
        for m in RE_JVM_IMPORT.finditer(text):
            sp = m.group(1)
            if sp.startswith(JVM_STD):
                continue
            probe = sp.rstrip(".*")
            if any(probe.startswith(pkg) for pkg in resolver.jvm_pkg):
                continue
            out.add(".".join(sp.split(".")[:2]))
    return out


# ---------------------------------------------------------------- graph

def tarjan(nodes, edges):
    index, low, on, stack, out = {}, {}, set(), [], []
    counter = [0]
    for start in nodes:
        if start in index:
            continue
        work = [(start, iter(sorted(edges.get(start, ()))))]
        index[start] = low[start] = counter[0]
        counter[0] += 1
        stack.append(start)
        on.add(start)
        while work:
            v, it = work[-1]
            advanced = False
            for w in it:
                if w not in index:
                    index[w] = low[w] = counter[0]
                    counter[0] += 1
                    stack.append(w)
                    on.add(w)
                    work.append((w, iter(sorted(edges.get(w, ())))))
                    advanced = True
                    break
                if w in on:
                    low[v] = min(low[v], index[w])
            if advanced:
                continue
            work.pop()
            if work:
                low[work[-1][0]] = min(low[work[-1][0]], low[v])
            if low[v] == index[v]:
                comp = []
                while True:
                    w = stack.pop()
                    on.discard(w)
                    comp.append(w)
                    if w == v:
                        break
                if len(comp) > 1:
                    out.append(sorted(comp))
    return out


# ---------------------------------------------------------------- main

def survey(root, top, commits, big_lines, ignore=None):
    root = os.path.abspath(root)
    all_files, used_git = list_files(root)
    ignore = load_ignore(root) if ignore is None else ignore      # kernel `check.ignore`: not surveyed at all
    skipped = Counter()
    files = {}
    for rel in all_files:
        why = is_skipped(rel) or ("ignored" if ignored(rel, ignore) else None)
        if why:
            skipped[why] += 1
            continue
        path = os.path.join(root, rel)
        if not os.path.isfile(path):
            continue
        cat = classify(rel)
        if cat == "other":
            skipped["other"] += 1
            continue
        size = os.path.getsize(path)
        if size > MAX_BYTES:
            skipped["too-large"] += 1
            continue
        files[rel] = {"path": rel, "category": cat,
                      "lang": LANG_BY_EXT.get(os.path.splitext(rel)[1].lower(), ""), "bytes": size}

    texts = {}
    for rel, f in files.items():
        if f["category"] in ("code", "test", "schema"):
            try:
                with open(os.path.join(root, rel), encoding="utf-8", errors="replace") as fh:
                    texts[rel] = fh.read()
            except OSError:
                texts[rel] = ""
        elif f["category"] in ("doc", "config"):
            try:
                with open(os.path.join(root, rel), "rb") as fh:
                    f["lines"] = sum(1 for ln in fh if ln.strip())
            except OSError:
                f["lines"] = 0

    resolver = Resolver(root, list(files))
    for rel, text in texts.items():
        resolver.index(rel, files[rel]["lang"], text)
    resolver.load_configs()

    edges = defaultdict(set)
    literal_files = defaultdict(set)   # literal -> non-test code files containing it
    cmp_files = defaultdict(set)       # compared literal -> files
    state_uses = defaultdict(set)      # literal compared/assigned to a status-like name -> {(file, line)}
    env_files = defaultdict(set)       # environment variable name -> files
    ext_files = defaultdict(set)       # external package -> files
    defs_all = []
    for rel, text in texts.items():
        f = files[rel]
        f["lines"] = sum(1 for ln in text.splitlines() if ln.strip())
        defs = extract_defs(text, f["lang"], rel, f["category"])
        f["defs"] = defs
        f["typelike"] = sum(1 for d in defs if d["typelike"])
        f["state_defs"] = [d["name"] for d in defs if d["state"]]
        for d in defs:
            defs_all.append(dict(d, file=rel))
        if f["category"] == "test":
            f["mocks"] = len(RE_MOCK.findall(text))
            f["acceptance"] = bool({p.lower() for p in rel.split("/")} & ACCEPT_PARTS) or rel.endswith(".feature")
        if f["category"] in ("code", "test") and f["lang"] in RESOLVED_LANGS:
            edges[rel] = resolver.resolve(rel, f["lang"], text)
        if f["category"] == "code":
            for m in RE_STR_LIT.finditer(text):
                literal_files[m.group(2)].add(rel)
            for rex in RE_CMP_LIT:
                for m in rex.finditer(text):
                    lit = m.group(2)
                    if lit not in CMP_NOISE and not lit.isdigit():
                        cmp_files[lit].add(rel)
            f["route_like"] = bool(RE_ROUTE.search(text))
            f["params"] = find_params(text)
            f["dims"] = {k: len(rx.findall(text)) for k, rx in DIM_CLUES.items()}
            for m in RE_ENV.finditer(text):
                env_files[next(g for g in m.groups() if g)].add(rel)
            for pkg in external_imports(rel, f["lang"], text, resolver):
                ext_files[pkg].add(rel)
            mtext = mask_code(text, f["lang"], strings="sql")
            for rx in STATE_CMPS:
                for m in state_matches(rx, text, mtext):
                    for lit in strings_in(m.group(1)):
                        state_uses[lit].add((rel, lineno(text, m.start())))
            for m in state_matches(STATE_SET, text, mtext):
                state_uses[m.group(2)].add((rel, lineno(text, m.start())))

    fan_in = Counter()
    for src, tgts in edges.items():
        if files.get(src, {}).get("category") == "test":
            continue
        for t in tgts:
            fan_in[t] += 1
    test_fan_in = Counter()
    for src, tgts in edges.items():
        if files.get(src, {}).get("category") == "test":
            for t in tgts:
                test_fan_in[t] += 1

    churn, n_commits = git_churn(root, commits) if used_git else (Counter(), 0)

    code_like = [r for r, f in files.items() if f["category"] in ("code", "schema")]
    max_fan = max([fan_in[r] for r in code_like] or [0]) or 1
    max_churn = max([churn[r] for r in code_like] or [0]) or 1
    fan_sorted = sorted((fan_in[r] for r in code_like), reverse=True)
    fan_p90 = fan_sorted[len(fan_sorted) // 10] if fan_sorted else 0

    for rel in code_like:
        f = files[rel]
        parts = [p.lower() for p in rel.split("/")]
        name = parts[-1]
        dirs = set(parts[:-1])
        s = 0.0
        reasons = []
        if f["category"] == "schema":
            s += 4
            reasons.append("schema")
        if f.get("typelike"):
            s += min(f["typelike"], 8) * 0.5
            reasons.append(f"{f['typelike']} type defs")
        if f.get("state_defs"):
            s += min(len(f["state_defs"]), 3)
            reasons.append("states: " + ", ".join(f["state_defs"][:3]))
        fi = fan_in[rel]
        if fi:
            s += 3 * fi / max_fan
        if dirs & KERNEL_DIR_HINTS or KERNEL_NAME_HINTS.search(name):
            s += 1.5
            reasons.append("kernel-ish path")
        if dirs & FLESH_DIR_HINTS:
            s -= 1
        f["fan_in"] = fi
        f["test_fan_in"] = test_fan_in[rel]
        f["fan_out"] = len(edges.get(rel, ()))
        f["churn"] = churn[rel]
        f["module"] = module_of(rel)
        defines_model = bool(f.get("typelike") or f.get("state_defs") or f["category"] == "schema")
        shared = fi >= max(3, fan_p90) and not defines_model
        entry = (ENTRY_NAMES.match(name) and len(parts) <= 3) or f.get("route_like") or "cmd" in dirs
        if f["category"] == "schema":
            role = "schema"
        elif shared:
            role = "shared"
        elif entry:
            role = "entry"
        elif s >= 2.5 and (defines_model or dirs & KERNEL_DIR_HINTS):
            role = "kernel?"
        else:
            role = "flesh"
        f["score"] = round(s, 2)
        f["role_guess"] = role
        f["reasons"] = reasons

    # ---- findings
    candidates = sorted((files[r] for r in code_like if files[r]["role_guess"] in ("kernel?", "schema")),
                        key=lambda f: (-f["score"], -f["fan_in"], f["path"]))[:top]
    shared = sorted((files[r] for r in code_like if files[r]["role_guess"] == "shared"),
                    key=lambda f: -f["fan_in"])[:top]
    entries = sorted((files[r] for r in code_like if files[r]["role_guess"] == "entry"),
                     key=lambda f: (-f["fan_out"], f["path"]))[:top]

    by_name = defaultdict(set)
    for d in defs_all:
        if files[d["file"]]["category"] in ("code", "schema") and d["name"] not in DUP_NAME_NOISE \
                and len(d["name"]) > 2:
            by_name[d["name"]].add(d["file"])
    dup_names = sorted(((n, sorted(fs)) for n, fs in by_name.items() if len(fs) > 1),
                       key=lambda x: (-len(x[1]), x[0]))[:top * 2]

    enums = [d for d in defs_all if len(d["values"]) >= 2 and files[d["file"]]["category"] in ("code", "schema")]
    def_sites = defaultdict(set)
    for d in enums:
        for v in d["values"]:
            def_sites[v].add(d["file"])
    leaks = []
    for d in enums:
        leaked = {}
        for v in d["values"]:
            if len(v) < 3 or v in CMP_NOISE:
                continue
            others = sorted(literal_files.get(v, set()) - def_sites[v])
            if others:
                leaked[v] = others
        if leaked:
            spread = sorted({f for fs in leaked.values() for f in fs})
            leaks.append({"enum": d["name"], "file": d["file"], "line": d["line"],
                          "values": d["values"], "leaked_values": leaked, "files": spread})
    leaks.sort(key=lambda x: (-len(x["files"]), x["enum"]))
    leaks = leaks[:top]

    overlaps = []
    for i in range(len(enums)):
        for j in range(i + 1, len(enums)):
            a, b = enums[i], enums[j]
            if a["file"] == b["file"]:
                continue
            sa, sb = {v.lower() for v in a["values"]}, {v.lower() for v in b["values"]}
            inter = sa & sb
            if len(inter) >= 2 and len(inter) / len(sa | sb) >= 0.5:
                overlaps.append({"a": f"{a['name']} ({a['file']}:{a['line']})",
                                 "b": f"{b['name']} ({b['file']}:{b['line']})",
                                 "same": sa == sb, "a_only": sorted(sa - sb), "b_only": sorted(sb - sa)})
    overlaps = overlaps[:top]

    enum_values = {v for d in enums for v in d["values"]}
    scattered = sorted(((lit, sorted(fs)) for lit, fs in cmp_files.items() if len(fs) >= 2),
                       key=lambda x: (-len(x[1]), x[0]))
    scattered = [{"literal": lit, "files": fs, "in_declared_enum": lit in enum_values}
                 for lit, fs in scattered[:top * 2]]
    enum_values_ci = {v.lower() for v in enum_values}
    undeclared = sorted(({"value": lit, "uses": [f"{f}:{ln}" for f, ln in sorted(uses)]}
                         for lit, uses in state_uses.items()
                         if lit.lower() not in enum_values_ci and lit not in CMP_NOISE and not lit.isdigit()),
                        key=lambda x: (-len(x["uses"]), x["value"]))[:top * 2]

    src_edges = {r: {t for t in edges.get(r, ()) if files.get(t, {}).get("category") in ("code", "schema")}
                 for r in code_like if files[r]["category"] == "code"}
    file_cycles = tarjan(sorted(src_edges), src_edges)
    file_cycles.sort(key=len, reverse=True)

    mod_edges = defaultdict(Counter)
    for s_, tgts in src_edges.items():
        for t in tgts:
            ms, mt = files[s_]["module"], files[t]["module"]
            if ms != mt:
                mod_edges[ms][mt] += 1
    mods = sorted({files[r]["module"] for r in code_like})
    mod_graph = {m: set(mod_edges[m]) for m in mods}
    mod_cycles = tarjan(mods, mod_graph)
    mod_stats = []
    for m in mods:
        mf = [files[r] for r in code_like if files[r]["module"] == m]
        mod_stats.append({"module": m, "files": len(mf), "lines": sum(x.get("lines", 0) for x in mf),
                          "depends_on": dict(sorted(mod_edges[m].items(), key=lambda kv: (-kv[1], kv[0]))),
                          "used_by": sum(1 for o in mods if m in mod_edges[o]),
                          "churn": sum(x.get("churn", 0) for x in mf)})
    mod_stats.sort(key=lambda x: (-x["lines"]))

    hot = sorted((files[r] for r in files if files[r].get("churn", 0) >= 2), key=lambda f: -f["churn"])[:top]
    big = sorted((files[r] for r in code_like if files[r].get("lines", 0) >= big_lines),
                 key=lambda f: -f["lines"])[:top]
    orphans = sorted(r for r in code_like if files[r]["category"] == "code" and files[r]["lang"] in RESOLVED_LANGS
                     and files[r]["fan_in"] == 0 and files[r]["test_fan_in"] == 0
                     and files[r]["role_guess"] not in ("entry",) and not ENTRY_NAMES.match(r.split("/")[-1])
                     and not r.split("/")[-1].startswith(("__init__", "conftest", "setup", "vite.config",
                                                          "next.config", "tailwind.config", "jest.config",
                                                          "vitest.config", "eslint", "webpack", "rollup",
                                                          "babel", "postcss", "playwright.config")))[:top * 2]
    tests = [files[r] for r in files if files[r]["category"] == "test"]
    def doc_priority(rel):
        parts = [p.lower() for p in rel.split("/")]
        stem = os.path.splitext(parts[-1])[0]
        if len(parts) == 1 and stem.startswith("readme"):
            rank = 0
        elif DOC_INTENT_HIGH.search(stem) or any(p in {"prd", "prds", "product"} for p in parts[:-1]):
            rank = 1
        elif DOC_DESIGN_MID.search(stem) or any(p in {"design", "rfc", "rfcs", "spec", "specs"} for p in parts[:-1]):
            rank = 2
        elif stem.startswith("readme"):
            rank = 3
        else:
            rank = 4
        return (rank, len(parts), rel)

    docs = sorted(
        (r for r in files if files[r]["category"] == "doc"
         and (DOC_KERNEL_NAMES.search(os.path.splitext(r.split("/")[-1])[0])
              or any(p.lower() in INTENT_DIR_PARTS for p in r.split("/")[:-1]))),
        key=doc_priority)[:top * 2]

    cats = Counter(f["category"] for f in files.values())
    langs = Counter(f["lang"] for f in files.values() if f["lang"])
    lines_by_cat = Counter()
    for f in files.values():
        lines_by_cat[f["category"]] += f.get("lines", 0)

    return {
        "root": root, "used_git": used_git, "commits_analyzed": n_commits,
        "counts": dict(cats), "lines": dict(lines_by_cat), "languages": dict(langs.most_common()),
        "skipped": dict(skipped),
        "import_resolution": sorted(RESOLVED_LANGS & set(langs)),
        "kernel_candidates": [slim(f) for f in candidates],
        "shared": [slim(f) for f in shared],
        "entries": [slim(f) for f in entries],
        "duplicate_names": [{"name": n, "files": fs} for n, fs in dup_names],
        "enum_leaks": leaks,
        "enum_overlaps": overlaps,
        "scattered_comparisons": scattered,
        "undeclared_states": undeclared,
        "module_cycles": mod_cycles,
        "file_cycles": file_cycles[:top],
        "modules": mod_stats,
        "hot_files": [slim(f) for f in hot],
        "big_files": [slim(f) for f in big],
        "orphans": orphans,
        "tests": {"files": len(tests), "acceptance": sum(1 for t in tests if t.get("acceptance")),
                  "with_heavy_mocks": sum(1 for t in tests if t.get("mocks", 0) >= 3),
                  "mock_calls": sum(t.get("mocks", 0) for t in tests)},
        "model_docs": docs,
        "external": [{"package": k, "files": len(v)} for k, v in
                     sorted(ext_files.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:top * 2]],
        "env_vars": [{"name": k, "files": sorted(v)} for k, v in
                     sorted(env_files.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:top * 2]],
        "dimension_clues": {k: [{"path": r, "hits": files[r]["dims"][k]} for r in
                                sorted((r for r in files if files[r].get("dims", {}).get(k)),
                                       key=lambda r: -files[r]["dims"][k])[:8]] for k in DIM_CLUES},
        "files": {r: slim(f, full=True) for r, f in files.items()},
    }


def slim(f, full=False):
    keys = ["path", "category", "lang", "lines", "role_guess", "score", "fan_in", "fan_out",
            "test_fan_in", "churn", "module", "typelike", "state_defs", "reasons"]
    out = {k: f[k] for k in keys if k in f}
    if full and f.get("defs"):
        out["defs"] = [{k: d[k] for k in ("kind", "name", "line", "values") if d.get(k)} for d in f["defs"]][:40]
    if full and f.get("params"):
        out["params"] = f["params"][:20]
    return out


# ---------------------------------------------------------------- values written in code
# What a constant's definition says, read as text: used by kernel_model's draft (business parameters found
# in code) and by check_alignment (the kernel's constants against code). Text-level: plain literals, arithmetic, and the
# usual duration spellings of Python, Java, Kotlin, Go, Rust, C# and JS; anything else is reported as
# "cannot check" rather than guessed.

UNIT_S = {"ns": 1e-9, "nanosecond": 1e-9, "nano": 1e-9, "us": 1e-6, "microsecond": 1e-6, "micro": 1e-6,
          "ms": 0.001, "msec": 0.001, "millisecond": 0.001, "milli": 0.001,
          "s": 1, "sec": 1, "second": 1, "m": 60, "min": 60, "minute": 60, "h": 3600, "hr": 3600, "hour": 3600,
          "d": 86400, "day": 86400, "w": 604800, "week": 604800,
          "秒": 1, "分": 60, "分钟": 60, "小时": 3600, "时": 3600, "天": 86400, "日": 86400, "周": 604800}
NUM = r"\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?[lLnfFdDuU]{0,2}"
UNIT_WORD = (r"(?:nanoseconds?|microseconds?|milliseconds?|millis|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?"
             r"|ms|ns|us|s|m|h|d|w|秒|分钟|小时|天|周)")
DUR_TEXT = re.compile(r"\s*(?:(\d+(?:\.\d+)?)\s*(" + UNIT_WORD + r"|分|时|日))+\s*$", re.I)
DUR_PART = re.compile(r"(\d+(?:\.\d+)?)\s*(" + UNIT_WORD + r"|分|时|日)", re.I)
ISO_DUR = re.compile(r"P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$")
# Unit constructs: each becomes "(<seconds>)" before the arithmetic is evaluated.
CONSTRUCTS = [
    re.compile(r"\btimedelta\s*\(([^()]*)\)"),                                                     # Python
    re.compile(r"\bDuration\s*(?:\.|::)\s*(?:of|from_)(Nanos|Micros|Millis|Seconds|Secs|Secs_f64|Mins|Minutes"
               r"|Hours|Days|Weeks|nanos|micros|millis|secs|secs_f64|mins|hours|days)\s*\(([^()]*)\)"),   # Java, Rust
    re.compile(r"\bTimeSpan\s*\.\s*From(Milliseconds|Seconds|Minutes|Hours|Days)\s*\(([^()]*)\)"),   # C#
    re.compile(r"\bTimeUnit\s*\.\s*(NANOSECONDS|MICROSECONDS|MILLISECONDS|SECONDS|MINUTES|HOURS|DAYS)\s*\.\s*to\w+"
               r"\s*\(([^()]*)\)"),                                                                 # Java
    re.compile(r"\bms\s*\(\s*(['\"])([^'\"]+)\1\s*\)"),                                              # JS ms('30m')
    re.compile(r"\btime\s*\.\s*(Nanosecond|Microsecond|Millisecond|Second|Minute|Hour)\b"),          # Go
    re.compile(r"(\d[\d_]*(?:\.\d+)?|\([^()]*\))\s*\.\s*(nanoseconds|microseconds|milliseconds|millis|seconds|minutes"
               r"|hours|days|weeks|second|minute|hour|day|week)\b(?!\s*\()"),                        # Kotlin, Scala, Ruby
]
DUR_STRING = r"""(?:['"](?:\d+(?:\.\d+)?\s*""" + UNIT_WORD + r""")+['"]|['"]P(?:T)?[\d.WDHMS]+['"])"""
# A span of code that may spell a duration: factors joined by *. Same spellings as CONSTRUCTS, without groups.
FACTOR = "(?:" + "|".join([
    r"\btimedelta\s*\([^()]*\)",
    r"\bDuration\s*(?:\.|::)\s*(?:of|from_)\w+\s*\([^()]*\)",
    r"\bTimeSpan\s*\.\s*From\w+\s*\([^()]*\)",
    r"\bTimeUnit\s*\.\s*[A-Z]+\s*\.\s*to\w+\s*\([^()]*\)",
    r"""\bms\s*\(\s*['"][^'"]+['"]\s*\)""",
    r"\btime\s*\.\s*(?:Nanosecond|Microsecond|Millisecond|Second|Minute|Hour)\b",
    r"(?:\d[\d_]*(?:\.\d+)?|\([^()]*\))\s*\.\s*(?:nanoseconds|microseconds|milliseconds|millis|seconds|minutes|hours|days"
    r"|weeks|second|minute|hour|day|week)\b(?!\s*\()",
    DUR_STRING,
    r"(?<![\w.$])" + NUM + r"(?![\w.])",
]) + ")"
SPAN = re.compile(FACTOR + r"(?:\s*\*\s*" + FACTOR + ")*")
BAD = "__unreadable__"


def unit_seconds(word):
    w = word.lower()
    if w in UNIT_S:
        return UNIT_S[w]
    w = w[:-1] if w.endswith("s") else w
    return UNIT_S.get(w)


def duration_text(text):
    """'30m', '1h30m', '30 minutes', '30分钟', 'PT30M' -> seconds, else None."""
    t = text.strip()
    m = ISO_DUR.match(t)
    if m and t not in ("P", "PT"):
        w, d, h, mi, se = (float(x) if x else 0.0 for x in m.groups())
        return w * 604800 + d * 86400 + h * 3600 + mi * 60 + se
    if not DUR_TEXT.match(t):
        return None
    total = 0.0
    for n, u in DUR_PART.findall(t):
        us = unit_seconds(u)
        if us is None:
            return None
        total += float(n) * us
    return total


def arith(expr):
    """Evaluate + - * / and parentheses over number literals; None if it is anything else."""
    e = re.sub(r"(?<=\d)_(?=\d)", "", expr)
    e = re.sub(r"(\d(?:\.\d+)?)[lLnfFdDuU]{1,2}\b", r"\1", e)
    if not e.strip() or not re.fullmatch(r"[\d\s.+\-*/()eE]+", e):
        return None
    try:
        tree = ast.parse(e.strip(), mode="eval")
    except SyntaxError:
        return None

    def ev(n):
        if isinstance(n, ast.Expression):
            return ev(n.body)
        if isinstance(n, ast.Constant) and isinstance(n.value, (int, float)) and not isinstance(n.value, bool):
            return float(n.value)
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, (ast.USub, ast.UAdd)):
            v = ev(n.operand)
            return -v if isinstance(n.op, ast.USub) else v
        if isinstance(n, ast.BinOp) and isinstance(n.op, (ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv)):
            a, b = ev(n.left), ev(n.right)
            if isinstance(n.op, ast.Add):
                return a + b
            if isinstance(n.op, ast.Sub):
                return a - b
            if isinstance(n.op, ast.Mult):
                return a * b
            return a / b if isinstance(n.op, ast.Div) else a // b
        raise ValueError
    try:
        return ev(tree)
    except (ValueError, ZeroDivisionError, RecursionError):
        return None


def code_value(expr):
    """What a code expression spells: ('seconds', x) for a duration, ('number', x), ('bool', b), ('string', s),
    ('name', identifier) or None when it is not a literal the checker can read."""
    s = expr.strip().rstrip(";,").strip()
    s = re.sub(r"\s+(?:as|satisfies)\s+[\w.<>\[\]]+\s*$", "", s)
    s = re.sub(r"^(?:new\s+)?(?:Number|BigInt|int|float|Decimal|long|Long)\s*\((.*)\)$", r"\1", s)
    m = re.fullmatch(r"(['\"`])(.*)\1", s, re.S)
    if m:
        d = duration_text(m.group(2))
        return ("seconds", d) if d is not None else ("string", m.group(2))
    if s in ("true", "false", "True", "False"):
        return ("bool", s.lower() == "true")
    d = duration_text(s)
    if d is not None:
        return ("seconds", d)
    timed = False

    def sub(rx, fn):
        nonlocal s, timed
        out = rx.sub(fn, s)
        if out != s:
            timed = True
        s = out

    def tdelta(m):
        total = 0.0
        order = ("days", "seconds", "microseconds", "milliseconds", "minutes", "hours", "weeks")
        for i, part in enumerate(x.strip() for x in m.group(1).split(",") if x.strip()):
            k, eq, v = part.partition("=")
            if not eq:
                if i >= len(order):
                    return BAD
                k, v = order[i], part
            n, u = arith(v), unit_seconds(k.strip())
            if n is None or u is None:
                return BAD
            total += n * u
        return f"({total!r})"

    def unit_call(m):
        n, u = arith(m.group(2).strip().rstrip(",")), unit_seconds(m.group(1).replace("_f64", ""))
        return BAD if n is None or u is None else f"({n * u!r})"

    sub(CONSTRUCTS[0], tdelta)
    for rx in CONSTRUCTS[1:4]:
        sub(rx, unit_call)
    sub(CONSTRUCTS[4], lambda m: f"({duration_text(m.group(2))!r})" if duration_text(m.group(2)) is not None else BAD)
    sub(CONSTRUCTS[5], lambda m: f"({unit_seconds(m.group(1))!r})")
    sub(CONSTRUCTS[6], lambda m: BAD if arith(m.group(1)) is None else f"({arith(m.group(1)) * unit_seconds(m.group(2))!r})")
    sub(re.compile(DUR_STRING), lambda m: f"({duration_text(m.group(0)[1:-1])!r})")
    if BAD in s:
        return None
    v = arith(s)
    if v is None:
        m = re.fullmatch(r"[\w$]+(?:\s*(?:\.|::)\s*[\w$]+)*", s)
        return ("name", re.split(r"\s*(?:\.|::)\s*", s)[-1]) if m and not s[0].isdigit() else None
    return ("seconds", v) if timed else ("number", v)


def symbol_name(sym):
    return re.split(r"\.|::", sym)[-1] if sym else ""


def name_unit(name):
    """The unit a bare number carries by its name: PAYMENT_WINDOW_MS, timeoutSeconds, RETENTION_DAYS."""
    words = re.findall(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+", name)
    last = words[-1].lower() if words else ""
    for unit, names in ((0.001, {"ms", "msec", "msecs", "millis", "milliseconds"}), (1, {"s", "sec", "secs", "seconds"}),
                        (60, {"min", "mins", "minutes"}), (3600, {"h", "hr", "hrs", "hours"}),
                        (86400, {"d", "days"}), (604800, {"w", "weeks"})):
        if last in names:
            return unit
    return None


def definition_rhs(text, sym):
    """(line, right-hand side) of the first line that defines `sym` (X = ..., X: T = ..., X T = ..., X: ...)."""
    name = symbol_name(sym)
    if not name:
        return None
    lines = text.splitlines()
    word = r"(?<![\w$])['\"]?" + re.escape(name) + r"['\"]?(?![\w$])"
    assign = re.compile(word + r"(?:\s*\??:\s*[^=;,(){}]*?|\s+[\w.\[\]*<>]+)?\s*(?<![=!<>:])=(?![=>])\s*(.*)$")
    colon = re.compile(word + r"\s*:\s*(.+)$")
    for rx in (assign, colon):
        for i, ln in enumerate(lines):
            if RE_COMMENT_LINE.match(ln):
                continue
            m = rx.search(ln)
            if not m or not m.group(1).strip():
                continue
            rhs, j = m.group(1), i
            while rhs.count("(") > rhs.count(")") and j + 1 < len(lines) and j - i < 6:
                j += 1
                rhs += " " + lines[j].strip()
            return i + 1, cut_rhs(rhs)
    return None


def cut_rhs(rhs):
    out, depth, quote = [], 0, None
    for i, ch in enumerate(rhs):
        if quote:
            out.append(ch)
            if ch == quote and rhs[i - 1] != "\\":
                quote = None
            continue
        if ch in "'\"`":
            quote = ch
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            if depth == 0:
                break
            depth -= 1
        elif depth == 0 and (ch in ";," or rhs.startswith("//", i) or (ch == "#" and (i == 0 or rhs[i - 1] in " \t"))):
            break
        out.append(ch)
    return "".join(out).strip()


def fmt_num(v):
    return str(int(v)) if isinstance(v, float) and v.is_integer() and abs(v) < 1e15 else f"{v:g}" if isinstance(v, float) else str(v)


def fmt_seconds(x):
    for unit, n in (("w", 604800), ("d", 86400), ("h", 3600), ("m", 60), ("s", 1)):
        if x >= n and abs(x / n - round(x / n)) < 1e-9:
            return f"{round(x / n)}{unit}"
    return f"{round(x * 1000)}ms" if abs(x * 1000 - round(x * 1000)) < 1e-6 else f"{x:g}s"


RE_COMMENT_LINE = re.compile(r"^\s*(//|#|\*|/\*|--)")
# Names that usually carry a business parameter: a wait, a limit, a rate, a price.
RE_PARAM_NAME = re.compile(r"(TIMEOUT|WINDOW|TTL|EXPIR|GRACE|DEADLINE|DELAY|INTERVAL|PERIOD|RETENTION|COOLDOWN|LIMIT|MAX|MIN"
                           r"|RETR|ATTEMPT|QUOTA|THRESHOLD|RATE|RATIO|FEE|TAX|DISCOUNT|PRICE|COST|BUDGET|DAYS|HOURS|MINUTES)",
                           re.I)
RE_TIME_NAME = re.compile(r"(TIMEOUT|WINDOW|TTL|EXPIR|GRACE|DEADLINE|DELAY|INTERVAL|PERIOD|RETENTION|COOLDOWN"
                          r"|DAYS|HOURS|MINUTES|SECONDS|MILLIS|_MS$|_SEC$)", re.I)
RE_CONST_DEF = re.compile(r"^[ \t]*(?:export\s+)?(?:pub(?:\([\w:]+\))?\s+)?(?:(?:public|private|protected|internal|static|final"
                          r"|readonly|const|let|var|val)\s+)*(?:[\w.<>\[\]]+\s+)??([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[A-Z]{3,}"
                          r"|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+)"
                          r"\b(?=[^\n=]*=(?!=)|\s*:)", re.M)


def symbol_owner(sym):
    """`Order.cancel` / `Order::cancel` -> `Order`; '' when the symbol has no owner."""
    parts = re.split(r"\.|::", sym) if sym else []
    return parts[-2] if len(parts) >= 2 else ""


def class_region(text, owner):
    """(first line, last line) 1-based of the class-like block named `owner`, or None."""
    rx = re.compile(r"^[ \t]*(?:@\w+(?:\([^)]*\))?[ \t]+)*(?:[a-z]+[ \t]+)*(?:class|struct|interface|trait|enum|object|impl(?:<[^>]*>)?|type)"
                    r"[ \t]+(?:\([^)]*\)[ \t]*)?(?:\*?)" + re.escape(owner) + r"\b")
    lines = text.splitlines()
    for i, ln in enumerate(lines):
        if rx.match(ln) and not RE_COMMENT_LINE.match(ln):
            return i + 1, i + max(1, body_of(text, i + 1, limit=len(lines) - i).count("\n") + 1)
    return None


def def_line(text, name, owner=""):
    """1-based line where `name` is defined as a function or method, or None when no definition is recognized.
    With `owner`, the definition must sit inside that class-like block (when the block can be found), so a
    same-named method of another class in the file is not taken for it."""
    n = re.escape(name)
    pats = [
        r"\b(?:function|def|fun|func|fn|sub)\s*\*?\s+(?:\([^)]*\)\s*)?" + n + r"\b",              # function, Go receiver
        r"(?<![\w$.])" + n + r"\s*[:=]\s*(?:async\s+)?(?:function\b|\([^)]*\)[^=;]*=>|[\w$]+\s*=>)",  # const f = () =>
        r"^\s*(?:(?:public|private|protected|internal|static|async|override|final|open|suspend|abstract|virtual"
        r"|export|default|synchronized)\s+)*(?:[\w<>\[\],.?]+\s+)?" + n + r"\s*(?:<[^>]*>)?\s*\([^;]*\)\s*"
        r"(?::\s*[^{;=]+)?(?:throws\s+[\w., ]+)?\{",                                               # method with {
    ]
    lines = text.splitlines()
    lo, hi = 0, len(lines)
    region = class_region(text, owner) if owner else None
    if region:
        lo, hi = region[0] - 1, region[1]
    for p in pats:
        rx = re.compile(p)
        for i in range(lo, hi):
            if not RE_COMMENT_LINE.match(lines[i]) and rx.search(lines[i]):
                return i + 1
    return None


# A Python `def` / `class` header: `class A:` / `class A(B, metaclass=M):` / `class A[T: list[int]](B):` (PEP 695, the
# brackets nest and may span lines), bases over several lines, a `#` comment right after the colon, or a body on the
# same line (`class A: pass`). A head that is followed by `{`, or by something that is no statement (Kotlin
# `class A(val x: X) : Y {`, Scala `extends`), is a brace class.
PY_ONE_LINER = re.compile(r"(?:pass\b|\.\.\.|[\"']|@|(?:async\s+)?def\s|class\s|return\b|raise\b|yield\b|import\s|from\s|del\b|assert\b"
                          r"|if\b|for\b|while\b|with\b|try\b|[A-Za-z_][\w.]*\s*(?::[^=]+)?[-+*/|&%^@]?=(?!=))")


def py_header(lines, i, limit=40):
    """Scan a Python header from line `i`: (line index of its closing ':', the code of the header with strings as ''
    and comments gone, the rest of that line after ':' without a comment), or None when no ':' closes it at bracket
    depth 0 within `limit` lines. Brackets, strings (also triple-quoted) and `#` comments are understood, so a `(` in
    a comment or a `:` inside `[T: int]` does not count."""
    depth, code, in_str = 0, [], None
    for k in range(i, min(len(lines), i + limit)):
        ln, c = lines[k], 0
        while c < len(ln):
            ch = ln[c]
            if in_str:
                if ch == "\\":
                    c += 2
                elif ln.startswith(in_str, c):
                    c += len(in_str)
                    in_str = None
                else:
                    c += 1
                continue
            if ch == "#":
                break
            if ch in "'\"":
                in_str = ch * 3 if ln.startswith(ch * 3, c) else ch
                c += len(in_str)
                code.append("''")
                continue
            if ch in "([{":
                depth += 1
            elif ch in ")]}":
                depth -= 1
            elif ch == ":" and depth <= 0:
                rest = re.split(r"(?:^|\s)#", ln[c + 1:])[0].strip()
                return k, "".join(code), rest
            code.append(ch)
            c += 1
        if in_str and len(in_str) == 1:
            in_str = None
        code.append(" ")
    return None


def _class_header_shape(code):
    """Is `code` (what py_header returned) `class Name`, an optional [generics], an optional (bases), nothing else?"""
    m = re.match(r"\s*class\s+[A-Za-z_]\w*\s*", code)
    if not m:
        return False
    pos, n = m.end(), len(code)
    while pos < n:
        if code[pos] not in "([":
            return False
        depth = 0
        while pos < n:
            depth += code[pos] in "([{"
            depth -= code[pos] in ")]}"
            pos += 1
            if depth == 0:
                break
        else:
            return False
        while pos < n and code[pos].isspace():
            pos += 1
    return True


def is_py_class_head(lines, i):
    if not re.match(r"[ \t]*class[ \t]+[A-Za-z_]\w*[ \t]*[(\[:]", lines[i]):
        return False
    hdr = py_header(lines, i)
    if not hdr or not _class_header_shape(hdr[1]):
        return False
    rest = hdr[2]
    return not rest or ("{" not in rest and not rest.endswith("=") and bool(PY_ONE_LINER.match(rest)))


def body_of(text, line, limit=400):
    """The source of the definition that starts at 1-based `line`: through its matching closing brace, or, for a
    Python `def` or `class` (header ending with ':'), the lines indented deeper than it."""
    lines = text.splitlines()
    i = line - 1
    if i < 0 or i >= len(lines):
        return ""
    head = lines[i]
    hdr = py_header(lines, i) if re.match(r"\s*(?:async\s+)?def\s", head) else None
    if hdr and hdr[2].endswith(("{", "=")):      # Scala `def pay(): Unit = {`: a brace block, not a Python one-liner
        hdr = None
    if hdr or is_py_class_head(lines, i):
        j, _code, rest = hdr or py_header(lines, i)
        if rest:
            return "\n".join(lines[i:j + 1])            # def f(x): return x  /  class A: pass
        ind = len(head) - len(head.lstrip())
        out = lines[i:j + 1]
        in_doc = None                                   # inside a triple-quoted string: its lines can sit at any indent
        for ln in lines[j + 1:i + limit]:
            if in_doc is None and ln.strip() and len(ln) - len(ln.lstrip()) <= ind:
                break
            out.append(ln)
            for m in re.finditer(r'\"\"\"|\'\'\'', ln):
                in_doc = None if in_doc == m.group(0) else (in_doc or m.group(0))
        return "\n".join(out)
    depth, started, out = 0, False, []
    for k, ln in enumerate(lines[i:i + limit]):
        out.append(ln)
        code = re.sub(r"(['\"`])(?:\\.|(?!\1).)*\1", "''", ln)
        code = re.split(r"//|(?<!\S)#", code)[0]
        for ch in code:
            if ch == "{":
                depth, started = depth + 1, True
            elif ch == "}":
                depth -= 1
        if started and depth <= 0:
            break
        if not started and k >= 2:                  # no block: an expression body on these lines
            break
    return "\n".join(out)


def find_params(text):
    """Constants in a file that look like business parameters and whose value can be read:
    [{name, line, expr, kind: seconds|number, value}]. A number is a duration when its name says so."""
    out, seen = [], set()
    for m in RE_CONST_DEF.finditer(text):
        name = m.group(1)
        if name in seen or not RE_PARAM_NAME.search(name):
            continue
        hit = definition_rhs(text, name)
        if not hit:
            continue
        val = code_value(hit[1])
        if not val or val[0] not in ("seconds", "number"):
            continue
        seen.add(name)
        kind, v = val
        if kind == "number" and RE_TIME_NAME.search(name):
            unit = name_unit(name) or (0.001 if re.search(r"\b1000\b|1_000", hit[1]) or v >= 100000 else 1)
            kind, v = "seconds", v * unit
        out.append({"name": name, "line": hit[0], "expr": hit[1][:80], "kind": kind, "value": v})
    return out


# ---------------------------------------------------------------- report

def md_table(headers, rows):
    if not rows:
        return "_（无）_\n"
    out = ["| " + " | ".join(headers) + " |", "| " + " | ".join("---" for _ in headers) + " |"]
    for r in rows:
        out.append("| " + " | ".join(str(c).replace("|", "\\|") for c in r) + " |")
    return "\n".join(out) + "\n"


def short(fs, n=4):
    fs = list(fs)
    s = ", ".join(f"`{x}`" for x in fs[:n])
    return s + (f" 等 {len(fs)} 个" if len(fs) > n else "")


def render(data, top):
    L = []
    a = L.append
    a("# 仓库盘点（kernel-map inventory）\n")
    a("> 启发式线索，不是结论：每一条都要回到代码里确认。\n")
    c, ln = data["counts"], data["lines"]
    a(f"- 根目录：`{data['root']}`")
    a(f"- 文件：代码 {c.get('code', 0)}（{ln.get('code', 0)} 行）· 测试 {c.get('test', 0)}"
      f"（{ln.get('test', 0)} 行）· schema {c.get('schema', 0)} · 文档 {c.get('doc', 0)} · 配置 {c.get('config', 0)}")
    a(f"- 语言：{', '.join(f'{k} {v}' for k, v in data['languages'].items()) or '—'}")
    a(f"- 依赖解析覆盖：{', '.join(data['import_resolution']) or '无'}（其余语言的扇入不可信）")
    a(f"- git：{'分析了最近 ' + str(data['commits_analyzed']) + ' 次提交' if data['used_git'] else '不是 git 仓库，无修改频率数据'}")
    if data["skipped"]:
        a(f"- 跳过：{', '.join(f'{k} {v}' for k, v in data['skipped'].items())}（含依赖目录、生成物、锁文件、疑似密钥文件）")
    a("")

    a("## 1. 内核候选（按得分）\n")
    a("得分来自：schema 文件、类型/状态定义数量、被多少文件依赖（扇入）、路径名。高扇入的工具函数不在这里，见第 2 节。\n")
    a(md_table(["文件", "行", "猜测", "扇入", "修改次数", "依据"],
               [(f"`{f['path']}`", f.get("lines", 0), f["role_guess"], f["fan_in"], f["churn"],
                 "；".join(f.get("reasons", [])) or "—") for f in data["kernel_candidates"]]))

    a("## 2. 共享件（高扇入、非领域）\n")
    a("被大量依赖但不定义领域概念：不是内核，是共享折痕，改动影响面大。\n")
    a(md_table(["文件", "扇入", "修改次数"], [(f"`{f['path']}`", f["fan_in"], f["churn"]) for f in data["shared"]]))

    a("## 3. 入口与路由（读它们来了解用例）\n")
    a(md_table(["文件", "行", "扇出"], [(f"`{f['path']}`", f.get("lines", 0), f["fan_out"]) for f in data["entries"]]))

    a("## 4. 内核泄漏与分叉信号\n")
    a("### 4.1 同名定义出现在多个文件（同一概念被定义多次？）\n")
    a(md_table(["名称", "文件"], [(f"`{d['name']}`", short(d["files"])) for d in data["duplicate_names"]]))
    a("### 4.2 枚举值在定义处之外以裸字符串出现（肉体绕过内核）\n")
    a(md_table(["枚举", "定义处", "泄漏的值", "出现在"],
               [(f"`{x['enum']}`", f"`{x['file']}:{x['line']}`", ", ".join(list(x["leaked_values"])[:5]),
                 short(x["files"])) for x in data["enum_leaks"]]))
    a("### 4.3 取值高度重叠的不同枚举（同一状态集定义了两次？）\n")
    a(md_table(["A", "B", "完全相同", "仅 A 有", "仅 B 有"],
               [(x["a"], x["b"], "是" if x["same"] else "否", ", ".join(x["a_only"]) or "—",
                 ", ".join(x["b_only"]) or "—") for x in data["enum_overlaps"]]))
    a("### 4.4 在多个文件里被拿来比较的字符串（散落的隐式状态机？）\n")
    a("形如 `status === 'paid'`、`case \"draft\":`。“已声明”表示某个枚举里有这个值。\n")
    a(md_table(["值", "文件数", "已声明", "文件"],
               [(f"`{x['literal']}`", len(x["files"]), "是" if x["in_declared_enum"] else "否", short(x["files"]))
                for x in data["scattered_comparisons"]]))

    a("### 4.5 状态字段被比较或赋值成没有任何枚举声明的值（内核缺失？）\n")
    a("形如 `order.status === 'refunded'`，而 `refunded` 不在任何已声明的状态集合里。只认得名字里带 status/state/phase/stage 的字段。\n")
    a(md_table(["值", "位置"], [(f"`{x['value']}`", ", ".join(f"`{u}`" for u in x["uses"][:4]) +
                                 (f" 等 {len(x['uses'])} 处" if len(x["uses"]) > 4 else ""))
                                for x in data["undeclared_states"]]))
    a("### 4.6 写在代码里的业务参数（候选）\n")
    a("名字像时限、上限、次数、费率的具名常量。它们是藏在代码里的内核决定：确认后写成带 `const` 的值类型"
      "（`kernel_model.py draft` 会起草）。不带单位的数，名字里有时间词时按毫秒或秒换算，由人核对。\n")
    params = [(rel, p) for rel, f in sorted(data.get("files", {}).items()) for p in f.get("params", [])]
    a(md_table(["名称", "值", "写法", "位置"],
               [(f"`{p['name']}`", fmt_seconds(p["value"]) if p["kind"] == "seconds" else fmt_num(p["value"]),
                 f"`{p['expr']}`", f"`{rel}:{p['line']}`") for rel, p in params[:30]]))

    a("## 5. 边界：模块依赖\n")
    if data["module_cycles"]:
        a("**模块级循环依赖：**\n")
        for cyc in data["module_cycles"]:
            a(f"- {' ⇄ '.join(f'`{m}`' for m in cyc)}")
        a("")
    else:
        a("模块级循环依赖：无（仅限已解析的语言）。\n")
    rows = []
    for m in data["modules"][: top * 2]:
        deps = ", ".join(f"{k}({v})" for k, v in list(m["depends_on"].items())[:5]) or "—"
        rows.append((f"`{m['module']}`", m["files"], m["lines"], m["used_by"], m["churn"], deps))
    a(md_table(["模块", "文件", "行", "被几个模块依赖", "修改次数", "依赖（引用数）"], rows))
    if data["file_cycles"]:
        a("**文件级循环依赖（最大的几个）：**\n")
        for cyc in data["file_cycles"][:8]:
            a(f"- {len(cyc)} 个文件：{short(cyc, 5)}")
        a("")

    a("## 6. 高频修改（“无尽修改”发生在哪里，至少改过 2 次）\n")
    a(md_table(["文件", "修改次数", "猜测", "行"],
               [(f"`{f['path']}`", f["churn"], f.get("role_guess", f["category"]), f.get("lines", 0))
                for f in data["hot_files"]]))

    a("## 7. 超长文件\n")
    a(md_table(["文件", "行", "猜测"], [(f"`{f['path']}`", f["lines"], f.get("role_guess", "")) for f in data["big_files"]]))

    a("## 8. 无人引用的代码（可能是死代码，也可能是解析遗漏）\n")
    a((short(data["orphans"], 20) if data["orphans"] else "_（无）_") + "\n")

    t = data["tests"]
    a("## 9. 测试\n")
    a(f"- 测试文件 {t['files']}，其中端到端/验收类 {t['acceptance']}；mock 调用共 {t['mock_calls']} 处，"
      f"重度使用 mock（≥3 处）的文件 {t['with_heavy_mocks']} 个。\n")

    a("## 10. 意图与模型文档（README / PRD / 设计 / 架构）\n")
    a("模式 B 抽核前必须先读这些文档，据此先定 `purpose`、`non_goals` 与核心场景，抽完代码事实后再做「意图对照」。\n")
    a((short(data["model_docs"], 16) if data["model_docs"] else "_（无）_") + "\n")

    a("## 11. 外部依赖（K10：系统接在哪些外部梯度上）\n")
    a("按引用它的文件数排序。被很多文件直接引用的外部包，说明没有隔离在适配器后面。\n")
    a(md_table(["外部包", "引用它的文件数"], [(f"`{x['package']}`", x["files"]) for x in data["external"]]))
    a("**环境变量**（只列名字，不读取值）：\n")
    a(md_table(["变量", "文件"], [(f"`{x['name']}`", short(x["files"], 3)) for x in data["env_vars"]]))

    a("## 12. 维度线索（K6–K8：去哪里读权限、一致性、失败处理）\n")
    a("关键词计数，只用来决定先读哪几个文件。\n")
    for k, rows in data["dimension_clues"].items():
        a(f"**{k}：** " + (", ".join(f"`{r['path']}`({r['hits']})" for r in rows) if rows else "未见线索：要么没有处理，要么藏在框架配置里") + "\n")
    return "\n".join(L)


def load_system_map(root):
    """The system map at `root` (kernel.yaml with `systems`), or None."""
    try:
        import kernel_model as km
        return km.load_map(root)
    except Exception:
        return None


def survey_map(SM, top, commits, big_lines):
    """A repo with several systems: each system surveyed with its own directory as the root, plus the code and test
    files that sit outside every system."""
    out = {"map": True, "root": SM.root, "systems": {}, "outside": []}
    for sid, sysdef in SM.systems.items():
        out["systems"][sid] = dict(survey(SM.kernel_root(sid), top, commits, big_lines), path=sysdef["path"])
    pats = clean_ignore((SM.data.get("check") or {}).get("ignore"))
    for rel in list_files(SM.root)[0]:
        if is_skipped(rel) or ignored(rel, pats) or SM.system_of(rel)[0] is not None:
            continue
        if classify(rel) in ("code", "test") and os.path.isfile(os.path.join(SM.root, rel)):
            out["outside"].append(rel)
    out["outside"].sort()
    return out


def render_map(data, top):
    L = ["# 系统地图盘点（kernel-map inventory）\n", f"- 根目录：`{data['root']}`",
         f"- 系统：{' · '.join(data['systems']) or '无'}；系统外的代码和测试文件 {len(data['outside'])} 个", ""]
    for sid, d in data["systems"].items():
        L.append(f"# 系统 {sid}（{d['path']}）\n")
        L += ["#" + ln if ln.startswith("#") else ln for ln in render(d, top).splitlines()]
        L.append("")
    if data["outside"]:
        L.append("# 系统外的文件\n")
        L.append("不属于任何系统的代码和测试：归入某个系统，或在地图里补上系统。\n")
        L += [f"- `{r}`" for r in data["outside"][:200]]
        if len(data["outside"]) > 200:
            L.append(f"- …… 另有 {len(data['outside']) - 200} 个")
        L.append("")
    return "\n".join(L)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("repo")
    ap.add_argument("--out", help="directory to write inventory.md and inventory.json")
    ap.add_argument("--top", type=int, default=15)
    ap.add_argument("--commits", type=int, default=500)
    ap.add_argument("--big-lines", type=int, default=400)
    args = ap.parse_args()
    if not os.path.isdir(args.repo):
        sys.exit(f"not a directory: {args.repo}")
    SM = load_system_map(os.path.abspath(args.repo))
    if SM:
        data = survey_map(SM, args.top, args.commits, args.big_lines)
        md = render_map(data, args.top)
    else:
        data = survey(args.repo, args.top, args.commits, args.big_lines)
        md = render(data, args.top)
    if args.out:
        os.makedirs(args.out, exist_ok=True)
        with open(os.path.join(args.out, ".gitignore"), "w", encoding="utf-8") as f:
            f.write("# kernel-map scratch output, not part of the project\n*\n")
        with open(os.path.join(args.out, "inventory.md"), "w", encoding="utf-8") as f:
            f.write(md)
        with open(os.path.join(args.out, "inventory.json"), "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
    print(md)


if __name__ == "__main__":
    main()
