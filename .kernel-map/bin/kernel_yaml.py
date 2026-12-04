#!/usr/bin/env python3
"""A small, strict YAML reader and writer for kernel files (standard library only).

It reads the part of YAML that a kernel needs, with YAML 1.2 core-schema scalars:
  - block mappings and sequences (including `- key: value` items), any indentation;
  - flow collections `[a, b]` and `{k: v}`, nested, possibly over several lines;
  - plain, 'single' and "double" quoted scalars, `|` and `>` block scalars;
  - comments, a leading `---`, a trailing `...`.
Only true/false are booleans (so `on`, `yes`, `no` stay strings), null is `null`, `~` or empty.
Anchors, aliases, tags, `?` keys and multi-document streams are refused with a clear error:
a kernel is data, not a program.

The writer emits a canonical layout (block style, short scalar lists and small tables in flow
style, strings quoted only when needed) so that a kernel edited by a tool and one edited by
hand diff cleanly. Strings that YAML 1.1 readers (PyYAML) would turn into booleans, dates or
sexagesimal numbers are quoted, so other tools read the file the same way.
"""
import json
import re

__all__ = ["YamlError", "load", "dump"]


class YamlError(ValueError):
    pass


# ================================================================ scalars

_INT = re.compile(r"^[-+]?(0|[1-9][0-9]*)$")
_HEX = re.compile(r"^0x[0-9a-fA-F]+$")
_OCT = re.compile(r"^0o[0-7]+$")
_FLOAT = re.compile(r"^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$")
_NULLS = {"", "~", "null", "Null", "NULL"}
_TRUE = {"true", "True", "TRUE"}
_FALSE = {"false", "False", "FALSE"}
# Plain scalars that YAML 1.1 tools would read as something other than a string.
_YAML11 = re.compile(
    r"^(y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF|"
    r"[-+]?[0-9][0-9_]*(:[0-5]?[0-9])+(\.[0-9_]*)?|"          # sexagesimal 1:30
    r"[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}([Tt ].*)?|"               # dates
    r"[-+]?0[0-7_]+|[-+]?0b[01_]+|[-+]?[0-9][0-9_]*|"           # 1.1 ints
    r"[-+]?([0-9][0-9_]*)?\.[0-9_]*([eE][-+][0-9]+)?|[-+]?\.(inf|Inf|INF)|\.(nan|NaN|NAN))$")


def resolve(s):
    """A plain scalar -> Python value (YAML 1.2 core schema)."""
    if s in _NULLS:
        return None
    if s in _TRUE:
        return True
    if s in _FALSE:
        return False
    if _INT.match(s):
        return int(s)
    if _HEX.match(s):
        return int(s, 16)
    if _OCT.match(s):
        return int(s[2:], 8)
    if _FLOAT.match(s) and any(c.isdigit() for c in s):
        return float(s)
    if s in (".inf", "+.inf", ".Inf", ".INF"):
        return float("inf")
    if s in ("-.inf", "-.Inf", "-.INF"):
        return float("-inf")
    if s in (".nan", ".NaN", ".NAN"):
        return float("nan")
    return s


_ESC = {"0": "\0", "a": "\a", "b": "\b", "t": "\t", "\t": "\t", "n": "\n", "v": "\v", "f": "\f",
        "r": "\r", "e": "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", "N": "\x85", "_": "\xa0",
        "L": " ", "P": " "}


# ================================================================ reader

class _Line:
    __slots__ = ("no", "indent", "text")

    def __init__(self, no, indent, text):
        self.no, self.indent, self.text = no, indent, text


def _strip_comment(s):
    """Remove a trailing comment (a # at line start or after whitespace, outside quotes)."""
    q = None
    i = 0
    while i < len(s):
        c = s[i]
        if q:
            if q == '"' and c == "\\":
                i += 2
                continue
            if c == q:
                if q == "'" and i + 1 < len(s) and s[i + 1] == "'":
                    i += 2
                    continue
                q = None
        elif c in "'\"" and (i == 0 or s[i - 1] in " \t[{,:-?"):
            q = c
        elif c == "#" and (i == 0 or s[i - 1] in " \t"):
            return s[:i].rstrip()
        i += 1
    return s.rstrip()


