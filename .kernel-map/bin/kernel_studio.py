#!/usr/bin/env python3
"""内核工作台：在浏览器里查看、编辑、维护内核（kernel.yaml）。

A local web workbench for the kernel. It shows the model as diagrams (module boundaries,
data model, state machines, the web of references around any element, decisions), and
every element as a form generated from the metamodel itself: click, edit, see the
metamodel's verdict immediately, save. Saving writes the kernel file in canonical form and
regenerates KERNEL.md.

Usage:
  python3 kernel_studio.py [--root DIR] [--host 127.0.0.1] [--port 8765] [--no-browser] [--readonly]

By default it serves on 127.0.0.1 only. Every API call carries a per-run token that is
embedded in the page, so other web pages cannot drive it. With --host set to an address
other machines can reach (a LAN IP, 0.0.0.0), the page itself also needs the token: open
the full address printed at start (…/?token=…) once; the browser keeps it in a cookie, and
the token is remembered in ~/.config/kernel-map/studio-token, so the plain address keeps
working across restarts (delete that file to change the token; --readonly keeps its own
file, studio-token-readonly, so a link shared for viewing never opens a writable studio). --no-token drops that
gate on a network you fully trust: anyone who can reach the address can then edit the
kernel. The connection is plain HTTP either way (an SSH tunnel to a loopback studio is the
safe alternative). The workbench is a tool for the human who owns the
kernel; coding agents are kept away from the kernel file by guard_kernel.py.

Standard library only; keep it next to kernel_model.py, kernel_yaml.py and studio.html.
"""
import argparse
import copy
import errno
import http.server
import ipaddress
import json
import os
import re
import secrets
import socket
import socketserver
import sys
import threading
import webbrowser
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import kernel_model as km  # noqa: E402

MAX_BODY = 8 * 1024 * 1024