class _Reader:
    def __init__(self, text):
        if text.startswith("﻿"):
            text = text[1:]
        self.raw = text.split("\n")
        self.lines = []
        started = False
        for no, raw in enumerate(self.raw, 1):
            raw = raw.rstrip("\r")
            body = raw.lstrip(" ")
            if body.startswith("\t") or (raw[:1] == "\t"):
                if body.strip():
                    raise YamlError(f"第 {no} 行：缩进不能用 Tab，只能用空格")
            stripped = body.strip()
            if not stripped or stripped.startswith("#"):
                continue
            if raw.startswith("---") and (len(raw) == 3 or raw[3] in " \t"):
                if started:
                    raise YamlError(f"第 {no} 行：只支持一个文档（不要第二个 ---）")
                rest = _strip_comment(raw[3:]).strip()
                if rest:
                    raise YamlError(f"第 {no} 行：--- 后面不要写内容")
                started = True
                continue
            if raw.startswith("...") and (len(raw) == 3 or raw[3] in " \t"):
                break
            started = True
            self.lines.append(_Line(no, len(raw) - len(body), raw))
        self.i = 0

    def peek(self):
        return self.lines[self.i] if self.i < len(self.lines) else None

    # ---------------------------------------------------------------- blocks
    def parse(self):
        if not self.lines:
            return None
        first = self.lines[0]
        v = self.node(first.indent)
        if self.peek() is not None:
            ln = self.peek()
            raise YamlError(f"第 {ln.no} 行：缩进不对（这一行不属于上面任何一层）")
        return v

    def node(self, indent):
        ln = self.peek()
        content = ln.text[ln.indent:]
        if content == "-" or content.startswith("- "):
            return self.seq(ln.indent)
        if self.split_key(content, ln.no) is not None:
            return self.mapping(ln.indent)
        # a bare scalar or flow collection at block level
        self.i += 1
        return self.value(content, ln, ln.indent)

    def seq(self, indent):
        out = []
        while True:
            ln = self.peek()
            if ln is None or ln.indent < indent:
                break
            if ln.indent > indent:
                raise YamlError(f"第 {ln.no} 行：缩进不对（比上一个列表项多）")
            content = ln.text[ln.indent:]
            if not (content == "-" or content.startswith("- ")):
                break
            rest = content[1:].lstrip(" ")
            if not _strip_comment(rest):
                self.i += 1
                nxt = self.peek()
                if nxt is not None and nxt.indent > indent:
                    out.append(self.node(nxt.indent))
                else:
                    out.append(None)
                continue
            # `- item` : the item starts at this column
            col = ln.indent + (len(content) - len(rest))
            if rest.startswith("- ") or rest == "-":
                self.lines[self.i] = _Line(ln.no, col, " " * col + rest)
                out.append(self.seq(col))
                continue
            if self.split_key(_strip_comment(rest), ln.no) is not None:
                self.lines[self.i] = _Line(ln.no, col, " " * col + rest)
                out.append(self.mapping(col))
                continue
            self.i += 1
            out.append(self.value(rest, ln, col, key_indent=ln.indent))
        return out

    def mapping(self, indent):
        out = {}
        while True:
            ln = self.peek()
            if ln is None or ln.indent < indent:
                break
            if ln.indent > indent:
                raise YamlError(f"第 {ln.no} 行：缩进不对（比同一层的键多）")
            content = ln.text[ln.indent:]
            if content == "-" or content.startswith("- "):
                break
            kv = self.split_key(_strip_comment(content), ln.no)
            if kv is None:
                raise YamlError(f"第 {ln.no} 行：应是 `键: 值`：{content.strip()[:40]}")
            key, rest = kv
            if key in out:
                raise YamlError(f"第 {ln.no} 行：键 `{key}` 重复")
            self.i += 1
            rest_c = _strip_comment(rest).strip()
            if not rest_c:
                nxt = self.peek()
                if nxt is not None and (nxt.indent > indent or (
                        nxt.indent == indent and (nxt.text[nxt.indent:] == "-" or nxt.text[nxt.indent:].startswith("- ")))):
                    out[key] = self.node(nxt.indent)
                else:
                    out[key] = None
            else:
                out[key] = self.value(rest.strip(), ln, indent, key_indent=indent)
        return out

    def split_key(self, s, no):
        """'key: rest' -> (key, rest) or None. Quoted keys allowed."""
        if not s:
            return None
        if s[0] in "?":
            if s == "?" or s.startswith("? "):
                raise YamlError(f"第 {no} 行：不支持 ? 复杂键")
        if s[0] in "'\"":
            key, end = self.quoted(s, 0, no)
            rest = s[end:]
            if rest.startswith(":") and (len(rest) == 1 or rest[1] in " \t"):
                return key, rest[1:]
            return None
        if s[0] in "[{":
            return None
        i = 0
        while True:
            j = s.find(":", i)
            if j < 0:
                return None
            if j + 1 == len(s) or s[j + 1] in " \t":
                key = s[:j].rstrip()
                if not key or " #" in key:
                    return None
                return key, s[j + 1:]
            i = j + 1

    def value(self, s, ln, indent, key_indent=None):
        """The value text after `key:` or `- `, possibly continuing on following lines."""
        s = s.strip()
        c = s[:1]
        if c in "&*!":
            raise YamlError(f"第 {ln.no} 行：不支持锚点、别名和标签（{s[:20]}）")
        if c in "|>":
            return self.block_scalar(s, ln, indent if key_indent is None else key_indent)
        if c in "[{":
            text = _strip_comment(s)
            while not self.balanced(text):
                nxt = self.peek()
                if nxt is None:
                    raise YamlError(f"第 {ln.no} 行：{c} 没有闭合")
                self.i += 1
                text += " " + _strip_comment(nxt.text.strip())
            v, end = self.flow(text, 0, ln.no)
            if text[end:].strip():
                raise YamlError(f"第 {ln.no} 行：多余的内容：{text[end:].strip()[:30]}")
            return v
        if c in "'\"":
            v, end = self.quoted(s, 0, ln.no)
            if _strip_comment(s[end:]).strip():
                raise YamlError(f"第 {ln.no} 行：引号后面多余的内容：{s[end:].strip()[:30]}")
            return v
        s = _strip_comment(s).strip()
        if s.startswith("- ") or s == "-":
            raise YamlError(f"第 {ln.no} 行：列表要另起一行写")
        nxt = self.peek()
        if nxt is not None and nxt.indent > (indent if key_indent is None else key_indent) and \
                not self.split_key(_strip_comment(nxt.text[nxt.indent:]), nxt.no) and \
                not nxt.text[nxt.indent:].startswith("- "):
            raise YamlError(f"第 {nxt.no} 行：普通字符串不能跨行；长文本用 `|` 或 `>`，或写成一行")
        if ": " in s and not s.startswith(("'", '"')):
            raise YamlError(f"第 {ln.no} 行：值里有 `: `，要加引号：{s[:40]}")
        return resolve(s)

    def block_scalar(self, header, ln, parent_indent):
        m = re.match(r"^([|>])([+-]?)([1-9]?)([+-]?)\s*(#.*)?$", header)
        if not m:
            raise YamlError(f"第 {ln.no} 行：看不懂的块标记 {header[:10]}")
        style, chomp = m.group(1), m.group(2) or m.group(4)
        explicit = int(m.group(3)) if m.group(3) else None
        # block scalars must be read from the raw lines (blank lines and # are content)
        start = ln.no  # 1-based line number of the header line
        raw = self.raw
        body = []
        k = start
        block_indent = parent_indent + explicit if explicit else None
        while k < len(raw):
            r = raw[k].rstrip("\r")
            if not r.strip():
                body.append("")
                k += 1
                continue
            ind = len(r) - len(r.lstrip(" "))
            if block_indent is None:
                if ind <= parent_indent:
                    break
                block_indent = ind
            if ind < block_indent:
                break
            body.append(r[block_indent:])
            k += 1
        # skip the consumed logical lines
        while self.peek() is not None and self.peek().no <= k:
            self.i += 1
        trail = 0
        while body and body[-1] == "":
            body.pop()
            trail += 1
        if style == "|":
            text = "\n".join(body)
        else:
            parts, para = [], []
            for b in body:
                if b == "":
                    if para:
                        parts.append(" ".join(para))
                        para = []
                    parts.append("")
                elif b.startswith(" "):
                    if para:
                        parts.append(" ".join(para))
                        para = []
                    parts.append(b)
                else:
                    para.append(b)
            if para:
                parts.append(" ".join(para))
            text = ""
            for idx, p in enumerate(parts):
                if idx and not (p == "" or parts[idx - 1] == ""):
                    text += "\n" if (p.startswith(" ") or parts[idx - 1].startswith(" ")) else " "
                elif idx and p == "":
                    text += "\n"
                text += p
        if chomp == "-":
            return text
        if not body:
            return ""
        if chomp == "+":
            return text + "\n" * (1 + trail)
        return text + "\n"

    # ---------------------------------------------------------------- flow
    @staticmethod
    def balanced(text):
        depth, q, i = 0, None, 0
        while i < len(text):
            c = text[i]
            if q:
                if q == '"' and c == "\\":
                    i += 2
                    continue
                if c == q:
                    if q == "'" and i + 1 < len(text) and text[i + 1] == "'":
                        i += 2
                        continue
                    q = None
            elif c in "'\"" and (i == 0 or text[i - 1] in " \t[{,:"):
                q = c
            elif c in "[{":
                depth += 1
            elif c in "]}":
                depth -= 1
            i += 1
        return depth <= 0 and q is None

    def quoted(self, s, i, no):
        q = s[i]
        i += 1
        out = []
        while i < len(s):
            c = s[i]
            if q == "'":
                if c == "'":
                    if i + 1 < len(s) and s[i + 1] == "'":
                        out.append("'")
                        i += 2
                        continue
                    return "".join(out), i + 1
                out.append(c)
                i += 1
                continue
            if c == "\\":
                if i + 1 >= len(s):
                    break
                e = s[i + 1]
                if e in _ESC:
                    out.append(_ESC[e])
                    i += 2
                    continue
                n = {"x": 2, "u": 4, "U": 8}.get(e)
                if n:
                    hexs = s[i + 2:i + 2 + n]
                    try:
                        out.append(chr(int(hexs, 16)))
                    except ValueError:
                        raise YamlError(f"第 {no} 行：错误的转义 \\{e}{hexs}")
                    i += 2 + n
                    continue
                raise YamlError(f"第 {no} 行：不认识的转义 \\{e}")
            if c == '"':
                return "".join(out), i + 1
            out.append(c)
            i += 1
        raise YamlError(f"第 {no} 行：引号没有闭合（跨行的引号字符串不支持，用 `|`）")

    def flow(self, s, i, no):
        i = self.ws(s, i)
        if i >= len(s):
            raise YamlError(f"第 {no} 行：缺值")
        c = s[i]
        if c == "[":
            out = []
            i = self.ws(s, i + 1)
            if i < len(s) and s[i] == "]":
                return out, i + 1
            while True:
                v, i = self.flow_item(s, i, no, in_map=False)
                out.append(v)
                i = self.ws(s, i)
                if i < len(s) and s[i] == ",":
                    i = self.ws(s, i + 1)
                    if i < len(s) and s[i] == "]":
                        return out, i + 1
                    continue
                if i < len(s) and s[i] == "]":
                    return out, i + 1
                raise YamlError(f"第 {no} 行：列表里缺逗号或 ]")
        if c == "{":
            out = {}
            i = self.ws(s, i + 1)
            if i < len(s) and s[i] == "}":
                return out, i + 1
            while True:
                if s[i] in "'\"":
                    k, i = self.quoted(s, i, no)
                else:
                    j = i
                    while j < len(s) and not (s[j] == ":" and (j + 1 == len(s) or s[j + 1] in " ,}")) and s[j] not in ",}":
                        j += 1
                    k = s[i:j].strip()
                    i = j
                i = self.ws(s, i)
                if i >= len(s) or s[i] != ":":
                    raise YamlError(f"第 {no} 行：表里的 `{k}` 后面缺 `:`")
                if k in out:
                    raise YamlError(f"第 {no} 行：键 `{k}` 重复")
                i = self.ws(s, i + 1)
                if i < len(s) and s[i] in ",}":
                    out[k] = None
                else:
                    out[k], i = self.flow_item(s, i, no, in_map=True)
                i = self.ws(s, i)
                if i < len(s) and s[i] == ",":
                    i = self.ws(s, i + 1)
                    if i < len(s) and s[i] == "}":
                        return out, i + 1
                    continue
                if i < len(s) and s[i] == "}":
                    return out, i + 1
                raise YamlError(f"第 {no} 行：表里缺逗号或 }}")
        return self.flow_item(s, i, no, in_map=False)

    def flow_item(self, s, i, no, in_map):
        i = self.ws(s, i)
        c = s[i] if i < len(s) else ""
        if c in "[{":
            return self.flow(s, i, no)
        if c in "'\"":
            return self.quoted(s, i, no)
        if c in "&*!":
            raise YamlError(f"第 {no} 行：不支持锚点、别名和标签")
        j = i
        while j < len(s) and s[j] not in ",]}":
            if not in_map and s[j] == ":" and j + 1 < len(s) and s[j + 1] == " ":
                raise YamlError(f"第 {no} 行：列表里的 `键: 值` 要写成 {{键: 值}}")
            j += 1
        return resolve(s[i:j].strip()), j

    @staticmethod
    def ws(s, i):
        while i < len(s) and s[i] in " \t":
            i += 1
        return i


def load(text):
    """Parse YAML text into dicts, lists and scalars. Raises YamlError with a line number."""
    return _Reader(text).parse()


# ================================================================ writer

_PLAIN_BAD_START = set("-?:,[]{}#&*!|>'\"%@`")


def _plain_ok(s, flow, portable=True):
    if not s or s != s.strip() or "\n" in s or "\r" in s or "\t" in s:
        return False
    if s[0] in _PLAIN_BAD_START:
        return False
    if ": " in s or " #" in s or s.endswith(":"):
        return False
    if flow and any(c in s for c in ",[]{}'\""):
        return False
    if any(ord(c) < 32 or c in "\x7f\x85  ﻿" for c in s):
        return False
    if not isinstance(resolve(s), str) or (portable and _YAML11.match(s)):
        return False
    return True


def scalar(v, flow=False):
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        if v != v:
            return ".nan"
        if v in (float("inf"), float("-inf")):
            return ".inf" if v > 0 else "-.inf"
        return repr(v)
    s = str(v)
    return s if _plain_ok(s, flow) else json.dumps(s, ensure_ascii=False)


# Number spellings a key must not take either (PyYAML or a 1.2 reader makes them non-strings): 0x1f, 0o17, 1e3, 1_0e3
_YAML11_EXTRA = re.compile(r"^[-+]?(0x[0-9a-fA-F_]+|0o[0-7_]+|[0-9][0-9_]*(\.[0-9_]*)?[eE][-+]?[0-9]+)$")
_KEY_WORDS = {"y", "n", "yes", "no", "on", "off", "true", "false", "null", "~"}   # YAML 1.1 bool/null spellings, any case