class Target:
    """One kernel the studio serves: the repo root (a single kernel, or the map) or one system's directory.
    It owns what must not be shared between targets: the directory, the spec path, the file hash, the save lock."""

    def __init__(self, studio, root, sid=None):
        self.studio = studio
        self.root = os.path.realpath(root)
        self.sid = sid
        self.lock = threading.Lock()

    @property
    def readonly(self):
        return self.studio.readonly

    # ------------------------------------------------ the kernel file
    def locate(self):
        """(relative spec path, exists). Missing: kernel.yaml, to be created on first save."""
        found = km.spec_candidates(self.root) if os.path.isdir(self.root) else []
        if found:
            return found[0], True
        return km.SPEC_FILE, False

    @staticmethod
    def map_like(data):
        """Data of the repo root that is (still) a map: a `systems` table, even an emptied one."""
        return isinstance(data, dict) and isinstance(data.get("systems"), dict)

    def is_map(self):
        """The repo root holds a map (kernel.yaml with a `systems` section)."""
        if self.sid is not None:
            return False
        try:
            src, exists = self.locate()
            if not exists or km.spec_format(src) != "yaml":
                return False
            with open(os.path.join(self.root, src), encoding="utf-8") as f:
                data = km.parse_spec_text(f.read(), src)
            return km.is_map(data)
        except Exception:
            return False

    def name(self):
        return self.sid or os.path.basename(self.root)

    def blank(self):
        return {"metamodel": km.METAMODEL, "kernel": {"name": self.name(), "purpose": "", "status": "draft"}}

    def state(self):
        try:
            src, exists = self.locate()
        except km.ModelError as e:
            return {"error": str(e)}
        path = os.path.join(self.root, src)
        message, blank = None, False
        if exists:
            with open(path, encoding="utf-8") as f:
                blank = km.blank_text(f.read())
        if blank:
            data = self.blank()
            message = f"{src} 是空的：这是一个空白内核，保存时写入 {src}。"
        elif exists:
            try:
                data, _src, legacy = km.read_spec(self.root, path)
            except km.ModelError as e:
                return {"error": str(e), "src": src}
            if legacy:
                return {"error": f"{src} 是旧格式的检查规格（没有 metamodel = {km.METAMODEL}），不能在工作台里编辑。"
                                 "先按 SKILL.md 的模式 B 生成按元模型填写的内核。", "src": src}
        else:
            data = self.blank()
            message = f"还没有内核文件：这是一个空白内核，第一次保存时会创建 {src}。"
        out = {"src": src, "format": km.spec_format(src), "exists": exists, "data": data,
               "hash": km.file_hash(path), "readonly": self.readonly, "project": os.path.basename(self.root),
               "message": message, "analysis": self.analyze(data, src), "meta": km.metamodel_json()}
        if self.sid:
            out["system"] = self.sid
        if exists and not blank and km.is_map(data):
            out["map"] = True
        return out

    def analyze(self, data, src=None):
        src = src or self.locate()[0]
        if self.sid is None and self.map_like(data):
            return self.studio.map_analysis(data)
        M = km.Model(copy.deepcopy(data) if isinstance(data, dict) else {}, src)
        try:
            findings = km.validate(M)
        except Exception as e:   # a half-typed model must not take the workbench down
            findings = [km.find("错误", "M0 无法校验", "kernel", f"校验时出错：{type(e).__name__}: {e}")]
        try:
            dims = {k: {"status": st, "detail": det, "carriers": els, "na": na}
                    for k, (st, det, els, na) in M.dimension_status().items()}
        except Exception:
            dims = {}
        try:
            refs = km.references(M)
        except Exception:
            refs = []
        ports = {}
        for did in M.of["dependency"]:
            try:
                ports[did] = sorted(km.port_modules(M, did))
            except Exception:
                ports[did] = []
        guards = {}
        for rid in M.of["rule"]:
            try:
                g = km.invariant_guard(M, rid)
            except Exception:
                g = None
            if g:
                guards[rid] = g
        try:
            flow = km.flow_graph(M)
        except Exception:
            flow = {"lanes": [], "nodes": [], "edges": [], "scenarios": []}
        try:
            context = km.context_graph(M)
        except Exception:
            context = {"roles": [], "modules": [], "outside": [], "edges": []}
        counts = {lv: sum(1 for f in findings if f["level"] == lv) for lv in ("错误", "缺口", "提示")}
        return {"findings": findings, "dims": dims, "refs": refs, "ports": ports, "counts": counts, "guards": guards,
                "flow": flow, "context": context,
                "kernel_paths": M.kernel_paths(), "kernel_test_only_paths": M.acceptance_test_only_paths(),
                "open": M.open_decisions()}

    def preview(self, data):
        src = self.locate()[0]
        text = km.dump_spec(data, src)
        if self.sid is None and self.map_like(data):
            an = self.studio.map_analysis(data)
            errors = an["counts"]["错误"]
            view = None
            if not errors:
                view = km.render_map(km.SystemMap(self.root, copy.deepcopy(data), src))
            return {"src": src, "text": text, "view": view, "errors": errors}
        M = km.Model(copy.deepcopy(data), src)
        errors = [f for f in km.validate(M) if f["level"] == "错误"]
        view = None if errors else km.render_view(km.Model(copy.deepcopy(data), src))
        return {"src": src, "text": text, "view": view, "errors": len(errors)}

    def save(self, data, base_hash, force=False):
        if self.readonly:
            return 403, {"error": "工作台以只读方式启动"}
        if not isinstance(data, dict):
            return 400, {"error": "数据应是一张表"}
        with self.lock:
            src, _exists = self.locate()
            if self.sid is None and self.map_like(data):
                if not data["systems"]:
                    return 400, {"error": "地图里至少要留一个系统：删掉最后一个系统后，它就不再是地图了。"
                                          "想改回单个内核，直接编辑 kernel.yaml，去掉 systems 一节。"}
                return self.save_map(data, base_hash, force, src)
            path = os.path.join(self.root, src)
            disk = km.file_hash(path)
            if disk != (base_hash or "") and not force:
                st = self.state()
                return 409, {"error": f"{src} 在你打开之后被别处改过（git、编辑器或别的会话）。", "disk": st}
            os.makedirs(self.root, exist_ok=True)
            new_hash = km.write_spec(path, data)
            M = km.Model(copy.deepcopy(data), src)
            errors = [f for f in km.validate(M) if f["level"] == "错误"]
            view = None
            if not errors:
                view = os.path.join(os.path.dirname(path), km.VIEW_FILE)
                self.write_view(view, km.render_view(km.Model(copy.deepcopy(data), src)))
            with open(path, encoding="utf-8") as f:
                saved = km.parse_spec_text(f.read(), path)
        return 200, {"hash": new_hash, "src": src, "data": saved, "analysis": self.analyze(saved, src),
                     "view": os.path.relpath(view, self.root) if view else None, "errors": len(errors)}

    @staticmethod
    def write_view(view, text):
        tmp = f"{view}.{os.getpid()}.tmp"        # tmp + replace: a crash never leaves half a KERNEL.md
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, view)

    def save_map(self, data, base_hash, force, src):
        """The map: root kernel.yaml in canonical form, plus KERNEL.md from km.render_map."""
        path = os.path.join(self.root, src)
        if km.file_hash(path) != (base_hash or "") and not force:
            return 409, {"error": f"{src} 在你打开之后被别处改过（git、编辑器或别的会话）。", "disk": self.state()}
        new_hash = km.write_spec(path, data)
        with open(path, encoding="utf-8") as f:
            saved = km.parse_spec_text(f.read(), path)
        an = self.analyze(saved, src)
        errors = an["counts"]["错误"]
        SM = None if errors else km.load_map(self.root)      # like save(): a map with errors never rewrites KERNEL.md
        if SM is not None:
            self.write_view(os.path.join(self.root, km.VIEW_FILE), km.render_map(SM))
        return 200, {"hash": new_hash, "src": src, "data": saved, "analysis": an,
                     "view": km.VIEW_FILE if SM is not None else None, "errors": errors}

    # ------------------------------------------------ code side
    def safe(self, rel):
        full = os.path.realpath(os.path.join(self.root, rel))
        if full != self.root and not full.startswith(self.root + os.sep):
            return None
        return full

    def model_now(self, data=None):
        if isinstance(data, dict):
            return km.Model(copy.deepcopy(data))
        try:
            return km.Model(km.read_spec(self.root)[0])
        except Exception:
            return km.Model({})

    def anchors(self, refs, data=None):
        """Do the anchors exist? An object or value id (in enforced_by) is checked through the element's own anchor.
        The kernel is `data` when the page sends its unsaved edits, else the saved file."""
        if self.is_map():
            return {}
        M = self.model_now(data)
        out = {}
        for ref in refs[:500]:
            if not isinstance(ref, str) or not ref.strip():
                continue
            target = km.enforcer_target(M, ref)
            if target[0] == "element":      # an object or value id in enforced_by: the element's own anchor is the file
                if not target[3]:
                    out[ref] = {"exists": False, "line": 0, "why": f"{target[2]} 没有写 anchor"}
                    continue
                path, sym = target[3], km.anchor_symbol(target[4])
            else:
                path, sym = km.norm_path(ref.partition("::")[0]), ref.partition("::")[2]
            full = self.safe(path)
            if full is None:
                out[ref] = {"exists": False, "line": 0, "why": "路径在仓库之外"}
                continue
            if os.path.isdir(full):
                out[ref] = {"exists": True, "line": 0, "dir": True}
                continue
            if not os.path.isfile(full):
                out[ref] = {"exists": False, "line": 0, "why": "文件不存在"}
                continue
            line = 0
            if sym:
                line = find_symbol(full, sym)
                if not line:
                    out[ref] = {"exists": False, "line": 0, "why": f"文件里找不到 {sym}"}
                    continue
            out[ref] = {"exists": True, "line": line}
        return out

    def code(self, ref, data=None):
        ref = ref or ""
        if ref and "::" not in ref and ":" not in ref:       # an object / value id (enforced_by): open its own anchor
            try:
                M = km.Model(copy.deepcopy(data)) if isinstance(data, dict) else km.Model(km.read_spec(self.root)[0])
                t = km.enforcer_target(M, ref)
                if t[0] == "element":
                    if not t[4]:
                        return 404, {"error": f"{t[2]} 没有写 anchor"}
                    ref = t[4]
            except Exception:
                pass
        path, _, sym = ref.partition("::")
        at = 0
        m = re.match(r"^(.*?):(\d+)$", path) if not sym else None
        if m:  # evidence form path:line
            path, at = m.group(1), int(m.group(2))
        full = self.safe(path)
        if full is None or not os.path.isfile(full):
            return 404, {"error": "找不到文件"}
        try:
            with open(full, encoding="utf-8", errors="replace") as f:
                lines = f.read().split("\n")
        except OSError as e:
            return 404, {"error": str(e)}
        line = find_symbol(full, sym) if sym else (at or 1)
        start = max(1, (line or 1) - 6)
        return 200, {"path": path, "line": line, "start": start, "lines": lines[start - 1:start + 29],
                     "total": len(lines), "symbol": sym or None}

    def check(self):
        """The alignment check on the saved kernel (not the unsaved edits)."""
        try:
            import check_alignment as ca
        except Exception as e:
            return {"error": f"找不到 check_alignment.py：{e}"}
        try:
            SM = ca.load_system_map(self.root) if self.sid is None else None
            if SM is not None:          # a map: every system, the imports between them, the map's own view
                fs = ca.map_check(SM, base=None, commands=False)
                return {"aligned": ca.verdict(fs, False), "src": SM.src, "findings": fs,
                        "systems": {sid: s["path"] for sid, s in SM.systems.items()}}
            spec, src, model = ca.load_spec(self.root)
        except ca.SpecError as e:
            return {"error": str(e)}
        ctx = ca.Ctx(self.root, spec, model)
        fs = ca.full_check(ctx, base=None, commands=False)
        return {"aligned": ca.verdict(fs, False), "src": src, "findings": fs}