def key(k):
    """A mapping key. Plain unless it would not read back as the same string: besides what resolve() turns into a
    non-string, the words YAML 1.1 readers (PyYAML) take for a boolean or null (`yes`, `no`, `on`, `off`, `null`,
    `~`...) and their numbers (`012`, `0x1f`, `1_000`, `1e3`, `.inf`, `1:20`) and dates (`2024-01-01`) are quoted,
    so a state or property with such a name survives a round trip through other tools."""
    k = str(k)
    if k.lower() in _KEY_WORDS or _YAML11.match(k) or _YAML11_EXTRA.match(k):
        return json.dumps(k, ensure_ascii=False)
    return k if _plain_ok(k, True, portable=False) else json.dumps(k, ensure_ascii=False)


def _is_scalar(v):
    return not isinstance(v, (dict, list))


def flow_text(v):
    if isinstance(v, dict):
        if not v:
            return "{}"
        return "{" + ", ".join(f"{key(k)}: {flow_text(x)}" for k, x in v.items()) + "}"
    if isinstance(v, list):
        return "[" + ", ".join(flow_text(x) for x in v) + "]"
    if isinstance(v, str) and ("\n" in v):
        return json.dumps(v, ensure_ascii=False)
    return scalar(v, flow=True)


def _flowable(v):
    """Small enough to write on one line: scalars, or collections of scalars / flat collections."""
    if _is_scalar(v):
        return not (isinstance(v, str) and "\n" in v)
    items = v.values() if isinstance(v, dict) else v
    return all(_is_scalar(x) and not (isinstance(x, str) and "\n" in x) or
               (isinstance(x, list) and all(_is_scalar(y) for y in x)) for x in items)