class Studio:
    def __init__(self, root, readonly=False, public=False, token=None, open_page=False, names=()):
        self.root = os.path.realpath(root)
        self.readonly = readonly
        self.public = public          # reachable from other machines: the page needs the token too
        self.open_page = open_page    # --no-token: the page is open, only the Host header is checked
        self.names = {n.lower() for n in names if n}   # host names (besides IP literals) accepted then
        self.remembered = bool(token)
        self.token = token or secrets.token_urlsafe(18)
        self.cookie = "kernel_studio"
        self.targets = {}
        self.targets_lock = threading.Lock()
        self.root_target = self.target(None)

    # ------------------------------------------------ targets: the root, or one system of a map
    def target(self, sid=None):
        """The Target for `sid` (a system id of the map at the root), or the root itself. KeyError: unknown system.
        The client only ever names a system id; the directory comes from the map."""
        if sid in (None, ""):
            key, root = None, self.root
        else:
            SM = self.load_map()
            if SM is None or not isinstance(sid, str) or sid not in SM.systems:
                raise KeyError(sid)
            key = sid
            root = os.path.realpath(SM.kernel_root(sid))
            if root != self.root and not root.startswith(self.root + os.sep):
                raise KeyError(sid)
        with self.targets_lock:
            t = self.targets.get(key)
            if t is None or t.root != root:
                t = self.targets[key] = Target(self, root, key)
            return t

    def load_map(self):
        try:
            return km.load_map(self.root)
        except Exception:
            return None

    def map_analysis(self, data):
        """Analysis of a map's (maybe unsaved) data, in the shape of a kernel's analysis: the map file's own findings
        (header, systems table, decisions) plus the S rules over the systems on disk."""
        src = self.root_target.locate()[0]
        data = copy.deepcopy(data)
        findings, open_q = [], []
        try:
            open_q = km.Model(copy.deepcopy(data), src).open_decisions()
        except Exception:
            pass
        kp, ktp = [], []
        try:
            sm = km.SystemMap(self.root, data, src)
            findings += sm.validate()      # the map file's own rules and the S rules
            kp, ktp = sm.kernel_paths(), sm.acceptance_test_only_paths()
        except Exception as e:
            findings.append(km.find("错误", "M0 无法校验", "systems", f"校验时出错：{type(e).__name__}: {e}"))
        if not data.get("systems"):
            findings.append(km.find("错误", "M3 缺必填字段", "systems", "地图里至少要有一个系统",
                                    "删掉最后一个系统，它就不再是地图；想改回单个内核，去掉 systems 一节"))
        counts = {lv: sum(1 for f in findings if f["level"] == lv) for lv in ("错误", "缺口", "提示")}
        return {"findings": findings, "dims": {}, "refs": [], "ports": {}, "counts": counts, "guards": {},
                "flow": {"lanes": [], "nodes": [], "edges": [], "scenarios": []},
                "context": {"roles": [], "modules": [], "outside": [], "edges": []},
                "kernel_paths": kp, "kernel_test_only_paths": ktp, "open": open_q}

    def dirs(self, limit=300):
        """Directories to offer for a system's path: two levels under the root, no hidden or vendored ones."""
        out = []
        skip = {"node_modules", "__pycache__", "venv", "dist", "build", "target"}
        try:
            for a in sorted(os.scandir(self.root), key=lambda e: e.name):
                if not a.is_dir(follow_symlinks=False) or a.name.startswith(".") or a.name in skip:
                    continue
                out.append(a.name)
                for b in sorted(os.scandir(a.path), key=lambda e: e.name):
                    if b.is_dir(follow_symlinks=False) and not b.name.startswith(".") and b.name not in skip:
                        out.append(f"{a.name}/{b.name}")
                    if len(out) >= limit:
                        return out
        except OSError:
            pass
        return out

    def map_info(self):
        """GET /api/map: the systems with their counts, the cross-system edges, the map's findings, the contracts."""
        SM = self.load_map()
        if SM is None:
            return {"map": False}
        systems, contracts = [], {}
        for sid, s in SM.systems.items():
            try:
                counts = SM.counts(sid)
            except Exception:
                counts = {"错误": 0, "缺口": 0, "提示": 0, "elements": 0}
            systems.append({"id": sid, "path": s.get("path"), "def": s.get("def"), "owner": s.get("owner"),
                            "exports": s.get("exports") or [], "counts": counts})
            try:
                M = SM.model(sid)
                contracts[sid] = [{"id": cid, "kind": c.get("kind"), "direction": c.get("direction")}
                                  for cid, c in M.of["contract"].items()] if M is not None else []
            except Exception:
                contracts[sid] = []
        try:
            findings = list(SM.validate())
        except Exception as e:
            findings = [km.find("错误", "M0 无法校验", "systems", f"校验时出错：{type(e).__name__}: {e}")]
        try:
            edges = SM.edges()
        except Exception:
            edges = []
        return {"map": True, "systems": systems, "edges": edges, "findings": findings, "contracts": contracts,
                "dirs": self.dirs(), "readonly": self.readonly}

    # ------------------------------------------------ the root target, as before
    def locate(self):
        return self.root_target.locate()

    def state(self):
        return self.root_target.state()

    def analyze(self, data, src=None):
        return self.root_target.analyze(data, src)

    def preview(self, data):
        return self.root_target.preview(data)

    def save(self, data, base_hash, force=False):
        return self.root_target.save(data, base_hash, force)

    def safe(self, rel):
        return self.root_target.safe(rel)

    def anchors(self, refs, data=None):
        return self.root_target.anchors(refs, data)

    def code(self, ref, data=None):
        return self.root_target.code(ref, data)

    def check(self):
        return self.root_target.check()


def find_symbol(full, sym):
    rx = re.compile(r"(?<![\w$])" + re.escape(sym) + r"(?![\w$])")
    try:
        with open(full, encoding="utf-8", errors="replace") as f:
            for i, ln in enumerate(f, 1):
                if rx.search(ln):
                    return i
    except OSError:
        pass
    return 0


class Handler(http.server.BaseHTTPRequestHandler):
    studio = None
    server_version = "kernel-studio"

    def log_message(self, fmt, *args):   # quiet
        pass

    def req_host(self):
        h = (self.headers.get("Host") or "").strip()
        if h.startswith("["):
            return h[1:h.find("]")].lower() if "]" in h else ""
        return h.rsplit(":", 1)[0].lower() if h.count(":") == 1 else h.lower()

    def host_ok(self):
        """Against DNS rebinding: a page from another site must not reach the studio under its own name."""
        S, host = self.studio, self.req_host()
        if not S.public:
            return host in ("127.0.0.1", "localhost", "::1")
        if not S.open_page:      # every request is token-gated instead (see page_ok)
            return True
        try:
            ipaddress.ip_address(host)
            return True          # an address typed by hand cannot be a rebinding attack
        except ValueError:
            return host in S.names

    def cookie_token(self):
        for part in (self.headers.get("Cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == self.studio.cookie:
                return v
        return ""

    def page_ok(self, query):
        """On loopback the page is open; reachable from other machines it needs the token."""
        if not self.studio.public or self.studio.open_page:
            return True, False
        given = (parse_qs(query).get("token") or [""])[0]
        if given and secrets.compare_digest(given, self.studio.token):
            return True, True     # remember it in a cookie
        return secrets.compare_digest(self.cookie_token(), self.studio.token), False

    def send(self, code, obj, ctype="application/json; charset=utf-8", headers=()):
        body = obj if isinstance(obj, bytes) else json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "SAMEORIGIN")                 # the same-origin /guide iframe still works
        self.send_header("Content-Security-Policy", "frame-ancestors 'self'")
        self.end_headers()
        self.wfile.write(body)

    def authorized(self):
        return secrets.compare_digest(self.headers.get("X-Kernel-Studio", ""), self.studio.token)

    def do_GET(self):
        if not self.host_ok():
            msg = "<!doctype html><meta charset=utf-8><title>内核工作台</title>" \
                  "<p>这个地址不能打开工作台：请用这台机器的 IP 或本机名访问。</p>"
            return self.send(403, msg.encode("utf-8"), "text/html; charset=utf-8")
        url = urlparse(self.path)
        path = url.path
        if path in ("/", "/index.html", "/guide"):
            ok, remember = self.page_ok(url.query)
            if not ok:
                msg = "<!doctype html><meta charset=utf-8><title>内核工作台</title>" \
                      "<p>需要访问令牌：用启动工作台时终端打印的完整地址打开一次（带 <code>?token=…</code>），" \
                      "之后这个浏览器就记住了。</p>"
                return self.send(403, msg.encode("utf-8"), "text/html; charset=utf-8")
            with open(os.path.join(HERE, "studio_guide.html" if path == "/guide" else "studio.html"), encoding="utf-8") as f:
                html = f.read().replace("__KERNEL_STUDIO_TOKEN__", self.studio.token)
            keep = "; Max-Age=31536000" if self.studio.remembered else ""
            extra = [("Set-Cookie", f"{self.studio.cookie}={self.studio.token}; Path=/; HttpOnly; SameSite=Strict{keep}")] \
                if remember else []
            return self.send(200, html.encode("utf-8"), "text/html; charset=utf-8", extra)
        if not path.startswith("/api/"):
            return self.send(404, {"error": "not found"})
        if not self.authorized():
            return self.send(403, {"error": "token"})
        q = parse_qs(url.query)
        if path == "/api/map":
            return self.send(200, self.studio.map_info())
        try:
            T = self.studio.target((q.get("system") or [None])[0])
        except KeyError:
            return self.send(404, {"error": "没有这个系统"})
        if path == "/api/state":
            return self.send(200, T.state())
        if path == "/api/hash":
            try:
                src, _ = T.locate()
            except km.ModelError as e:
                return self.send(200, {"error": str(e)})
            return self.send(200, {"src": src, "hash": km.file_hash(os.path.join(T.root, src))})
        return self.send(404, {"error": "not found"})

    def do_POST(self):
        if not self.host_ok() or not self.authorized():
            return self.send(403, {"error": "forbidden"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self.send(400, {"error": "bad length"})
        if n < 0:
            return self.send(400, {"error": "bad length"})
        if n > MAX_BODY:
            return self.send(413, {"error": "too large"})
        try:
            req = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return self.send(400, {"error": "bad json"})
        if not isinstance(req, dict):
            return self.send(400, {"error": "bad json"})
        path = urlparse(self.path).path
        sid = req.get("system")
        if sid is not None and not isinstance(sid, str):
            return self.send(400, {"error": "system 应是系统 id"})
        try:
            S = self.studio.target(sid)
        except KeyError:
            return self.send(404, {"error": "没有这个系统"})
        try:
            if path == "/api/analyze":
                return self.send(200, S.analyze(req.get("data") or {}))
            if path == "/api/preview":
                return self.send(200, S.preview(req.get("data") or {}))
            if path == "/api/save":
                code, out = S.save(req.get("data"), req.get("hash"), bool(req.get("force")))
                return self.send(code, out)
            if path == "/api/rename":
                data = req.get("data") or {}
                if req.get("member"):
                    data = km.rename_member(data, req["kind"], req["id"], req["member"], req["old"], req["new"])
                else:
                    data = km.rename(data, req["kind"], req["old"], req["new"])
                return self.send(200, {"data": data})
            if path == "/api/delete":      # pure: the new data and what changed; nothing is written
                data = req.get("data")
                if not isinstance(data, dict) or not isinstance(req.get("kind"), str) or not isinstance(req.get("id"), str):
                    return self.send(400, {"error": "需要 data、kind、id"})
                prop = req.get("prop")
                if prop is not None and not isinstance(prop, str):
                    return self.send(400, {"error": "prop 应是属性名"})
                data, changes = km.strip_references(data, req["kind"], req["id"], prop)
                return self.send(200, {"data": data, "changes": changes, "analysis": S.analyze(data)})
            if path == "/api/anchors":
                return self.send(200, S.anchors(req.get("refs") or [], req.get("data")))
            if path == "/api/code":
                code, out = S.code(req.get("ref"), req.get("data"))
                return self.send(code, out)
            if path == "/api/check":
                return self.send(200, S.check())
        except km.ModelError as e:
            return self.send(400, {"error": str(e)})
        except Exception as e:
            return self.send(500, {"error": f"{type(e).__name__}: {e}"})
        return self.send(404, {"error": "not found"})


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class Server6(Server):
    address_family = socket.AF_INET6


WILDCARD = ("0.0.0.0", "::", "")


def is_loopback(host):
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def token_file(readonly=False):
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")
    return os.path.join(base, "kernel-map", "studio-token-readonly" if readonly else "studio-token")


def remembered_token(readonly=False):
    """(token, file): the token kept across restarts; (None, None) when it can't be kept. A read-only studio has
    its own token file: the link shared for viewing must not be the token of a writable studio."""
    path = token_file(readonly)
    try:
        with open(path, encoding="ascii") as f:
            tok = f.read().strip()
        if re.fullmatch(r"[A-Za-z0-9_-]{16,128}", tok):
            return tok, path
    except (OSError, UnicodeDecodeError):
        pass
    tok = secrets.token_urlsafe(18)
    try:
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="ascii") as f:
            f.write(tok + "\n")
        return tok, path
    except OSError:
        return None, None


def url_host(host):
    """The host part to print in a URL."""
    if host in WILDCARD:
        host = socket.gethostname() or "127.0.0.1"
    return f"[{host}]" if ":" in host else host


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", help="项目根目录（默认：向上找内核文件或 .git）")
    ap.add_argument("--host", default="127.0.0.1",
                    help="监听地址（默认 127.0.0.1，只有本机能打开）。设成局域网地址或 0.0.0.0 让别的机器访问，"
                         "这时第一次打开要用打印出的带令牌地址，之后浏览器和本机都记住令牌")
    ap.add_argument("--no-token", action="store_true",
                    help="配合 --host：打开页面不要令牌。只在完全可信的网络里用，能连到这台机器的人都能改内核")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--readonly", action="store_true", help="只看不改")
    args = ap.parse_args()
    root = os.path.abspath(args.root) if args.root else km.find_root(os.getcwd())
    host = args.host.strip().strip("[]")
    public = not is_loopback(host)
    open_page = public and args.no_token
    token, tfile = remembered_token(args.readonly) if public and not open_page else (None, None)
    names = {"localhost", host, socket.gethostname(), socket.getfqdn()}
    Handler.studio = Studio(root, args.readonly, public, token, open_page, names)
    cls = Server6 if ":" in host else Server
    busy = {errno.EADDRINUSE, errno.EACCES, getattr(errno, "WSAEADDRINUSE", -1), getattr(errno, "WSAEACCES", -1)}
    srv = None
    for port in [args.port] + list(range(args.port + 1, args.port + 20)) + [0]:
        try:
            srv = cls((host, port), Handler)
            break
        except OSError as e:
            if e.errno in busy:
                continue
            sys.exit(f"无法监听 {host}:{port}：{e}（这台机器上有这个地址吗？）")
    if srv is None:
        sys.exit("没有可用端口")
    port = srv.server_address[1]
    Handler.studio.cookie = f"kernel_studio_{port}"     # one cookie per studio on the same host
    plain = f"http://{url_host(host)}:{port}/"
    url = plain + (f"?token={Handler.studio.token}" if public and not open_page else "")
    try:
        src, exists = Handler.studio.locate()
        what = src if exists else f"{src}（尚不存在，保存时创建）"
    except km.ModelError as e:
        what = f"（{e}）"
    print(f"内核工作台：{url}\n项目：{root}\n内核：{what}", flush=True)
    if public:
        where = "这台机器的任一地址" if host in WILDCARD else f" {host}"
        can = "查看" if args.readonly else "查看、修改"
        if open_page:
            print(f"监听在{where}，不要令牌：能连到这台机器的人都能{can}内核。连接是明文 HTTP。", flush=True)
        else:
            print(f"监听在{where}：拿到这个带令牌的地址的人都能{can}内核。连接是明文 HTTP，只在可信网络里用。", flush=True)
            if tfile:
                print(f"第一次用上面的地址打开，之后这个浏览器直接开 {plain} 就行。"
                      f"令牌记在 {tfile}，重启不变；删掉这个文件就换新令牌。", flush=True)
            else:
                print("令牌没法记到本机（写不了配置目录），每次启动都换。", flush=True)
    print("按 Ctrl+C 停止。", flush=True)
    if not args.no_browser:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