def dump(doc, flow=None, comments=None, header=None, width=100, gap=None, plain=None):
    """Canonical YAML for `doc` (a dict).

    flow(path) -> True asks for a dict at `path` (a tuple of keys / list indexes) to be written
    on one line when it fits; lists of scalars are always written on one line when they fit.
    comments maps a path to a comment block written above that key. gap(path) -> True puts a
    blank line before the key at `path` (top-level keys always get one). plain(path) -> True writes the
    key at `path` unquoted even when it is a YAML 1.1 bool word: for field names fixed by a schema (the
    metamodel's `on`), which the schema's own reader takes as strings; user-chosen keys stay quoted.
    """
    flow = flow or (lambda p: False)
    comments = comments or {}
    gap = gap or (lambda p: False)
    plain = plain or (lambda p: False)
    out = []
    if header:
        out += ["# " + ln if ln else "#" for ln in header.rstrip("\n").split("\n")]

    def emit_block_str(prefix, s, ind):
        # `|` keeps the text verbatim; anything it cannot carry exactly goes in double quotes
        lines = s[:-1].split("\n") if s.endswith("\n") else s.split("\n")
        if s.endswith("\n\n") or not lines[0].strip() or lines[0][0] in " \t" or \
                any(ln[:1] == "\t" or ln.lstrip(" ")[:1] == "\t" or any(ord(c) < 32 and c != "\t" for c in ln)
                    for ln in lines):
            out.append(prefix + json.dumps(s, ensure_ascii=False))
            return
        out.append(prefix + ("|" if s.endswith("\n") else "|-"))
        for ln in lines:
            out.append((" " * (ind + 2) + ln) if ln else "")

    def emit(path, k, v, ind, first_prefix=None):
        """Write `k: v` at indentation `ind` (or `- k: v` when first_prefix is given)."""
        pad = first_prefix if first_prefix is not None else " " * ind
        kk = str(k) if plain(path) and _plain_ok(str(k), True, portable=False) else key(k)
        if path in comments:
            for ln in comments[path].rstrip("\n").split("\n"):
                out.append(" " * ind + ("# " + ln if ln else "#"))
        if isinstance(v, str) and "\n" in v:
            emit_block_str(f"{pad}{kk}: ", v, ind)
            return
        if _is_scalar(v):
            out.append(f"{pad}{kk}: {scalar(v)}")
            return
        if isinstance(v, list):
            one = flow_text(v)
            if (not v) or (all(_is_scalar(x) for x in v) and len(pad) + len(kk) + 2 + len(one) <= width):
                out.append(f"{pad}{kk}: {one}")
                return
            out.append(f"{pad}{kk}:")
            emit_list(path, v, ind + 2)
            return
        if not v:
            out.append(f"{pad}{kk}: {{}}")
            return
        if flow(path) and _flowable(v):
            one = flow_text(v)
            if len(pad) + len(kk) + 2 + len(one) <= width:
                out.append(f"{pad}{kk}: {one}")
                return
        out.append(f"{pad}{kk}:")
        emit_map(path, v, ind + 2)

    def emit_map(path, d, ind, first_prefix=None):
        for n, (k, v) in enumerate(d.items()):
            p = path + (k,)
            if n and gap(p):
                out.append("")
            emit(p, k, v, ind, first_prefix if n == 0 else None)

    def emit_list(path, lst, ind):
        for n, x in enumerate(lst):
            p = path + (n,)
            if isinstance(x, dict) and x:
                one = flow_text(x)
                if flow(p) and _flowable(x) and ind + 2 + len(one) <= width:
                    out.append(" " * ind + "- " + one)
                else:
                    emit_map(p, x, ind + 2, first_prefix=" " * ind + "- ")
            elif isinstance(x, list) and x:
                one = flow_text(x)
                out.append(" " * ind + "- " + one)
            elif isinstance(x, str) and "\n" in x:
                emit_block_str(" " * ind + "- ", x, ind)
            else:
                out.append(" " * ind + "- " + (flow_text(x) if isinstance(x, (dict, list)) else scalar(x)))

    for n, (k, v) in enumerate(doc.items()):
        if out:
            out.append("")
        emit((k,), k, v, 0)
    return "\n".join(out).rstrip() + "\n"
