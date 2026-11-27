#!/usr/bin/env python3
"""Actual fresh-instance browser acceptance: pure stdlib + installed google-chrome.

Import only resolves its own code paths: no runtime-input/preview-state I/O,
network, services, browser or coding CLI. Run ONLY after Lead live-ready:

    python3 -B scripts/dev/fresh-browser.py --live-ready

Design constraints (docs/implementation/fresh-deployment-handoff.md §2/§8):
  - Pure standard library. Playwright is NOT available for the fresh draft; the
    installed google-chrome is driven over the Chrome DevTools protocol through
    a minimal RFC6455 websocket client implemented below.
  - Every browser request is forced through a local origin-allowlist proxy
    (chrome --proxy-server + `<-loopback>`); the protected GUI origin
    (10.147.18.50:3080) and every non-allowlisted origin are refused at the
    connection level, and refused attempts stay visible in the report.
  - Offline fixture evidence is never public HTTPS acceptance; no agent CLI is invoked. The
    old preview / existing GUI / existing Coder lab are never touched.
  - The loopback offline-protocol-fixture authorization seam (the only
    source-grounded path for a plain-http real model endpoint,
    model-session.mjs:59-60) is development-only: --allow-loopback-fixture must opt in and
    the run is explicitly labelled model_endpoint_class=loopback-offline-fixture
    with a scope note; refusals are kept for a non-fixture kind, a missing
    kind, a disabled file or a non-loopback baseURL.
  - Failure keeps the scene: artifacts, screenshots, chrome profile and logs
    are never cleaned on failure; no token/cookie/login URL is ever printed.
"""
from __future__ import annotations

import argparse
import base64
import collections
import hashlib
import http.client
import json
import os
import re
import secrets
import select
import shutil
import socket
import sqlite3
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parent))
from fresh_browser_common import (Ledger, Sanitizer, acceptance_result, checked_origin, connect_decision,  # noqa: E402
                                  endpoint_class, endpoint_class_note, origin_of, proxy_decision,
                                  require, require_endpoint_consistency, safe_relative,
                                  single_line_python, terminal_nonce, terminal_program,
                                  validate_credential_vault, validate_endpoint_authorization,
                                  validate_live_model_route, validate_model_preflight,
                                  configuration_digest, validate_model_request, validate_model_snapshot,
                                  validate_ready, validate_transport)

REPO = Path(__file__).resolve().parents[2]
FRESH = REPO / '.preview/agent-studio-fresh'
OUT = REPO / 'artifacts/deployment-fresh/browser'
WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
INTERESTING_PREFIXES = ('/api/', '/agent-studio-rpc/', '/sidebar/')


def read_json(path):
    require(not path.is_symlink(), 'SYMLINK_REFUSED_' + path.name)
    return json.loads(path.read_text())


def load_inputs(root, out, live_ready, fresh_root=None, coder_manifest=None, out_scope=None):
    """Validate the fresh-instance contract (handoff §4) before any browser I/O."""
    require(live_ready, 'WAIT_FOR_LEAD_LIVE_READY')
    fresh_root = FRESH if fresh_root is None else Path(fresh_root)
    out_scope = OUT if out_scope is None else Path(out_scope)
    coder_manifest = (fresh_root / 'coder/manifest.json') if coder_manifest is None else Path(coder_manifest)
    root = Path(root)
    out = Path(out)
    require(root.resolve() == (fresh_root / 'dsh').resolve() and not root.is_symlink(), 'ONLY_FRESH_DSH_ROOT')
    require(out.resolve().is_relative_to(out_scope) and not out.is_symlink(), 'ONLY_BROWSER_ARTIFACT_SCOPE')
    require(out.resolve() != out_scope, 'USE_NEW_ARTIFACT_RUN_DIRECTORY')
    ready = read_json(root / 'ready.json')
    validate_ready(ready, root)               # live ready.json == source schema (index.mjs)
    origin = checked_origin(ready['origin'])  # the DSH origin is read from ready.json, never guessed
    login_file = Path(ready['auth_file'])     # handoff §4: auth_file -> login.url, not login-url.txt
    require(login_file.is_file() and not login_file.is_symlink(), 'LOGIN_URL_FILE_NOT_READY')
    require((login_file.stat().st_mode & 0o077) == 0, 'LOGIN_URL_FILE_MODE')
    vault_file = root / 'model-credentials.json'
    require(vault_file.is_file() and not vault_file.is_symlink(), 'CREDENTIAL_VAULT_NOT_READY')
    require((vault_file.stat().st_mode & 0o077) == 0, 'CREDENTIAL_VAULT_MODE')
    vault_references = validate_credential_vault(read_json(vault_file))
    validate_transport(read_json(root / 'coder-transport.json'), coder_manifest)
    coder = read_json(coder_manifest)
    coder_origin = checked_origin(coder['origin'])
    fixture_file = root / 'offline-model-fixture.json'
    authorization = None
    try:
        fixture_file.lstat()
        present = True
    except FileNotFoundError:
        present = False
    require(not present or not fixture_file.is_symlink(), 'SYMLINK_REFUSED_offline-model-fixture.json')
    if present:
        # A provisioned loopback fixture seam is validated, not blanket-refused:
        # it is the only source-grounded admission path for the mandated
        # plain-http real model endpoint (scripts/dev/fresh-model.mjs).
        authorization = validate_endpoint_authorization(read_json(fixture_file))
    model_state = None
    state_file = root / 'fresh-model-state.json'
    if state_file.exists():
        model_state = read_json(state_file)
    return {'coder': coder, 'ready': ready, 'origin': origin, 'coder_origin': coder_origin,
            'login_file': login_file, 'authorization': authorization,
            'model_state': model_state, 'vault_references': vault_references}


# --------------------------------------------------------------------------- #
# Minimal RFC6455 websocket client (client frames MUST be masked).             #
# --------------------------------------------------------------------------- #

class WebSocket:
    def __init__(self, url, sock=None):
        parsed = urlsplit(url)
        require(parsed.scheme == 'ws' and parsed.hostname is not None, 'DEVTOOLS_URL_INVALID')
        port = parsed.port or 80
        # An injected socket is only for offline framing tests; production dials.
        self._socket = sock or socket.create_connection((parsed.hostname, port), timeout=10)
        key = base64.b64encode(secrets.token_bytes(16)).decode()
        path = parsed.path or '/'
        if parsed.query:
            path += '?' + parsed.query
        handshake = ('GET %s HTTP/1.1\r\nHost: %s:%d\r\nUpgrade: websocket\r\n'
                     'Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n'
                     % (path, parsed.hostname, port, key))
        self._socket.sendall(handshake.encode())
        head = self._read_http_head()
        require(head.split('\r\n', 1)[0].find(' 101 ') >= 0, 'DEVTOOLS_HANDSHAKE_REJECTED')
        expected = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
        require(expected.lower() in head.lower(), 'DEVTOOLS_HANDSHAKE_KEY_MISMATCH')
        self._buffer = b''
        self._send_lock = threading.Lock()
        self._frag_opcode = None
        self._frag = None
        self.closed = None

    def _read_http_head(self):
        data = b''
        while b'\r\n\r\n' not in data:
            chunk = self._socket.recv(65536)
            require(bool(chunk), 'DEVTOOLS_CONNECTION_CLOSED')
            data += chunk
            require(len(data) <= 65536, 'DEVTOOLS_HANDSHAKE_TOO_LARGE')
        self._buffer = data.split(b'\r\n\r\n', 1)[1]
        return data.split(b'\r\n\r\n', 1)[0].decode('latin-1')

    def _read_exact(self, count, deadline):
        while len(self._buffer) < count:
            remaining = deadline - time.monotonic()
            require(remaining > 0, 'DEVTOOLS_MESSAGE_TIMEOUT')
            self._socket.settimeout(min(0.5, max(0.05, remaining)))
            try:
                chunk = self._socket.recv(65536)
            except socket.timeout:
                continue
            require(bool(chunk), 'DEVTOOLS_CONNECTION_CLOSED')
            self._buffer += chunk
        data, self._buffer = self._buffer[:count], self._buffer[count:]
        return data

    def _send_frame(self, opcode, payload):
        header = bytearray([0x80 | opcode])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header += struct.pack('>H', length)
        else:
            header.append(0x80 | 127)
            header += struct.pack('>Q', length)
        mask = secrets.token_bytes(4)
        header += mask
        masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
        with self._send_lock:
            # Wait for socket writability with an absolute cap before sending:
            # the reader thread concurrently shortens the socket timeout, and a
            # full send buffer under that short timeout could otherwise raise
            # mid-`sendall` (partially written frame, corrupted CDP stream) or
            # block the caller without an effective bound.
            deadline = time.monotonic() + 10
            while True:
                _, writable, _ = select.select([], [self._socket], [], 0.5)
                if writable:
                    break
                require(time.monotonic() <= deadline, 'DEVTOOLS_SEND_NOT_WRITABLE')
            self._socket.sendall(bytes(header) + masked)

    def send_text(self, text):
        self._send_frame(0x1, text.encode())

    def read_message(self, idle_timeout=30):
        """Return (opcode, bytes) for the next complete data message, or None when
        idle for ``idle_timeout``. Pings are answered inline; fragmented data
        messages are reassembled before returning. Once a frame header is
        complete its body must arrive (bounded deadline); an idle timeout before
        any header byte is a clean None."""
        while True:
            deadline = time.monotonic() + idle_timeout
            try:
                first = self._read_exact(2, deadline)
            except AssertionError as error:
                if 'DEVTOOLS_MESSAGE_TIMEOUT' in str(error):
                    return None  # idle; partial bytes stay buffered for the next call
                raise
            require(first is not None, 'DEVTOOLS_READ_INCONSISTENT')
            body_deadline = time.monotonic() + 120
            fin = bool(first[0] & 0x80)
            opcode = first[0] & 0x0F
            length = first[1] & 0x7F
            if length == 126:
                length = struct.unpack('>H', self._read_exact(2, body_deadline))[0]
            elif length == 127:
                length = struct.unpack('>Q', self._read_exact(8, body_deadline))[0]
            if opcode == 8:
                self.closed = 'server-close'
                return ('close', b'')
            if opcode == 9:
                self._send_frame(0xA, self._read_exact(length, body_deadline) or b'')
                continue
            if opcode == 10:
                continue
            payload = self._read_exact(length, body_deadline)
            if opcode == 0:
                require(self._frag_opcode is not None, 'DEVTOOLS_UNEXPECTED_CONTINUATION')
                self._frag += payload
                if fin:
                    message, self._frag, opcode, self._frag_opcode = bytes(self._frag), None, self._frag_opcode, None
                    return (opcode, message)
                continue
            if fin:
                return (opcode, payload)
            self._frag_opcode, self._frag = opcode, bytearray(payload)


class DevTools:
    """One page-level CDP connection. Commands are sent from the main thread;
    the reader thread correlates replies by id and queues protocol events."""

    def __init__(self, ws_url):
        self._ws = WebSocket(ws_url)
        self._lock = threading.Lock()
        self._next_id = 0
        self._replies = {}
        self._events = collections.deque()
        self.fatal = None
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self):
        try:
            while self.fatal is None and self._ws.closed is None:
                message = self._ws.read_message(idle_timeout=30)
                if message is None:
                    continue
                opcode, payload = message
                if opcode != 1:
                    continue
                decoded = json.loads(payload.decode('utf-8'))
                if not isinstance(decoded, dict):
                    continue
                if 'id' in decoded:
                    kind = 'error' if 'error' in decoded else 'result'
                    with self._lock:
                        self._replies[decoded['id']] = (kind, decoded.get('result') if kind == 'result' else decoded.get('error'))
                elif 'method' in decoded:
                    self._events.append(decoded)
        except Exception as error:  # reader death is surfaced by the next call()
            self.fatal = type(error).__name__ + ': ' + str(error)[:200]

    def call(self, method, timeout=120, **params):
        with self._lock:
            self._next_id += 1
            mid = self._next_id
        self._ws.send_text(json.dumps({'id': mid, 'method': method, 'params': params}))
        deadline = time.monotonic() + timeout
        while True:
            with self._lock:
                if mid in self._replies:
                    kind, value = self._replies.pop(mid)
                    break
            if self.fatal is not None:
                raise AssertionError('CDP_CONNECTION_DEAD_' + method)
            if self._ws.closed is not None:
                raise AssertionError('CDP_CONNECTION_CLOSED_' + method)
            if time.monotonic() > deadline:
                raise AssertionError('CDP_TIMEOUT_' + method)
            time.sleep(0.02)
        if kind == 'error':
            raise AssertionError('CDP_ERROR_' + method + '_' +
                                 re.sub(r'[^A-Za-z0-9]+', '_', str(value.get('message', ''))[:80]))
        return value

    def pop_event(self):
        try:
            return self._events.popleft()
        except IndexError:
            return None


# --------------------------------------------------------------------------- #
# Chrome lifecycle                                                             #
# --------------------------------------------------------------------------- #

def free_port():
    probe = socket.socket()
    try:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]
    finally:
        probe.close()


def devtools_http(port, path, method='GET', timeout=5):
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=timeout)
    try:
        connection.request(method, path)
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


def default_browser():
    for candidate in ('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'):
        if os.path.exists(candidate):
            return candidate
    return shutil.which('google-chrome') or shutil.which('google-chrome-stable') or 'google-chrome'


class Chrome:
    """Launch the browser headless. With a proxy_port, ALL page traffic is
    forced through the local allowlist proxy (nothing bypasses loopback);
    without one the allowlist is enforced by the CDP network observer."""

    def __init__(self, executable, profile_dir, proxy_port=None):
        require(bool(shutil.which(executable) or os.path.exists(executable)),
                'CHROME_EXECUTABLE_NOT_FOUND')
        self.port = free_port()
        flags = [executable, '--headless=new', '--remote-debugging-port=%d' % self.port,
                 '--user-data-dir=' + str(profile_dir), '--no-first-run', '--no-default-browser-check',
                 '--disable-sync', '--disable-background-networking', '--disable-component-update',
                 '--disable-client-side-phishing-detection', '--disable-domain-reliability',
                 '--disable-dev-shm-usage', '--remote-allow-origins=*',
                 '--ignore-certificate-errors', '--window-size=1600,1050']
        if proxy_port is not None:
            flags += ['--proxy-server=http://127.0.0.1:%d' % proxy_port,
                      '--proxy-bypass-list=<-loopback>']
        if hasattr(os, 'getuid') and os.getuid() == 0:
            flags.append('--no-sandbox')
        profile_dir.mkdir(parents=True, exist_ok=True)
        self.stderr_file = profile_dir.parent / 'chrome-stderr.log'
        handle = open(self.stderr_file, 'ab')
        try:
            self.process = subprocess.Popen(flags + ['about:blank'], stdout=handle, stderr=handle)
        finally:
            handle.close()
        deadline = time.monotonic() + 30
        while True:
            if self.process.poll() is not None:
                raise AssertionError('CHROME_EXITED_CODE_%d' % self.process.returncode)
            try:
                status, _ = devtools_http(self.port, '/json/version')
                if status == 200:
                    break
            except OSError:
                pass
            require(time.monotonic() <= deadline, 'CHROME_DEVTOOLS_NOT_READY')
            time.sleep(0.2)
        tab = self.new_tab()
        self.devtools = DevTools(tab['webSocketDebuggerUrl'])

    def new_tab(self):
        status, body = devtools_http(self.port, '/json/new?about:blank', method='PUT')
        if status != 200:
            status, body = devtools_http(self.port, '/json/new?about:blank')
        require(status == 200, 'CHROME_TAB_CREATION_FAILED')
        tab = json.loads(body)
        require(bool(tab.get('webSocketDebuggerUrl')), 'CHROME_TAB_WS_MISSING')
        return tab

    def close(self):
        try:
            self.devtools.call('Browser.close', timeout=15)
        except Exception:
            pass
        try:
            self.process.terminate()
            self.process.wait(timeout=10)
        except Exception:
            try:
                self.process.kill()
            except Exception:
                pass


# --------------------------------------------------------------------------- #
# Local origin-allowlist proxy                                                 #
# --------------------------------------------------------------------------- #

class AllowlistProxy:
    """Plain http forwarded after an exact-origin check; https/ws arrive as
    CONNECT and are gated per host:port. Refusals are recorded, never silent."""

    MAX_BODY = 64 * 1024 * 1024
    HOP_HEADERS = {'connection', 'proxy-connection', 'host', 'content-length',
                   'transfer-encoding', 'keep-alive', 'proxy-authenticate'}

    def __init__(self, allowed, report):
        self.allowed = frozenset(allowed)
        self.report = report
        self.refused_origins = set()
        self._stop = False
        self._server = socket.socket()
        self._server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._server.bind(('127.0.0.1', 0))
        self._server.listen(128)
        self._server.settimeout(0.5)
        self.port = self._server.getsockname()[1]
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)

    def start(self):
        self._thread.start()

    def stop(self):
        self._stop = True
        try:
            self._server.close()
        except OSError:
            pass

    def _note(self, kind, record):
        if len(self.report[kind]) < 500:
            self.report[kind].append(record)

    def _accept_loop(self):
        while not self._stop:
            try:
                client, _ = self._server.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            threading.Thread(target=self._serve, args=(client,), daemon=True).start()

    def _read_head(self, client):
        data = b''
        while b'\r\n\r\n' not in data:
            try:
                chunk = client.recv(65536)
            except (socket.timeout, OSError):
                return None
            if not chunk:
                return None
            data += chunk
            if len(data) > 65536:
                return None
        lines = data.split(b'\r\n\r\n', 1)
        head = lines[0].decode('latin-1').split('\r\n')
        headers = {}
        for line in head[1:]:
            key, _, value = line.partition(':')
            headers[key.strip().lower()] = value.strip()
        return head[0], headers, lines[1]

    def _serve(self, client):
        try:
            client.settimeout(120)
            head = self._read_head(client)
            if head is None:
                return
            line, headers, leftover = head
            parts = line.split(' ')
            if len(parts) < 2:
                return
            verb, target = parts[0], parts[1]
            if verb == 'CONNECT':
                self._tunnel(client, target)
            else:
                self._forward(client, verb, target, headers, leftover)
        except Exception as error:
            self._note('proxy_errors', {'kind': type(error).__name__})
        finally:
            try:
                client.close()
            except OSError:
                pass

    def _reject(self, client, code):
        body = json.dumps({'refused': code}).encode()
        client.sendall(b'HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n'
                       + ('Content-Length: %d\r\nConnection: close\r\n\r\n' % len(body)).encode()
                       + body)

    def _tunnel(self, client, authority):
        host, _, port_text = authority.rpartition(':')
        port = int(port_text) if port_text.isdigit() else 0
        decision = connect_decision(host, port, self.allowed)
        if decision[0] != 'forward':
            origin = 'connect://%s' % authority
            self.refused_origins.add(origin)
            self._note('proxy_refusals', {'origin': origin, 'reason': decision[1]})
            client.sendall(b'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
            return
        try:
            remote = socket.create_connection((host.strip('[]'), port), timeout=30)
        except OSError:
            client.sendall(b'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
            return
        client.sendall(b'HTTP/1.1 200 Connection established\r\n\r\n')
        self._relay(client, remote)

    def _relay(self, client, remote):
        # Terminal/websocket tunnels stay idle for long stretches: no read timeout.
        client.settimeout(None)
        remote.settimeout(None)
        def pump(source, sink):
            try:
                while True:
                    data = source.recv(65536)
                    if not data:
                        break
                    sink.sendall(data)
            except OSError:
                pass
            finally:
                try:
                    sink.shutdown(socket.SHUT_WR)
                except OSError:
                    pass
        threads = [threading.Thread(target=pump, args=(client, remote), daemon=True),
                   threading.Thread(target=pump, args=(remote, client), daemon=True)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=7200)
        try:
            remote.close()
        except OSError:
            pass

    def _forward(self, client, verb, target, headers, leftover):
        try:
            origin = origin_of(target)
        except (AssertionError, ValueError):
            origin = None
            decision = ('refuse', 'INVALID_ORIGIN')
        else:
            decision = proxy_decision(target, self.allowed)
        if decision[0] != 'forward':
            if origin is not None:
                self.refused_origins.add(origin)
            self._note('proxy_refusals', {'origin': origin or target.split('?')[0], 'reason': decision[1]})
            self._reject(client, decision[1])
            return
        parsed = urlsplit(target)
        port = parsed.port or (443 if parsed.scheme == 'https' else 80)
        body = leftover
        length = headers.get('content-length')
        if length and length.isdigit():
            while len(body) < int(length):
                try:
                    chunk = client.recv(65536)
                except (socket.timeout, OSError):
                    break
                if not chunk:
                    break
                body += chunk
            require(len(body) <= self.MAX_BODY, 'PROXY_BODY_TOO_LARGE')
        body = body[:int(length)] if length and length.isdigit() and len(body) >= int(length) else body
        connection = http.client.HTTPConnection(parsed.hostname, port, timeout=180)
        try:
            path = parsed.path or '/'
            if parsed.query:
                path += '?' + parsed.query
            connection.putrequest(verb, path, skip_host=True, skip_accept_encoding=True)
            connection.putheader('Host', headers.get('host') or parsed.netloc)
            for key, value in headers.items():
                if key in self.HOP_HEADERS:
                    continue
                connection.putheader(key, value)
            connection.putheader('Content-Length', str(len(body)))
            connection.putheader('Connection', 'close')
            connection.endheaders(message_body=body if body else None)
            response = connection.getresponse()
            payload = response.read(self.MAX_BODY)
            out = [('HTTP/1.1 %d %s\r\n' % (response.status, response.reason or '')).encode('latin-1')]
            for key, value in response.getheaders():
                if key.lower() in self.HOP_HEADERS:
                    continue
                out.append(('%s: %s\r\n' % (key, value)).encode('latin-1'))
            out.append(('Connection: close\r\nContent-Length: %d\r\n\r\n' % len(payload)).encode('latin-1'))
            client.sendall(b''.join(out) + payload)
        finally:
            connection.close()


# --------------------------------------------------------------------------- #
# Page driver (CDP Runtime + Input)                                            #
# --------------------------------------------------------------------------- #

JS_HELPERS = (
    'const vis=el=>!!el&&el.getClientRects().length>0;'
    'const acc=el=>{if(!el)return"";const aria=el.getAttribute&&el.getAttribute("aria-label");'
    'return String(aria||(el.textContent||"")).trim();};'
    'const all=sel=>Array.from(document.querySelectorAll(sel));'
    'const visible=sel=>all(sel).filter(vis);'
    'const btns=scope=>{const root=scope?document.querySelector(scope):document;'
    'return root?Array.from(root.querySelectorAll("button,[role=button],[role=menuitem],'
    '[role=menuitemradio],[role=tab],[role=option]")).filter(vis):[];};'
    'const find=(name,mode,scope)=>btns(scope).find(el=>{const n=acc(el);'
    'return mode==="exact"?n===name:mode==="prefix"?n.indexOf(name)===0:n.indexOf(name)>=0;});'
    'const findRadio=(name,mode)=>btns(null).filter(el=>el.getAttribute("role")==="menuitemradio")'
    '.find(el=>{const n=acc(el);return mode==="exact"?n===name:n.indexOf(name)===0;});'
    'const center=el=>{const r=el.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};};'
)


def js(expression):
    return '(() => {' + JS_HELPERS + expression + '})()'


class Page:
    """CDP page facade: evaluate, real-input clicks/typing, masked screenshots.
    Every lookup has an explicit failure code; nothing silently passes."""

    def __init__(self, devtools, scrub):
        self.devtools = devtools
        self.scrub = scrub
        self.load_seen = False
        self.drain = lambda: None
        devtools.call('Page.enable')
        devtools.call('Runtime.enable')
        devtools.call('Network.enable', maxPostDataSize=262144)

    def navigate(self, url, timeout=90):
        self.load_seen = False
        self.devtools.call('Page.navigate', url=url)
        deadline = time.monotonic() + timeout
        while not self.load_seen:
            self.drain()
            require(time.monotonic() <= deadline, 'PAGE_LOAD_TIMEOUT')
            time.sleep(0.1)
        self.drain()

    def evaluate(self, expression, await_promise=False):
        value = self.devtools.call('Runtime.evaluate', expression=expression,
                                   returnByValue=True, awaitPromise=await_promise, userGesture=True)
        details = value.get('exceptionDetails')
        if details:
            exception = details.get('exception') or {}
            text = self.scrub.text(str(exception.get('description') or details.get('text') or 'unknown'))
            raise AssertionError('PAGE_EVALUATION_FAILED_' + re.sub(r'[^A-Za-z0-9]+', '_', text)[:120])
        result = value.get('result') or {}
        return None if result.get('type') == 'undefined' else result.get('value')

    def wait_for(self, fn, code, timeout=45, interval=0.15):
        deadline = time.monotonic() + timeout
        while True:
            self.drain()
            value = fn()
            if value:
                return value
            require(time.monotonic() <= deadline, code)
            time.sleep(interval)

    # -- lookups ------------------------------------------------------------

    def button_center(self, name, match='exact', scope=None):
        args = json.dumps(name) + ',' + json.dumps(match)
        if scope:
            args += ',' + json.dumps(scope)
        return self.evaluate(js('const b=find(%s);return b?center(b):null;' % args))

    def has_button(self, name, match='exact', scope=None):
        args = json.dumps(name) + ',' + json.dumps(match)
        if scope:
            args += ',' + json.dumps(scope)
        return bool(self.evaluate(js('return !!find(%s);' % args)))

    def radio_center(self, name, match='exact'):
        return self.evaluate(js('const b=findRadio(%s,%s);return b?center(b):null;'
                                % (json.dumps(name), json.dumps(match))))

    # -- actions ------------------------------------------------------------

    def mouse_click(self, x, y):
        self.devtools.call('Input.dispatchMouseEvent', type='mouseMoved', x=x, y=y)
        for kind in ('mousePressed', 'mouseReleased'):
            self.devtools.call('Input.dispatchMouseEvent', type=kind, x=x, y=y,
                               button='left', clickCount=1)

    def press_key(self, key, code, virtual, modifiers=0, text=None):
        down = {'type': 'keyDown' if text else 'rawKeyDown', 'modifiers': modifiers,
                'key': key, 'code': code, 'windowsVirtualKeyCode': virtual}
        if text:
            down['text'] = text
        self.devtools.call('Input.dispatchKeyEvent', **down)
        self.devtools.call('Input.dispatchKeyEvent', type='keyUp', modifiers=modifiers,
                           key=key, code=code, windowsVirtualKeyCode=virtual)

    def select_all(self):
        self.press_key('a', 'KeyA', 65, modifiers=2)

    def enter(self):
        self.press_key('Enter', 'Enter', 13, text='\r')

    def insert_text(self, text):
        self.devtools.call('Input.insertText', text=text)

    def type_text(self, text):
        # xterm.js reads DOM key events on its hidden textarea; a synthetic IME
        # commit (Input.insertText) never reaches it. Type real key events.
        for char in text:
            if char == '\n':
                self.enter()
                continue
            self.press_key(char, '', 0, text=char)

    def click_button(self, name, match='exact', scope=None, timeout=45, code=None):
        label = code or 'BUTTON_NOT_FOUND_' + re.sub(r'[^A-Za-z0-9]+', '_', name)[:60].upper()
        pos = self.wait_for(lambda: self.button_center(name, match, scope), label, timeout)
        self.mouse_click(pos['x'], pos['y'])
        return pos

    def click_radio(self, name, match='exact', timeout=30, code=None):
        label = code or 'RADIO_NOT_FOUND_' + re.sub(r'[^A-Za-z0-9]+', '_', name)[:60].upper()
        pos = self.wait_for(lambda: self.radio_center(name, match), label, timeout)
        self.mouse_click(pos['x'], pos['y'])
        return pos

    def click_selector(self, selector, timeout=45, code='SELECTOR_NOT_CLICKABLE'):
        expr = js('const el=document.querySelector(%s);return el&&vis(el)?center(el):null;'
                  % json.dumps(selector))
        pos = self.wait_for(lambda: self.evaluate(expr), code, timeout)
        self.mouse_click(pos['x'], pos['y'])
        return pos

    def fill_input(self, selector, value, timeout=30, code='INPUT_NOT_FOUND'):
        expr = js('const el=document.querySelector(%s);if(!el||!vis(el))return null;'
                  'const proto=el.tagName==="TEXTAREA"?window.HTMLTextAreaElement.prototype'
                  ':window.HTMLInputElement.prototype;'
                  'Object.getOwnPropertyDescriptor(proto,"value").set.call(el,%s);'
                  'el.dispatchEvent(new Event("input",{bubbles:true}));'
                  'el.dispatchEvent(new Event("change",{bubbles:true}));return true;'
                  % (json.dumps(selector), json.dumps(value)))
        return self.wait_for(lambda: self.evaluate(expr), code, timeout)

    def set_labeled_select(self, label, value):
        expr = js('const s=visible("select").find(el=>'
                  '(el.getAttribute("aria-label")||el.getAttribute("data-label")||"")===%s);'
                  'if(!s)return "absent";'
                  'if(!Array.from(s.options).some(o=>o.value===%s))return "option-missing";'
                  'Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,"value")'
                  '.set.call(s,%s);'
                  's.dispatchEvent(new Event("input",{bubbles:true}));'
                  's.dispatchEvent(new Event("change",{bubbles:true}));return "selected";'
                  % (json.dumps(label), json.dumps(value), json.dumps(value)))
        return self.evaluate(expr)

    def wait_selector(self, selector, code, timeout=45):
        expr = js('const el=document.querySelector(%s);return el&&vis(el)?center(el):null;'
                  % json.dumps(selector))
        return self.wait_for(lambda: self.evaluate(expr), code, timeout)

    def wait_attached(self, selector, code, timeout=45):
        expr = '(() => { return !!document.querySelector(%s); })()' % json.dumps(selector)
        return self.wait_for(lambda: self.evaluate(expr), code, timeout)

    def wait_gone(self, selector, code, timeout=30):
        expr = '(() => { return !!document.querySelector(%s); })()' % json.dumps(selector)
        return self.wait_for(lambda: not self.evaluate(expr), code, timeout)

    def body_text(self):
        return self.evaluate('document.body.innerText') or ''

    def url(self):
        return self.evaluate('location.href') or ''

    def screenshot(self, path, mask_inputs=False):
        restore = None
        if mask_inputs:
            # Credential fields never appear in artifacts: visible non-password
            # inputs/areas are temporarily rendered as password dots.
            restore = self.evaluate(js(
                'const targets=all("input:not([type=password]),textarea").filter(vis);'
                'const previous=targets.map(el=>el.type);'
                'targets.forEach(el=>{el.type="password";});'
                'return {count:targets.length,previous:previous};'))
        try:
            data = self.devtools.call('Page.captureScreenshot', format='png',
                                      captureBeyondViewport=True)
        finally:
            if isinstance(restore, dict) and restore.get('count'):
                script = js('const targets=all("input:not([type=password]),textarea").filter(vis);'
                            'const previous=%s;'
                            'targets.forEach((el,i)=>{if(i<previous.length)el.type=previous[i];});'
                            'return true;' % json.dumps(restore.get('previous') or []))
                try:
                    self.evaluate(script)
                except AssertionError:
                    pass
        require(bool(data.get('data')), 'SCREENSHOT_EMPTY')
        Path(path).write_bytes(base64.b64decode(data['data']))


# --------------------------------------------------------------------------- #
# Network observation -> ledger                                                #
# --------------------------------------------------------------------------- #

class CdpRequest:
    """Hashable-by-identity request record handed to the ledger."""

    def __init__(self, params):
        request = params.get('request') or {}
        self.url = request.get('url') or ''
        self.method = request.get('method') or 'GET'
        post = request.get('postData')
        self.post_data_json = None
        if isinstance(post, str) and self.method == 'POST':
            try:
                self.post_data_json = json.loads(post)
            except ValueError:
                self.post_data_json = None


class NetworkObserver:
    """Every network request enters the ledger keyed by its CdpRequest OBJECT;
    JSON API replies finish the entry with their exact envelope."""

    def __init__(self, devtools, ledger, report, scrub, allowed, proxy):
        self.devtools = devtools
        self.ledger = ledger
        self.report = report
        self.scrub = scrub
        self.allowed = frozenset(allowed)
        self.proxy = proxy
        self.ui_replies = []
        self.terminals = []
        self.frames = []
        self.by_request_id = {}

    def _note(self, kind, record):
        if len(self.report[kind]) < 500:
            self.report[kind].append(record)

    def handle(self, event):
        method = event.get('method')
        params = event.get('params') or {}
        if method == 'Network.requestWillBeSent':
            if params.get('redirectResponse'):
                previous = self.by_request_id.pop(params.get('requestId'), None)
                entry = self.ledger.by_request.get(previous) if previous is not None else None
                if entry is not None:
                    entry.setdefault('redirects', []).append(
                        {'status': (params.get('redirectResponse') or {}).get('status')})
                    self.ledger.finish(entry, (params.get('redirectResponse') or {}).get('status'), None)
            request = CdpRequest(params)
            self.by_request_id[params.get('requestId')] = request
            # CDP-level allowlist (the no-proxy guard): anything off the
            # allowlisted origins is recorded and fails the run at the gate.
            if self.proxy is None:
                try:
                    request_origin = origin_of(request.url)
                except (AssertionError, ValueError):
                    request_origin = 'invalid-origin'
                if request_origin not in self.allowed:
                    self._note('cdp_guard_refusals', {'origin': request_origin,
                                                      'path': urlsplit(request.url).path,
                                                      'method': request.method})
            identity = None
            if isinstance(request.post_data_json, dict) and isinstance(request.post_data_json.get('rpcId'), str):
                identity = request.post_data_json['rpcId']
            self.ledger.begin(request, identity=identity)
        elif method == 'Network.responseReceived':
            request = self.by_request_id.get(params.get('requestId'))
            entry = self.ledger.by_request.get(request) if request is not None else None
            if entry is not None:
                entry['status'] = (params.get('response') or {}).get('status')
        elif method == 'Network.loadingFinished':
            self._finish(params.get('requestId'))
        elif method == 'Network.loadingFailed':
            self._failed(params.get('requestId'), params.get('errorText'))
        elif method == 'Network.webSocketCreated':
            url = params.get('url') or ''
            try:
                origin = origin_of(url)
            except AssertionError:
                origin = 'invalid-origin'
            record = {'origin': origin, 'path': urlsplit(url).path}
            self._note('websockets', record)
            if origin not in self.allowed:
                self._note('external_websockets', record)
        elif method == 'Network.webSocketFrameReceived':
            response = params.get('response') or {}
            payload = response.get('payloadData')
            if isinstance(payload, str) and payload:
                if response.get('opcode') == 2:
                    try:
                        payload = base64.b64decode(payload).decode(errors='replace')
                    except Exception:
                        payload = ''
                if payload and len(self.frames) < 4000:
                    self.frames.append(payload[:65536])

    def _failed(self, request_id, error_text):
        request = self.by_request_id.get(request_id)
        entry = self.ledger.by_request.get(request) if request is not None else None
        if entry is None or entry.get('finished'):
            return
        entry['finished'] = True
        entry['network_error'] = self.scrub.text(error_text or 'unknown')[:200]
        origin = None
        try:
            origin = origin_of(request.url)
        except AssertionError:
            origin = None
        # A connection the proxy itself refused is the guard working as intended.
        refused = self.proxy.refused_origins if self.proxy is not None else set()
        entry['expected_rejection'] = origin is not None and origin in refused
        if not entry.get('expected_rejection'):
            entry['code'] = 'network_error'

    def _finish(self, request_id):
        request = self.by_request_id.get(request_id)
        entry = self.ledger.by_request.get(request) if request is not None else None
        if entry is None or entry.get('finished'):
            return
        entry['finished'] = True
        status = entry.get('status')
        interesting = entry['verb'] == 'POST' and entry['path'].startswith(INTERESTING_PREFIXES)
        if not interesting and not (status or 0) >= 400:
            self.ledger.finish(entry, status, None)
            return
        try:
            body = self.devtools.call('Network.getResponseBody', requestId=request_id)
            text = body.get('body') or ''
            if body.get('base64Encoded'):
                text = base64.b64decode(text).decode(errors='replace')
            parsed = json.loads(text)
        except (AssertionError, ValueError) as error:
            self._note('decode_errors', {'path': entry['path'], 'kind': type(error).__name__})
            self.ledger.finish(entry, status, None)
            return
        parsed = parsed if isinstance(parsed, dict) else None
        self.ledger.finish(entry, status, parsed)
        if parsed is not None and interesting and len(self.ui_replies) < 2000:
            self.ui_replies.append({'path': entry['path'],
                                    'request': entry.get('request_payload'), 'body': parsed})
            if entry['path'] == '/api/terminal/create' and (parsed.get('result') or {}).get('ok'):
                payload = entry.get('request_payload') or {}
                terminal = {'session_id': ((payload.get('payload') or {}).get('args') or {}).get('agentId'),
                            'id': parsed['result']['value'].get('id')}
                if terminal not in self.terminals:
                    self.terminals.append(terminal)


# --------------------------------------------------------------------------- #
# Independent container observer (read-only, NOT DSH RPC)                      #
# --------------------------------------------------------------------------- #

OBSERVER = r'''
import hashlib,json,os,pathlib,sys
root=pathlib.Path(sys.argv[1]); request=json.loads(sys.argv[2])
assert root.is_absolute() and root.resolve()==root and not root.is_symlink()
assert root.parent==pathlib.Path('/workspace') and root.name.startswith('agent-studio-')
result={'root':str(root),'uid':os.getuid(),'files':[],'processes':[]}
for relative in request['paths']:
 parts=relative.split('/')
 assert relative and all(p not in ('','.','..') for p in parts) and not relative.startswith('/')
 path=root/relative
 assert not path.is_symlink() and path.resolve().is_relative_to(root)
 if not path.exists(): result['files'].append({'path':relative,'exists':False}); continue
 assert path.is_file() and path.stat().st_size<=196608
 data=path.read_bytes()
 item={'path':relative,'exists':True,'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()}
 if relative in request.get('safe_text_paths',[]): item['text']=data.decode('utf-8')
 result['files'].append(item)
for pid in request['pids']:
 assert isinstance(pid,int) and pid>1
 proc=pathlib.Path('/proc')/str(pid)
 try:
  fields=(proc/'stat').read_text().split(') ')[1].split()
  names=[v.split(b'=',1)[0].decode(errors='replace') for v in (proc/'environ').read_bytes().split(b'\0') if v]
  result['processes'].append({'pid':pid,'exists':True,'state':fields[0],'start_tick':fields[19],
   'cwd':str((proc/'cwd').resolve()),'coder_credentials_present':any(n in {'CODER_SESSION_TOKEN','CODER_AGENT_TOKEN'} for n in names)})
 except FileNotFoundError: result['processes'].append({'pid':pid,'exists':False})
print(json.dumps(result))
'''


class DirectObserver:
    """Read-only subprocess inside the fresh manifest's exact container."""

    def __init__(self, workspace, marker):
        require(isinstance(marker, dict) and all(isinstance(marker.get(key), str) and marker[key]
                for key in ('workspaceId', 'generation', 'templateVersion')),
                'FRESH_CONTAINER_MARKER_REQUIRED')
        self.container = workspace['container_id']
        require(re.fullmatch(r'[a-f0-9]{64}', self.container) is not None, 'FRESH_CONTAINER_ID_REQUIRED')
        self.name = str(workspace['container_name']).lstrip('/')
        result = subprocess.run(['docker', 'inspect', self.container], capture_output=True, text=True, timeout=20)
        require(result.returncode == 0, 'FRESH_CONTAINER_INSPECT_FAILED_DIAGNOSTICS_WITHHELD')
        inspected = json.loads(result.stdout)
        require(len(inspected) == 1 and inspected[0]['Id'] == self.container
                and inspected[0]['Name'].lstrip('/') == self.name
                and inspected[0]['State']['Running'] is True, 'FRESH_CONTAINER_IDENTITY_MISMATCH')
        labels = (inspected[0].get('Config') or {}).get('Labels') or {}
        expected = {'agent-studio.workspace': marker['workspaceId'],
                    'agent-studio.generation': marker['generation'],
                    'agent-studio.fresh': marker['templateVersion']}
        require(all(labels.get(key) == value for key, value in expected.items())
                and workspace.get('id') == marker['workspaceId'], 'FRESH_CONTAINER_LABEL_MISMATCH')
        self.identity = {'container_id': self.container, 'container_name': self.name,
                         'workspace_id': workspace.get('id'), 'running': True,
                         'labels_verified': True}

    def observe(self, binding, paths, pids=(), safe_text_paths=()):
        target = '/workspace/agent-studio-' + binding['binding_id'] + '-v' + str(binding['version'])
        require(binding['target_root'] == target, 'OBSERVER_NOT_NEW_BINDING_ROOT')
        for path in paths:
            safe_relative(path)
        require(len(paths) <= 20 and len(pids) <= 10 and set(safe_text_paths) <= set(paths), 'OBSERVER_LIMIT')
        payload = json.dumps({'paths': list(paths), 'pids': list(pids), 'safe_text_paths': list(safe_text_paths)})
        result = subprocess.run(['docker', 'exec', '--user', '1000', self.container, 'python3', '-I', '-c',
                                 OBSERVER, target, payload], capture_output=True, text=True, timeout=30)
        require(result.returncode == 0, 'DIRECT_REMOTE_OBSERVATION_FAILED_DIAGNOSTICS_WITHHELD')
        value = json.loads(result.stdout)
        require(value['root'] == target and value['uid'] == 1000, 'DIRECT_REMOTE_IDENTITY_MISMATCH')
        return value


# --------------------------------------------------------------------------- #
# Probe                                                                        #
# --------------------------------------------------------------------------- #

TESTS_SOURCE = '''import unittest\nfrom intervals import merge_intervals\nclass IntervalTests(unittest.TestCase):\n def test_examples(self):\n  self.assertEqual(merge_intervals([(5,8),(1,3),(3,6),(12,12)]),[(1,8),(12,12)])\n def test_empty(self):\n  self.assertEqual(merge_intervals([]),[])\n def test_no_mutation(self):\n  data=[(9,10),(1,4),(2,3)];before=list(data)\n  self.assertEqual(merge_intervals(data),[(1,4),(9,10)])\n  self.assertEqual(data,before)\n def test_invalid(self):\n  with self.assertRaises(ValueError): merge_intervals([(7,2)])\nif __name__=='__main__': unittest.main()\n'''


class Probe:
    def __init__(self, args):
        self.args = args
        inputs = load_inputs(args.root, args.out, args.live_ready)
        self.coder = inputs['coder']
        self.origin = inputs['origin']
        self.coder_origin = inputs['coder_origin']
        self.login_file = inputs['login_file']
        self.authorization = inputs['authorization']
        self.model_state = inputs['model_state']
        self.evidence_scope = args.evidence_scope
        self.endpoint_class = ('not-exercised' if self.evidence_scope == 'browser-only' else
                               validate_model_preflight(self.model_state, inputs['vault_references'],
                                                        self.authorization, args.allow_loopback_fixture))
        args.out.mkdir(parents=True, exist_ok=False, mode=0o700)
        self.scrub = Sanitizer()
        self.ledger = Ledger()
        self.active_sessions = set()
        self.model_prompt_sent = False
        self.question_answered = False
        # Approval policy mirrors the runtime variable the launcher validated:
        # 'allow' (default) keeps the unattended skeleton-first run; 'ask'
        # exercises the SC-12 in-session approval path (Allow once, one call).
        self.bound_approval = os.environ.get('AGENT_STUDIO_BOUND_APPROVAL', 'allow')
        self.approvals_answered = 0
        self.session = None
        self.binding = None
        self.network = None
        self.page = None
        self.devtools = None
        self.report = {
            'scope': 'actual fresh DSH + fresh Coder; native browser via CDP',
            'evidence_scope': self.evidence_scope,
            'full_product_acceptance': False,  # This driver never invokes a real coding CLI.
            'unverified': ['real-coding-cli'],
            'trace_gap': 'Unresolved earlier topology/work TRACE GAP; fresh success is not restored historical work.',
            'result': 'running', 'checks': [], 'console': [], 'page_errors': [], 'decode_errors': [],
            'network_guard_errors': [], 'external_websockets': [], 'websockets': [], 'proxy_refusals': [],
            'proxy_errors': [], 'cleanup': [], 'cdp_guard_refusals': [],
            'model_endpoint_class': self.endpoint_class,
            'model_endpoint_note': endpoint_class_note(self.endpoint_class),
            'model_credential_references': inputs['vault_references'],
            'real_model': {'status': 'not-exercised'},
            'external_cli': {'status': 'not-exercised', 'reason': 'No agent CLI invoked by this probe.'}}
        workspace = self.coder.get('workspace') if isinstance(self.coder.get('workspace'), dict) else None
        self.observer = None
        if not (workspace and workspace.get('container_id')):
            workspace = self.resolve_workspace_container(workspace)
        if workspace and workspace.get('container_id'):
            self.observer = DirectObserver(workspace, (self.coder.get('expected_record') or {}).get('marker'))
            self.report['direct_remote_identity'] = self.observer.identity
        else:
            self.report['direct_remote_identity'] = {
                'status': 'skipped',
                'reason': 'fresh coder manifest records no workspace container identity and the '
                          'labeled fresh container was not uniquely resolvable; remote-direct '
                          'checks use product RPC reads only (browser-only scope)'}
        require(self.evidence_scope == 'browser-only' or self.observer is not None,
                'INDEPENDENT_REMOTE_OBSERVER_REQUIRED')

    def resolve_workspace_container(self, fallback):
        """Independently locate the fresh workspace container by its template
        labels, matched against the manifest's expected_record — the same
        identity source the broker used at enrollment, read from the docker
        daemon (never from product RPC). Any ambiguity or daemon failure
        degrades to the RPC-readback path and says so."""
        try:
            expected = self.coder.get('expected_record') or {}
            marker = expected.get('marker') or {}
            workspace_id, generation, template = (marker.get('workspaceId'), marker.get('generation'),
                                                  marker.get('templateVersion'))
            if not (workspace_id and generation and template):
                return fallback
            query = subprocess.run(
                ['docker', 'ps', '--no-trunc', '--format', '{{.ID}}\t{{.Names}}',
                 '--filter', 'label=agent-studio.workspace=' + workspace_id,
                 '--filter', 'label=agent-studio.generation=' + generation,
                 '--filter', 'label=agent-studio.fresh=' + template,
                 '--filter', 'status=running'],
                capture_output=True, text=True, timeout=30)
            if query.returncode != 0:
                return fallback
            rows = [row for row in query.stdout.splitlines() if row.strip()]
            if len(rows) != 1:
                return fallback
            container_id, _, container_name = rows[0].partition('\t')
            if not re.fullmatch(r'[a-f0-9]{64}', container_id):
                return fallback
            return {'container_id': container_id, 'container_name': container_name,
                    'id': workspace_id}
        except (subprocess.TimeoutExpired, OSError, ValueError):
            return fallback

    # -- plumbing -----------------------------------------------------------

    def check(self, name, **facts):
        self.report['checks'].append({'name': name, **facts})
        print('PASS ' + name, flush=True)

    def drain(self):
        while True:
            message = self.devtools.pop_event()
            if message is None:
                return
            self._on_event(message)

    def _on_event(self, message):
        method = message.get('method')
        params = message.get('params') or {}
        if method == 'Page.loadEventFired':
            self.page.load_seen = True
        elif method == 'Runtime.consoleAPICalled':
            if params.get('type') in {'warning', 'error'}:
                text = ' '.join(str((item or {}).get('value', (item or {}).get('description', '')))
                                for item in params.get('args') or [])
                if len(self.report['console']) < 500:
                    self.report['console'].append({'type': params['type'],
                                                   'text': self.scrub.text(text)[:2500]})
        elif method == 'Runtime.exceptionThrown':
            details = params.get('exceptionDetails') or {}
            exception = details.get('exception') or {}
            if len(self.report['page_errors']) < 200:
                self.report['page_errors'].append(
                    self.scrub.text(str(exception.get('description') or details.get('text') or 'unknown'))[:2000])
        elif method == 'Page.javascriptDialogOpening':
            self._note('dialogs', {'kind': params.get('type')})
            try:
                self.devtools.call('Page.handleJavaScriptDialog', accept=False)
            except AssertionError:
                pass
        if method and method.startswith('Network.'):
            self.network.handle(message)

    def _note(self, kind, record):
        if kind not in self.report:
            self.report[kind] = []
        if len(self.report[kind]) < 500:
            self.report[kind].append(record)

    def wait_for(self, fn, code, timeout=60, interval=0.15):
        deadline = time.monotonic() + timeout
        while True:
            self.drain()
            value = fn()
            if value:
                return value
            require(time.monotonic() <= deadline, code)
            time.sleep(interval)

    def sql(self, query, values=()):
        with sqlite3.connect('file:' + str(self.args.root / 'bindings.sqlite') + '?mode=ro', uri=True) as db:
            db.row_factory = sqlite3.Row
            return [dict(row) for row in db.execute(query, values)]

    def rpc(self, method, payload, channel='/agent-studio-rpc', expected_code=None, timeout=120):
        request_id = str(uuid4())
        if expected_code:
            self.ledger.expect(request_id, 'client-request', method, expected_code)
        envelope = {'type': 'client-request', 'rpcId': request_id, 'method': method, 'payload': payload}
        expression = ('fetch(%s,{method:"POST",headers:{"content-type":"application/json"},'
                      'body:JSON.stringify(%s)}).then(response=>response.text())'
                      % (json.dumps(channel + '/' + method), json.dumps(envelope)))
        text = self.page.evaluate(expression, await_promise=True)
        require(isinstance(text, str) and bool(text), 'RPC_EMPTY_RESPONSE_' + method)
        body = json.loads(text)
        entry = self.wait_for(
            lambda: next((item for item in [self.ledger.find_request(request_id)]
                          if item is not None and item.get('finished')), None),
            'LEDGER_REQUEST_NOT_FINISHED_' + method, timeout=30)
        if not entry.get('finished'):
            # The in-page fetch text is the authoritative envelope; finish the
            # entry with it if the network observer has not done so already.
            entry['finished'] = True
            self.ledger.finish(entry, entry.get('status'), body)
        require(entry.get('status') == 200, 'RPC_HTTP_%s_%s' % (method, entry.get('status')))
        result = body.get('result', {})
        if expected_code:
            require(result.get('ok') is False and (result.get('error') or {}).get('code') == expected_code
                    and entry.get('expected_rejection'), 'EXPECTED_REJECTION_ID_TYPE_CODE_MISMATCH')
            return entry.get('rejection_identity')
        require(result.get('ok') is True,
                'RPC_FAILED_%s_%s' % (method, (result.get('error') or {}).get('code')))
        return result.get('value')

    def screenshot(self, name, mask_inputs=False):
        parsed = urlsplit(self.page.url())
        require(origin_of(self.page.url()) == self.origin and not parsed.query and not parsed.fragment,
                'SCREENSHOT_REQUIRES_CLEAN_URL')
        self.page.screenshot(self.args.out / name, mask_inputs=mask_inputs)

    # -- steps --------------------------------------------------------------

    def auth(self):
        page = self.page
        # The anonymous root must reject before any credential exists
        # (D06 final-auth evidence: anonymous root -> 401).
        self.ledger.expect_status('/', 401)
        page.navigate(self.origin + '/')
        anonymous = page.body_text()
        require(anonymous.strip(), 'ANONYMOUS_DOM_EMPTY')
        self.report['auth_gate'] = {'anonymous_root_rejected': True,
                                    'text': self.scrub.text(anonymous)[:1600]}
        self.screenshot('01-auth-gate.png', mask_inputs=True)
        # handoff §4: the login URL comes from ready.json auth_file (login.url).
        private_url = self.login_file.read_text().strip()
        require(origin_of(private_url) == self.origin, 'LOGIN_ORIGIN_MISMATCH')
        self.scrub.add(private_url)
        for values in parse_qs(urlsplit(private_url).query).values():
            self.scrub.add(*values)
        page.navigate(private_url)
        self.wait_for(lambda: page.evaluate('location.pathname') == '/', 'AUTH_REDIRECT_NOT_CLEAN', timeout=45)
        self.wait_for(lambda: page.evaluate('location.search') == '' and page.evaluate('location.hash') == '',
                      'AUTH_TOKEN_PERSISTED_IN_URL', timeout=15)
        try:
            for cookie in self.devtools.call('Network.getCookies', urls=[self.origin]).get('cookies', []):
                self.scrub.add(cookie.get('value'))
        except AssertionError:
            pass
        # The installed headless_shell (Chromium 131) crashes its network service
        # when the SQLitePersistentCookieStore commits a live persistent cookie
        # row (~30s after the cookie is set; observed with the allowlist proxy
        # and without any page traffic). The crash silently drops every socket
        # and the un-flushed cookie, so the whole session then fails 401. Re-arm
        # each minted cookie with the identical value as a session-scoped cookie:
        # the browser never writes a live persistent row, the wire bytes and the
        # server-side semantics are unchanged, and no guard is relaxed.
        swapped = 0
        try:
            for cookie in self.devtools.call('Network.getCookies', urls=[self.origin]).get('cookies', []):
                if not cookie.get('session'):
                    self.devtools.call('Network.deleteCookies', name=cookie['name'], url=self.origin + '/')
                    self.devtools.call('Network.setCookie', name=cookie['name'], value=cookie['value'],
                                       domain=cookie['domain'], path=cookie.get('path') or '/',
                                       secure=bool(cookie.get('secure')), httpOnly=bool(cookie.get('httpOnly')),
                                       sameSite=cookie.get('sameSite') or 'Lax')
                    swapped += 1
        except AssertionError:
            pass
        if swapped:
            self.report['auth_gate']['session_cookie_swap'] = swapped
        if page.has_button('Continue'):
            page.click_button('Continue', code='AUTH_NOTICE_CONTINUE_NOT_CLICKABLE', timeout=15)
            self.report['auth_gate']['notice_continue'] = True
        # Authenticated DOM assertions on the real product UI (original harness selectors).
        page.wait_for(lambda: page.has_button('Account menu'), 'AUTH_DOM_ACCOUNT_MENU_MISSING', timeout=45)
        page.wait_for(lambda: page.has_button('Manage environments'), 'AUTH_DOM_ENVIRONMENTS_ENTRY_MISSING',
                      timeout=45)
        self.screenshot('02-authenticated.png')
        self.check('anonymous 401 gate -> private login.url -> clean authenticated native DOM',
                   clean_url=True, anonymous_root_status=401)

    def open_environment(self):
        page = self.page
        scope = 'dialog[open] [data-studio-environments]'
        before = self.sql('SELECT count(*) n FROM session_bindings')[0]['n']
        page.click_button('Manage environments', code='ENVIRONMENTS_ENTRY_NOT_CLICKABLE')
        page.wait_selector(scope, code='ENVIRONMENT_PANEL_NOT_OPEN', timeout=45)
        page.click_button('Discover now', scope=scope, code='ENVIRONMENT_DISCOVER_BUTTON_MISSING')
        marker = len(self.network.ui_replies)
        def discovery():
            return next((item for item in self.network.ui_replies[marker:]
                         if item['path'] == '/agent-studio-rpc/environment.discover'), None)
        reply = self.wait_for(discovery, 'ENVIRONMENT_DISCOVERY_RESPONSE_MISSING', timeout=120)
        require((reply['body'].get('result') or {}).get('ok') is True, 'ENVIRONMENT_DISCOVERY_FAILED')
        # The fresh manifest's sole identity record is expected_record (the exact
        # schema fresh-coder.py writes and coder_broker.load_manifest validates);
        # it carries the workspace id the discovery must prove.
        record = self.coder.get('expected_record') if isinstance(self.coder.get('expected_record'), dict) else {}
        workspace_id = record.get('workspaceId')
        require(isinstance(workspace_id, str) and bool(workspace_id), 'FRESH_WORKSPACE_ID_MISSING')
        item = next((entry for entry in (reply['body']['result'].get('value') or {}).get('workspaces') or []
                     if entry.get('workspace_id') == workspace_id), None)
        require(item is not None, 'FRESH_WORKSPACE_NOT_DISCOVERED')
        status = item.get('status') or {}
        require((status.get('identity') or {}).get('verified') is True and status.get('lifecycle') == 'running',
                'FRESH_ENVIRONMENT_NOT_VERIFIED')
        name = (self.coder.get('expected_record') or {}).get('name') or workspace_id
        page.click_button(name, match='contains', scope=scope, code='FRESH_WORKSPACE_BUTTON_MISSING')
        self.report['environment_binding_select'] = page.set_labeled_select('Environment binding', '')
        self.screenshot('03-fresh-environment.png')
        marker = len(self.network.ui_replies)
        page.click_button('Connect and open session', scope=scope, code='CONNECT_BUTTON_MISSING')
        def opened():
            return next((item for item in self.network.ui_replies[marker:]
                         if item['path'] == '/agent-studio-rpc/environment.open'), None)
        reply = self.wait_for(opened, 'ENVIRONMENT_OPEN_RESPONSE_MISSING', timeout=200)
        result = reply['body'].get('result') or {}
        require(result.get('ok') is True, 'ENVIRONMENT_OPEN_RPC_FAILED')
        link = result.get('value') or {}
        require(link.get('state') == 'ready' and link.get('project_id') and link.get('session_id')
                and link.get('binding_id') and link.get('version') == 1,
                'ENVIRONMENT_OPEN_NOT_READY_' + str(link.get('error_code')))
        self.session = link['session_id']
        row = self.sql('SELECT * FROM environment_links WHERE request_id=?', (link.get('request_id'),))
        require(bool(row) and row[0] == link, 'ENVIRONMENT_LINK_ROW_MISMATCH')
        self.binding = self.rpc('binding.get', {'binding_id': link['binding_id'], 'version': link['version']})
        require(self.binding.get('project_id') == link['project_id'] and self.binding.get('version') == 1,
                'NEW_PROJECT_BINDING_IDENTITY')
        require(self.sql('SELECT count(*) n FROM session_bindings')[0]['n'] == before + 1, 'NEW_SESSION_NOT_CREATED')
        native = self.rpc('session.get', {'session_id': self.session})
        require(native.get('native') and native.get('binding_id') == link['binding_id'], 'NATIVE_SESSION_IDENTITY')
        page.wait_gone(scope, code='ENVIRONMENT_PANEL_NOT_CLOSED', timeout=30)
        self.check('environment discovery -> NEW project/binding/native session -> authenticated helper',
                   link=link, target_root=self.binding.get('target_root'), native=True)

    def files(self):
        page = self.page
        self.file = 'fresh-browser-' + secrets.token_hex(8) + '.txt'
        initial = 'Actual fresh browser initial bytes ' + secrets.token_hex(16) + '\n'
        # Seeding is explicit setup RPC; opening, searching, editing and saving are real DOM.
        self.rpc('fs.write', {'session_id': self.session, 'path': self.file, 'operation_id': str(uuid4()),
                              'encoding': 'utf8', 'data': initial, 'expected_version': None})
        page.click_button('Open right sidebar', code='SIDEBAR_TOGGLE_MISSING')
        page.click_button('Files', code='FILES_TAB_MISSING')
        editor_selector = '.cm-content[contenteditable="true"]'
        def hit():
            return page.evaluate(js(
                'const hits=visible("[data-studio-search-hit]").filter(el=>el.textContent.indexOf(%s)>=0);'
                'if(hits.length!==1)return null;'
                'const button=hits[0].querySelector("button");'
                'return button?center(button):null;' % json.dumps(self.file)))
        # The TreePanel discards a search response whose session identity no
        # longer matches the panel's (a session switch remounts the pane and
        # can wipe the typed query mid-debounce), leaving "Loading..." with no
        # retry. Clearing and re-typing re-arms the search once the switch has
        # settled; the check itself is unchanged.
        pos = None
        for attempt in range(3):
            page.fill_input('input[placeholder="Name or content: text (bounded search)"]', self.file,
                            code='FILES_SEARCH_INPUT_MISSING')
            try:
                pos = self.wait_for(hit, 'FILES_SEARCH_HIT_NOT_UNIQUE', timeout=30)
                break
            except AssertionError:
                if attempt == 2:
                    raise
                self.report.setdefault('files_search_retries', []).append(attempt + 1)
                page.fill_input('input[placeholder="Name or content: text (bounded search)"]', '',
                                code='FILES_SEARCH_INPUT_MISSING')
                time.sleep(3)
        page.mouse_click(pos['x'], pos['y'])
        page.wait_selector(editor_selector, code='FILES_EDITOR_NOT_OPEN', timeout=60)
        self.wait_for(lambda: str(page.evaluate(js(
            'const el=document.querySelector(%s);return el?el.textContent:null;'
            % json.dumps(editor_selector))) or '').find(initial.strip()) >= 0,
            'FILES_EDITOR_CONTENT_MISSING', timeout=30)
        content = 'Actual fresh Files save 中文 ' + secrets.token_hex(24) + '\n'
        page.click_selector(editor_selector, code='FILES_EDITOR_NOT_CLICKABLE')
        page.select_all()
        page.insert_text(content)
        marker = len(self.network.ui_replies)
        page.click_button('Save', code='FILES_SAVE_BUTTON_MISSING')
        def saved():
            return next((item for item in self.network.ui_replies[marker:]
                         if item['path'] == '/sidebar/write'), None)
        reply = self.wait_for(saved, 'FILES_SAVE_RESPONSE_MISSING', timeout=45)
        require(reply['body'].get('ok') is True and (reply['body'].get('value') or {}).get('ok') is True,
                'FILES_SAVE_REJECTED')
        digest = hashlib.sha256(content.encode()).hexdigest()
        direct = None
        if self.observer is not None:
            direct = self.observer.observe(self.binding, [self.file])
            require(direct['files'][0]['sha256'] == digest, 'FILES_DIRECT_REMOTE_HASH_MISMATCH')
        read = self.rpc('fs.read', {'session_id': self.session, 'path': self.file})
        require(base64.b64decode(read['data']) == content.encode(), 'FILES_RPC_BYTES_MISMATCH')
        self.screenshot('04-files-saved.png')
        self.check('remote binding Files search/open/edit/Save -> product RPC bytes'
                   + (' + independent fresh container bytes' if direct else ''),
                   path=self.file, sha256=digest,
                   independent_container_read=bool(direct))
        # Exact rejection uses the product error code (handoff §2), exact ID + envelope type.
        # The product RPC bridge namespaces every StudioError as agent-studio/<code>
        # (packages/dsh-agent-studio/index.mjs), so the wire code is namespaced.
        rejected = self.rpc('fs.read', {'session_id': self.session, 'path': '../outside'},
                            expected_code='agent-studio/path-outside-binding')
        self.check('path escape rejected by exact request ID/type/code (agent-studio/path-outside-binding)',
                   rejection=rejected)
        self.sidebar_new_file()

    def sidebar_new_file(self):
        """E2E for the sidebar file-tree operations (fs.createFile/fs.readPage):
        driven through the page's own same-origin fetch — the exact wire the
        GUI file tree uses — with the taken-destination refusal and the
        independent container byte check."""
        page = self.page
        new_file = 'fresh-new-file-' + secrets.token_hex(6) + '.txt'
        created = self.wait_for(lambda: self.page_fetch('fs.createFile', {'path': '', 'name': new_file}),
                                'SIDEBAR_CREATE_FILE_MISSING', timeout=45)
        require(created.get('path', '').endswith(new_file), 'SIDEBAR_CREATE_FILE_BAD_PATH')
        duplicate = self.page_fetch('fs.createFile', {'path': '', 'name': new_file},
                                    expect_refusal=True)
        # The provider's create-if-absent refusal is E_EXISTS on the wire (the
        # helper's taken-destination code); the JSON route may also map stale
        # versions to 'conflict'.
        require(duplicate.get('code') in ('conflict', 'E_STALE_VERSION', 'E_EXISTS', 'file-exists'),
                'SIDEBAR_DUPLICATE_CREATE_REFUSED_WITH_' + str(duplicate.get('code')))
        page_response = self.page_fetch('fs.readPage', {'path': new_file, 'offset': 0})
        require(page_response.get('text') == '' and page_response.get('eof') is True,
                'SIDEBAR_READPAGE_NOT_EMPTY_EOF')
        direct = None
        if self.observer is not None:
            direct = self.observer.observe(self.binding, [new_file])
            require(direct['files'][0]['exists'] and direct['files'][0]['bytes'] == 0,
                    'SIDEBAR_NEW_FILE_CONTAINER_BYTES_MISMATCH')
        self.check('sidebar fs.createFile empty file -> duplicate refused without truncation'
                   ' -> fs.readPage empty/eof' + (' -> independent container bytes' if direct else ''),
                   path=new_file, duplicate_code=duplicate.get('code'),
                   independent_container_read=bool(direct))

    def page_fetch(self, method, payload, expect_refusal=False):
        """One /sidebar/api/<method> call from the page itself (cookie-carrying,
        same origin) — the browser-side counterpart of the smoke script."""
        payload_obj = {'sessionId': self.session, 'cwd': self.binding['target_root'], **payload}
        expression = ('return fetch("/sidebar/api/' + method + '",{method:"POST",'
                      'headers:{"content-type":"application/json"},'
                      'body:JSON.stringify(' + json.dumps(payload_obj) + ')})'
                      '.then(resp=>resp.json().then(b=>({status:resp.status,body:b})));')
        outcome = self.page.evaluate(js(expression), await_promise=True)
        body = outcome.get('body') or {}
        if expect_refusal:
            require(outcome.get('status') != 200 and body.get('ok') is not True,
                    'SIDEBAR_REFUSAL_EXPECTED_BUT_SUCCEEDED_' + method)
            return body.get('error') or {}
        require(outcome.get('status') == 200 and body.get('ok') is True,
                'SIDEBAR_' + re.sub(r'[^A-Za-z0-9]+', '_', method).upper() + '_REJECTED_'
                + str((body.get('error') or {}).get('code')))
        return body.get('value') or {}

    def terminal(self):
        page = self.page
        page.click_button('New tab', code='TERMINAL_NEW_TAB_MISSING')
        page.click_button('New terminal', code='TERMINAL_NEW_TERMINAL_MISSING')
        page.wait_attached('.xterm-helper-textarea', code='TERMINAL_WIDGET_NOT_ATTACHED', timeout=60)
        owned = self.wait_for(lambda: next((item for item in self.network.terminals
                                            if item['session_id'] == self.session), None),
                              'NATIVE_TERMINAL_CREATE_MISSING', timeout=60)
        operation = self.wait_for(lambda: next(iter(self.sql(
            "SELECT * FROM operation_records WHERE session_id=? AND kind='pty.open' ORDER BY rowid DESC LIMIT 1",
            (self.session,))), None), 'PTY_OPERATION_MISSING')
        proof_path = 'fresh-terminal-' + secrets.token_hex(8) + '.json'
        runner_path = 'fresh-terminal-runner-' + secrets.token_hex(8) + '.py'
        # Explicit setup RPC (the same seeding seam as the Files stage): place the
        # proof runner via fs.write, then type and execute only the short launch
        # command on the real keyboard. The nonce is still generated remotely at
        # execution time. Typing the ~700-char inline program here would exceed
        # the stage budget: every keystroke is a serial remote write (~0.5s
        # through the bound-helper SSH channel), so the command would execute
        # minutes after the last key.
        self.rpc('fs.write', {'session_id': self.session, 'path': runner_path,
                              'operation_id': str(uuid4()), 'encoding': 'utf8',
                              'data': terminal_program(proof_path), 'expected_version': None})
        command = 'python3 -I ' + runner_path
        require('\n' not in command and '\r' not in command, 'TERMINAL_COMMAND_MULTILINE')
        page.evaluate(js('const el=document.querySelector(%s);if(!el)return null;el.focus();return true;'
                         % json.dumps('.xterm-helper-textarea')))
        page.type_text(command)
        page.enter()
        def output_proof():
            result = self.rpc('task.read', {'session_id': self.session, 'operation_id': operation['operation_id']})
            output = ''.join(base64.b64decode(item['data']).decode(errors='replace')
                             for item in (result or {}).get('chunks', []))
            nonce = terminal_nonce(output)
            return (output, nonce) if nonce else None
        output, nonce = self.wait_for(output_proof, 'REMOTE_UNPREDICTABLE_NONCE_NOT_OUTPUT', timeout=90)
        require('FRESH_TERMINAL_CWD ' + self.binding['target_root'] in output, 'TERMINAL_REMOTE_CWD_MISSING')
        self.wait_for(lambda: any('FRESH_TERMINAL_PROOF ' + nonce in frame for frame in self.network.frames),
                      'BROWSER_WS_NONCE_NOT_RECEIVED', timeout=30)
        pid = operation.get('remote_pid')
        require(isinstance(pid, int) and pid > 1, 'REMOTE_PTY_PID_MISSING')
        direct = None
        if self.observer is not None:
            direct = self.observer.observe(self.binding, [proof_path], [pid], safe_text_paths=[proof_path])
            proof = json.loads(direct['files'][0]['text'])
            require(proof['nonce'] == nonce and proof['cwd'] == self.binding['target_root'],
                    'TERMINAL_DIRECT_REMOTE_PROOF_MISMATCH')
            process = direct['processes'][0]
            require(process['exists'] and process['cwd'] == self.binding['target_root']
                    and not process['coder_credentials_present'], 'TERMINAL_DIRECT_PROCESS_IDENTITY')
        self.screenshot('05-terminal-live.png')
        self.check('native Terminal keyboard -> remote-generated unpredictable nonce -> browser stream'
                   + (' + independent file/PID' if direct else ''),
                   terminal=owned, operation_id=operation['operation_id'], nonce=nonce,
                   independent_container=bool(direct))
        self.rpc('terminal/close', {'args': {'agentId': self.session, 'id': owned['id']}}, '/api')
        self.network.terminals.remove(owned)
        closed = self.rpc('operation.get', {'operation_id': operation['operation_id']})
        require(closed.get('state') == 'released', 'PTY_CLOSE_NOT_RELEASED')
        if direct is not None:
            before = direct['processes'][0]
            after = self.observer.observe(self.binding, [], [pid])['processes'][0]
            require(not after.get('exists') or after.get('state') == 'Z'
                    or after.get('start_tick') != before['start_tick'],
                    'PTY_CLEANUP_NOT_INDEPENDENTLY_CONFIRMED')
            self.check('native terminal close releases original PTY; direct PID/start_tick no longer live',
                       after=after)
        else:
            self.check('native terminal close releases original PTY (operation.get released; '
                       'no container identity for direct PID check)', operation_id=operation['operation_id'])

    def focus_composer(self, page):
        """Focus the native composer's Lexical editor. The composer rect spans
        its chip row ('Workspace Write', the model trigger, send); a center
        click lands on a BUTTON and never focuses the editor, so click the text
        region and verify the focus per attempt."""
        selector = '[contenteditable="true"][data-lexical-editor="true"]'
        for fraction in (0.3, 0.18, 0.5):
            pos = page.evaluate(js('const el=document.querySelector(%s);'
                                   'if(!el||!vis(el))return null;const r=el.getBoundingClientRect();'
                                   'return {x:r.x+28,y:r.y+r.height*%s};'
                                   % (json.dumps(selector), fraction)))
            require(isinstance(pos, dict) and pos, 'COMPOSER_NOT_CLICKABLE')
            page.mouse_click(pos['x'], pos['y'])
            try:
                self.wait_for(lambda: page.evaluate(js(
                    'return document.activeElement && document.activeElement.getAttribute("data-lexical-editor") === "true";')),
                    'COMPOSER_NOT_FOCUSED', timeout=2)
                return
            except AssertionError as error:
                if 'COMPOSER_NOT_FOCUSED' not in str(error):
                    raise
        raise AssertionError('COMPOSER_NOT_FOCUSED')

    def approve_mutation(self):
        """Answer one bound-mutating tool approval through the session UI.

        ask mode only: the click is the product's single-consumption approval
        (SC-12); a runaway approval loop is a defect, so the count is bounded.
        """
        if self.approvals_answered >= 50:
            raise AssertionError('MODEL_APPROVAL_LOOP_UNBOUNDED')
        self.approvals_answered += 1
        self.screenshot('08-model-approval-%02d.png' % self.approvals_answered, mask_inputs=True)
        try:
            self.page.click_button('Allow once', code='MODEL_APPROVAL_CLICK_FAILED')
        except AssertionError as error:
            # The button may vanish between has_button() and the click: the
            # approval was already consumed by a concurrent identical poll.
            if 'MODEL_APPROVAL_CLICK_FAILED' not in str(error):
                raise
        self.report['model_approvals'] = {'mode': 'ask', 'answered': self.approvals_answered}

    def answer_question(self):
        page = self.page
        self.screenshot('07-model-question.png', mask_inputs=True)
        outcome = page.evaluate(js(
            'const box=visible("[data-question-key]")[0];if(!box)return null;'
            'const input=Array.from(box.querySelectorAll("input,textarea")).filter(vis).find(el=>'
            '(el.getAttribute("placeholder")||"").indexOf("Type your answer")>=0);'
            'if(!input)return "no-text-input";'
            'const proto=input.tagName==="TEXTAREA"?window.HTMLTextAreaElement.prototype'
            ':window.HTMLInputElement.prototype;'
            'Object.getOwnPropertyDescriptor(proto,"value").set.call(input,'
            '"fresh browser acceptance answer 42");'
            'input.dispatchEvent(new Event("input",{bubbles:true}));return "filled";'))
        require(outcome == 'filled', 'QUESTION_UI_UNSUPPORTED_' + str(outcome))
        page.click_button('Submit', scope='[data-question-key]', code='QUESTION_SUBMIT_BUTTON_MISSING')
        self.question_answered = True
        self.report['model_question'] = {'answered': True, 'screenshot': '07-model-question.png'}

    def verify_model_configuration(self, final=False):
        info = self.rpc('model.describe', {}) or {}
        entry = validate_model_snapshot(self.model_state, info, self.authorization)
        snapshot = {'revision': info['revision'], 'settings_revision': info['settings_revision'],
                    'route_sha256': self.model_state['configured_route_sha256'],
                    'config_sha256': self.model_state['configured_config_sha256']}
        if final:
            captured = self.report.get('model_configuration') or {}
            require(captured.get('verified_at_start') is True
                    and all(captured.get(key) == value for key, value in snapshot.items()),
                    'REAL_MODEL_CONFIGURATION_CHANGED_DURING_RUN')
            captured['verified_at_end'] = True
        else:
            self.report['model_configuration'] = {**snapshot, 'verified_at_start': True,
                                                   'verified_at_end': False}
        return entry

    def model_request_row(self, request_id):
        rows = self.sql('SELECT * FROM model_requests WHERE request_id=?', (request_id,))
        if not rows:
            return None
        row = validate_model_request(rows[0], self.model_state)
        require(row.get('request_id') == request_id and row.get('session_id') == self.session,
                'REAL_MODEL_REQUEST_IDENTITY_MISMATCH')
        self.report.setdefault('model_request_revisions', {})[request_id] = {
            'revision': row['revision'], 'provider': row['provider'], 'model': row['model'],
            'state': row['state']}
        return row

    def model(self):
        page = self.page
        self.report['model_approvals'] = {'mode': self.bound_approval, 'answered': self.approvals_answered}
        state = self.model_state if isinstance(self.model_state, dict) else {}
        provider, model_id = state.get('provider'), state.get('model')
        require(isinstance(provider, str) and provider and isinstance(model_id, str) and model_id
                and state.get('configured_revision') is not None, 'REAL_MODEL_CONFIGURATION_REQUIRED')
        require(self.observer is not None, 'INDEPENDENT_REMOTE_OBSERVER_REQUIRED')
        entry = self.verify_model_configuration()
        display = entry.get('name') or model_id
        # The model-picker trigger can lose the race against composer
        # re-renders, so each open attempt is verified by its effect (a visible
        # radio) and retried; sections are optional in the picker popover.
        def picker_radio_visible():
            return page.evaluate(js('return visible("[role=menuitemradio]").length > 0;'))
        # The picker renders two shapes: a flat menuitemradio list, or a 'Model'
        # section whose submenu carries the items. Accept the open menu in
        # either shape, then select through whichever is present.
        opened = False
        for attempt in range(10):
            if attempt:
                page.press_key('Escape', 'Escape', 27)  # a strayed popover would toggle closed
                time.sleep(0.4)
            page.click_button('Select model', match='prefix', code='MODEL_PICKER_BUTTON_MISSING')
            try:
                # The trigger reports its own open state while the menu is
                # still rendering; keep the attempt alive for both.
                self.wait_for(lambda: page.evaluate(js(
                    'const open=Array.from(document.querySelectorAll("button"))'
                    '.some(x=>(x.getAttribute("aria-label")||"").indexOf("Select model")===0'
                    '&& (x.getAttribute("data-state")==="open" || x.getAttribute("aria-expanded")==="true"));'
                    'const radio=visible("[role=menuitemradio]").length > 0;'
                    'const section=visible("[role=menuitem]").some(x=>(x.textContent||"").trim().indexOf("Model")===0);'
                    'return open && (radio || section);')),
                    'MODEL_PICKER_NOT_OPEN', timeout=8)
                opened = True
                break
            except AssertionError as error:
                if 'MODEL_PICKER_NOT_OPEN' not in str(error):
                    raise
                continue
        require(opened, 'MODEL_PICKER_NOT_OPEN')
        try:
            page.click_radio(display, timeout=8, code='MODEL_PICKER_ITEM_MISSING_'
                             + re.sub(r'[^A-Za-z0-9]+', '_', display)[:40].upper())
        except AssertionError as error:
            if 'MODEL_PICKER_ITEM_MISSING' not in str(error):
                raise
            page.click_button('Model', match='prefix', code='MODEL_PICKER_SECTION_MISSING')
            page.click_radio(display, code='MODEL_PICKER_ITEM_MISSING_'
                             + re.sub(r'[^A-Za-z0-9]+', '_', display)[:40].upper())
        page.press_key('Escape', 'Escape', 27)  # close any strayed menu before typing
        # The picker's selection reaches the product through the native
        # /api/session/selectModel RPC (sessionController); the model_selections
        # row is only snapshotted at the authenticated Send (model-session.mjs).
        def selection_ack():
            return next((item for item in self.network.ui_replies
                         if item['path'] == '/api/session/selectModel'
                         and (item.get('request') or {}).get('payload', {}).get('args', {})
                         .get('request', {}).get('sessionId') == self.session
                         and (item.get('request') or {}).get('payload', {}).get('args', {})
                         .get('request', {}).get('model') == model_id), None)
        # Skeleton-first (2026-11-04): the product's documented native behavior is that
        # clicking the item that already is the saved default sends no selectModel; the
        # authenticated Send is the explicit admission. Treat the click-time RPC as
        # optional evidence, and prove the route later on the completed turn row instead.
        try:
            self.wait_for(selection_ack, 'NATIVE_MODEL_SELECTION_MISSING', timeout=10)
            selection_evidence = 'native-click-rpc'
        except AssertionError:
            selection_evidence = 'deferred-to-authenticated-send'
        self.report['model_selection_evidence'] = selection_evidence
        directory = 'live-code-' + secrets.token_hex(6)
        self.rpc('fs.mkdir', {'session_id': self.session, 'path': directory, 'operation_id': str(uuid4())})
        module = directory + '/intervals.py'
        test_file = directory + '/test_intervals.py'
        for path, content in [
                (module, 'def merge_intervals(intervals):\n    raise NotImplementedError'
                         '("Implement the real coding task")\n'),
                (test_file, TESTS_SOURCE)]:
            self.rpc('fs.write', {'session_id': self.session, 'path': path, 'operation_id': str(uuid4()),
                                  'encoding': 'utf8', 'data': content, 'expected_version': None})
        prompt = ('Real coding task in this remote binding. Implement ' + module +
                  ' merge_intervals(intervals): accept a sequence of (start,end) numeric pairs, '
                  'return sorted tuples merging overlaps and touching endpoints, never mutate input, '
                  'reject start>end with ValueError, empty input returns []. The output must be '
                  'new tuples/lists: never mutate or reorder the caller input sequence in place. '
                  'Read the file and tests in ' + directory + '; use native bound tools to edit only '
                  'intervals.py and execute python3 -B -m unittest discover -s ' + directory +
                  ' -p test_intervals.py. Do not modify tests or other files. Report actual test result. '
                  'No delegates or external agent CLI. '
                  'Tool paths are relative to the binding root: pass exactly ' + module + ' '
                  '(no leading slash) and exactly ' + test_file + '. Never pass /workspace/... or '
                  '/home/... absolute paths; the product rejects them as path-outside-binding. '
                  'The write tool takes the path in "file_path". '
                  'The task is NOT complete until two tool calls actually ran: '
                  '(1) the write or edit tool saved the implementation into ' + module + ', and '
                  '(2) the bash tool ran python3 -B -m unittest discover -s ' + directory +
                  ' -p test_intervals.py and you read its real output. '
                  'IMPORTANT: ' + module + ' already exists with a stub body, so a write to it '
                  'is refused (E_EXISTS) until you read it first — call the read tool on '
                  + module + ' before writing/editing it. '
                  'Pasting code in the chat without those calls does not satisfy the task.')
        self.focus_composer(page)
        page.select_all()
        page.insert_text(prompt)
        marker = len(self.network.ui_replies)
        page.click_button('Send message', code='SEND_BUTTON_MISSING')
        def prompt_reply():
            return next((item for item in self.network.ui_replies[marker:]
                         if item['path'] == '/api/session/prompt'), None)
        reply = self.wait_for(prompt_reply, 'REAL_MODEL_PROMPT_RESPONSE_MISSING', timeout=90)
        result = reply['body'].get('result') or {}
        require(result.get('ok') and result.get('value') == {'accepted': True}, 'REAL_MODEL_PROMPT_NOT_ACCEPTED')
        request = ((reply.get('request') or {}).get('payload') or {}).get('args', {}).get('request') or {}
        require(request.get('sessionId') == self.session, 'MODEL_SESSION_MISMATCH')
        require(isinstance(request.get('requestId'), str), 'MODEL_REQUEST_ID_MISSING')
        self.active_sessions.add(self.session)
        self.model_prompt_sent = True
        frames_before = len(self.network.frames)
        stop_seen = [False]
        def finished():
            if page.has_button('Allow once'):
                if self.bound_approval == 'ask':
                    # Approval mode: answering the session UI once is the
                    # product contract (SC-12); each click is one-call evidence.
                    self.approve_mutation()
                else:
                    # Red line: allow mode must never surface an approval; if
                    # it does, deployment policy and runtime disagree.
                    raise AssertionError('MODEL_TOOL_APPROVAL_REQUIRED_NOT_ESCALATED')
            if not self.question_answered and page.evaluate(js('return visible("[data-question-key]").length > 0;')):
                self.answer_question()
            if page.has_button('Stop generating'):
                stop_seen[0] = True
            row = self.model_request_row(request['requestId'])
            return row if row and row['state'] not in {'admitting', 'queued', 'running'} else None
        row = self.wait_for(finished, 'REAL_MODEL_TURN_TIMEOUT', timeout=self.args.model_timeout)
        require(row['state'] == 'completed',
                'REAL_MODEL_TURN_%s_%s' % (row['state'], row.get('error_code')))
        require(row.get('model') == model_id and row.get('provider') == provider,
                'MODEL_ROUTE_MISMATCH_%s_%s' % (row.get('provider'), row.get('model')))
        # Skeleton-first (2026-11-04): a 7B-class model may finish a turn with pasted code
        # or a rejected absolute path and no actual write. Re-prompt with a corrective,
        # path-explicit instruction a bounded number of times (as a real user would), then
        # still fail the run if the bound file was never written.
        def module_source():
            implemented = self.rpc('fs.read', {'session_id': self.session, 'path': module})
            return base64.b64decode(implemented['data']).decode('utf-8')

        def implementation_present():
            try:
                source = module_source()
                return 'NotImplementedError' not in source and 'def merge_intervals' in source
            except AssertionError:
                return False

        for attempt in range(3):
            if implementation_present():
                break
            correction = ('You have not written the implementation: ' + module +
                          ' still contains NotImplementedError. Do this now, in order: '
                          '(1) call the read tool on ' + module + ' (required before any write to '
                          'an existing file: the bound store refuses an unread create, '
                          'E_EXISTS), (2) call the edit tool to replace its whole body with the '
                          'correct merge_intervals implementation (file_path=' + module +
                          ', relative, no leading slash; absolute paths are rejected as '
                          'path-outside-binding), (3) call the bash tool to run '
                          'python3 -B -m unittest discover -s ' + directory +
                          ' -p test_intervals.py and report its real output. '
                          'Do not reply with code only.')
            self.focus_composer(page)
            page.select_all()
            page.insert_text(correction)
            marker2 = len(self.network.ui_replies)
            page.click_button('Send message', code='SEND_BUTTON_MISSING')
            reply2 = self.wait_for(
                lambda: next((item for item in self.network.ui_replies[marker2:]
                              if item['path'] == '/api/session/prompt'), None),
                'REAL_MODEL_PROMPT_RESPONSE_MISSING', timeout=90)
            result2 = reply2['body'].get('result') or {}
            require(result2.get('ok') and result2.get('value') == {'accepted': True},
                    'REAL_MODEL_PROMPT_NOT_ACCEPTED')
            request2 = ((reply2.get('request') or {}).get('payload') or {}).get('args', {}).get('request') or {}
            require(isinstance(request2.get('requestId'), str), 'MODEL_REQUEST_ID_MISSING')
            self.active_sessions.add(self.session)

            def finished2(target=request2):
                if page.has_button('Allow once'):
                    if self.bound_approval == 'ask':
                        self.approve_mutation()
                    else:
                        raise AssertionError('MODEL_TOOL_APPROVAL_REQUIRED_NOT_ESCALATED')
                row = self.model_request_row(target['requestId'])
                return row if row and row['state'] not in {'admitting', 'queued', 'running'} else None

            row2 = self.wait_for(finished2, 'REAL_MODEL_TURN_TIMEOUT', timeout=self.args.model_timeout)
            if row2['state'] != 'completed':
                # A corrective turn that failed at the native wire is a
                # no-progress attempt: keep the bounded loop going and let the
                # implementation gate below decide the outcome honestly.
                self.report.setdefault('model_wire_failures', []).append(
                    {'attempt': attempt + 1, 'error_code': row2.get('error_code')})
                self.active_sessions.discard(self.session)
                continue
            require(row2.get('model') == model_id and row2.get('provider') == provider,
                    'MODEL_ROUTE_MISMATCH_%s_%s' % (row2.get('provider'), row2.get('model')))
            request, row = request2, row2
        require(implementation_present(), 'MODEL_DID_NOT_WRITE_IMPLEMENTATION')
        self.active_sessions.discard(self.session)
        calls = self.sql('SELECT name,state FROM model_tool_calls WHERE request_id=?', (request['requestId'],))
        # Skeleton-first (2026-11-04): a tool call that returned an error is a finished
        # call -- the model sees the result and may retry (observed: a bad absolute path
        # rejected as path-outside-binding, then corrected). What the run must prove is
        # that every call reached a terminal state and at least one tool actually ran.
        require(bool(calls) and all(item['state'] in {'completed', 'failed'} for item in calls),
                'REAL_MODEL_TOOLS_NOT_COMPLETED')
        require(any(item['state'] == 'completed' for item in calls), 'REAL_MODEL_TOOLS_ALL_FAILED')
        stream = {'stop_button_seen': stop_seen[0],
                  'native_ws_frames_grew': len(self.network.frames) > frames_before}
        require(stream['stop_button_seen'] or stream['native_ws_frames_grew'],
                'STREAMING_RENDER_EVIDENCE_MISSING')
        direct = None
        if self.observer is not None:
            # Independent read-only execution of the model-produced module; no DSH/LLM mock.
            # sys.argv is reset BEFORE running the tests: the -c script's leftover
            # argv[1] (the directory) would otherwise be parsed by the test file's
            # unittest.main() as a test name ("module __main__ has no attribute
            # '/workspace/...'") and fail every run regardless of the code.
            verify = ('import os,runpy,sys; os.chdir(sys.argv[1]); sys.argv=["test_intervals.py"]; '
                      'sys.path.insert(0,os.getcwd()); '
                      'runpy.run_path("test_intervals.py",run_name="__main__")')

            def independent_tests():
                return subprocess.run(['docker', 'exec', '--user', '1000', self.observer.container,
                                       'python3', '-I', '-B', '-c', verify,
                                       self.binding['target_root'] + '/' + directory],
                                      capture_output=True, text=True, timeout=60)

            def tests_green(run_result):
                return run_result.returncode == 0 and re.search(r'Ran 4 tests', run_result.stderr) \
                    and '\nOK' in run_result.stderr

            # A 7B-class model can ship an implementation that fails its own
            # tests; the real unittest stderr is the honest feedback, so send
            # it back into the SAME session (bounded: 2 corrective turns) and
            # re-run the independent tests. Still failing = real_model failed
            # with the stderr attached, never a silent pass.
            corrections = []
            result = None
            for round_index in range(3):
                direct = self.observer.observe(self.binding, [module, test_file], safe_text_paths=[module])
                require(direct['files'][0]['exists'] and 'NotImplementedError' not in direct['files'][0]['text'],
                        'MODEL_DID_NOT_WRITE_IMPLEMENTATION')
                require(direct['files'][1]['sha256'] == hashlib.sha256(TESTS_SOURCE.encode()).hexdigest(),
                        'MODEL_MODIFIED_TESTS')
                result = independent_tests()
                after = self.observer.observe(self.binding, [test_file])
                require(after['files'][0]['sha256'] == hashlib.sha256(TESTS_SOURCE.encode()).hexdigest(),
                        'MODEL_MODIFIED_TESTS')
                if tests_green(result):
                    break
                if round_index == 2:
                    self.report['real_model'] = {'status': 'failed', 'request_id': request['requestId'],
                                                 'reason': 'independent remote unit tests failed after '
                                                           + str(len(corrections)) + ' corrective turn(s)',
                                                 'stderr_tail': result.stderr[-400:],
                                                 'corrections': corrections}
                    require(False, 'INDEPENDENT_MODEL_CODE_TESTS_FAILED')
                corrections.append({'round': round_index + 1, 'stderr_tail': result.stderr[-400:]})
                self.report['model_test_corrections'] = {'rounds': len(corrections),
                                                         'last_stderr_tail': result.stderr[-400:]}
                feedback = ('The remote unittest run is NOT green. Real unittest stderr (tail):\n'
                            + result.stderr[-900:]
                            + ('\nNOTE: the "module __main__ has no attribute ..." error means the -s '
                               'argument was an absolute /workspace/... path; unittest discover must '
                               'receive the RELATIVE directory.' if '__main__' in result.stderr else '')
                            + '\nFix ' + module + ' with the edit or write tool (relative path only; '
                              'the tests file must stay byte-identical). If the write is refused, '
                              'you must call the read tool on ' + module + ' first (unread files are '
                              'refused with E_EXISTS). Never mutate or reorder the caller input '
                              'sequence in place; build new tuples for the output. Then run EXACTLY: '
                              'python3 -B -m unittest discover -s ' + directory + ' -p test_intervals.py '
                              'with the bash tool (relative -s, never a /workspace/... prefix) and '
                              'report its real output. Do not ask questions; do not reply with code only.')
                self.focus_composer(page)
                page.select_all()
                page.insert_text(feedback)
                marker2 = len(self.network.ui_replies)
                page.click_button('Send message', code='SEND_BUTTON_MISSING')
                reply2 = self.wait_for(
                    lambda: next((item for item in self.network.ui_replies[marker2:]
                                  if item['path'] == '/api/session/prompt'), None),
                    'REAL_MODEL_PROMPT_RESPONSE_MISSING', timeout=90)
                result2 = reply2['body'].get('result') or {}
                require(result2.get('ok') and result2.get('value') == {'accepted': True},
                        'REAL_MODEL_PROMPT_NOT_ACCEPTED')
                request2 = ((reply2.get('request') or {}).get('payload') or {}).get('args', {}).get('request') or {}
                require(isinstance(request2.get('requestId'), str), 'MODEL_REQUEST_ID_MISSING')
                self.active_sessions.add(self.session)

                def finished2(target=request2):
                    if page.has_button('Allow once'):
                        if self.bound_approval == 'ask':
                            self.approve_mutation()
                        else:
                            raise AssertionError('MODEL_TOOL_APPROVAL_REQUIRED_NOT_ESCALATED')
                    if not self.question_answered and page.evaluate(js('return visible("[data-question-key]").length > 0;')):
                        self.answer_question()
                    if page.has_button('Stop generating'):
                        stop_seen[0] = True
                    row = self.model_request_row(target['requestId'])
                    return row if row and row['state'] not in {'admitting', 'queued', 'running'} else None

                row2 = self.wait_for(finished2, 'REAL_MODEL_TURN_TIMEOUT', timeout=self.args.model_timeout)
                if row2['state'] != 'completed':
                    # A corrective turn that itself failed at the native wire
                    # is a no-progress round: keep the independent test gate
                    # honest instead of masking the test failure with a wire
                    # error. The bounded round count still applies.
                    self.active_sessions.discard(self.session)
                    continue
                require(row2.get('model') == model_id and row2.get('provider') == provider,
                        'MODEL_ROUTE_MISMATCH_%s_%s' % (row2.get('provider'), row2.get('model')))
                request, row = request2, row2
                calls = self.sql('SELECT name,state FROM model_tool_calls WHERE request_id=?', (request['requestId'],))
                # A corrective turn may legitimately end in text only (the model
                # acknowledging the stderr without new edits); the independent
                # test rerun is the gate, not the tool-call count.
                require(all(item['state'] in {'completed', 'failed'} for item in calls),
                        'REAL_MODEL_TOOLS_NOT_COMPLETED')
                self.active_sessions.discard(self.session)
            independent = {'ran': True, 'stderr_tail': result.stderr[-400:],
                           'exit_code': result.returncode, 'test_count': 4, 'tests_unchanged': True,
                           'correction_rounds': len(corrections)}
        else:
            raise AssertionError('INDEPENDENT_REMOTE_OBSERVER_REQUIRED')
        self.screenshot('06-real-model-complete.png')
        self.report['real_model'] = {'status': ('passed' if self.endpoint_class == 'public-https-endpoint'
                                               else 'passed-loopback-fixture'),
                                     'request_id': request['requestId'],
                                     'provider': provider, 'model': model_id,
                                     'endpoint_class': self.endpoint_class, 'tools': calls,
                                     'stream': stream, 'independent': independent, 'direct': direct,
                                     'question_answered': self.question_answered}
        self.check('real native model UI Send -> streaming render -> completed tool-backed coding task'
                   + (' -> independent remote tests' if direct else ' -> RPC read-back of implementation'),
                   request_id=request['requestId'], test_count=4)

    def cancel(self):
        if self.report['real_model'].get('status') != 'passed':
            self.report['cancel'] = {'status': 'not-exercised',
                                     'reason': 'real model turn not exercised'}
            return
        page = self.page
        prompt = ('Start a long reply for the fresh browser cancel check. Count from 1 to 5000, '
                  'one number per line, no tools, do not finish early.')
        self.focus_composer(page)
        page.select_all()
        page.insert_text(prompt)
        marker = len(self.network.ui_replies)
        page.click_button('Send message', code='CANCEL_SEND_BUTTON_MISSING')
        def accepted():
            reply = next((item for item in self.network.ui_replies[marker:]
                          if item['path'] == '/api/session/prompt'), None)
            if reply is None:
                return None
            result = reply['body'].get('result') or {}
            request = ((reply.get('request') or {}).get('payload') or {}).get('args', {}).get('request') or {}
            if not result.get('ok'):
                return 'rejected'
            return request.get('requestId')
        request_id = self.wait_for(accepted, 'CANCEL_PROMPT_NOT_ACCEPTED', timeout=90)
        require(request_id != 'rejected', 'CANCEL_PROMPT_REJECTED')
        self.active_sessions.add(self.session)
        def row_terminal():
            row = self.model_request_row(request_id)
            return row if row and row['state'] not in {'admitting', 'queued', 'running'} else None
        def stoppable():
            return page.button_center('Stop generating') or ('done' if row_terminal() else None)
        outcome = self.wait_for(stoppable, 'CANCEL_STOP_OR_COMPLETION_MISSING', timeout=120)
        if outcome == 'done':
            self.active_sessions.discard(self.session)
            self.report['cancel'] = {'status': 'not-exercised',
                                     'reason': 'turn completed before the stop control appeared',
                                     'request_id': request_id}
            return
        page.mouse_click(outcome['x'], outcome['y'])
        row = self.wait_for(row_terminal, 'CANCEL_TERMINAL_STATE_MISSING', timeout=120)
        require(row['state'] in {'cancelled', 'completed'}, 'CANCEL_STATE_' + str(row['state']))
        require(not page.has_button('Stop generating'), 'CANCEL_UI_NOT_IDLE')
        self.active_sessions.discard(self.session)
        self.report['cancel'] = {'status': 'cancelled' if row['state'] == 'cancelled'
                                 else 'completed-before-stop', 'state': row['state'],
                                 'request_id': request_id}
        self.check('model stream cancel requested -> turn reached terminal state -> UI idle',
                   state=row['state'])

    # -- orchestration ------------------------------------------------------

    def run(self):
        chrome = None
        proxy = None
        try:
            if self.args.no_proxy:
                # CDP-level allowlist enforcement: every request is visible in
                # the ledger and anything off the allowlisted origins is
                # reported as unexpected (run-failing). Chromium 131
                # headless_shell's HTTP-proxy connection pool can wedge after
                # a proxied websocket drops, starving all later fetches — the
                # connection-level guard is degraded to observation + report.
                allowed = {self.origin, self.coder_origin}
            else:
                proxy = AllowlistProxy({self.origin, self.coder_origin}, self.report)
                proxy.start()
                allowed = {self.origin, self.coder_origin}
            chrome = Chrome(self.args.browser, self.args.out / 'chrome-profile',
                            proxy.port if proxy is not None else None)
            self.devtools = chrome.devtools
            self.network = NetworkObserver(self.devtools, self.ledger, self.report, self.scrub,
                                           allowed, proxy)
            self.page = Page(self.devtools, self.scrub)
            self.page.drain = self.drain
            try:
                self.auth()
                self.open_environment()
                self.files()
                self.terminal()
                if self.evidence_scope == 'model-independent':
                    self.model()
                    self.cancel()
                else:
                    self.report['unverified'] += ['real-model', 'independent-model-tests', 'model-cancel']
                self.drain()
                if self.evidence_scope == 'model-independent':
                    # Last runtime snapshot before local-only guard/result classification.
                    self.verify_model_configuration(final=True)
                guard = []
                if self.report['network_guard_errors'] or self.report['external_websockets']:
                    guard.append('NETWORK_GUARD_FAILURE')
                if self.report['page_errors']:
                    guard.append('UNEXPECTED_PAGE_ERROR')
                # Teardown races on long-lived event streams surface as proxy TimeoutError;
                # they are not product hangs. Any other proxy error still fails the run.
                proxy_failures = [error for error in self.report['proxy_errors']
                                  if (error.get('kind') or '') != 'TimeoutError']
                if proxy_failures:
                    guard.append('PROXY_FAILURE')
                if self.report['cdp_guard_refusals']:
                    guard.append('CDP_GUARD_REFUSAL')
                unexpected = self.ledger.unexpected()
                if unexpected:
                    guard.append('UNEXPECTED_BROWSER_OR_RPC_FAILURE')
                if guard and self.report['result'] != 'failed':
                    self.report['result'] = 'failed'
                    first = unexpected[0] if unexpected else None
                    self.report['failure'] = {'kind': 'GuardFailure', 'error': guard[0], 'all': guard,
                                              'first_unexpected': {
                                                  'path': first['path'], 'type': first['request_type'],
                                                  'method': first['method'], 'code': first.get('code'),
                                                  'status': first.get('status')} if first else None}
                elif self.report['result'] != 'failed':
                    self.report['result'] = acceptance_result(self.report, self.evidence_scope)
                    if self.endpoint_class == 'loopback-offline-fixture':
                        self.report['unverified'] += ['public-https-model', 'model-cancel']
            except Exception as error:
                self.report['result'] = 'failed'
                self.report['failure'] = {'kind': type(error).__name__, 'error': self.scrub.text(error)}
                self.report['failure_screenshot'] = str(self.args.out / 'failure.png')
                # A failure after the real-model prompt was accepted is a model
                # phase failure: the report must say so instead of leaving the
                # misleading pre-phase 'not-exercised' placeholder.
                if self.model_prompt_sent and self.report['real_model'].get('status') == 'not-exercised':
                    self.report['real_model'] = {'status': 'failed',
                                                 'reason': self.scrub.text(error)[:400],
                                                 'failure_kind': type(error).__name__}
                try:
                    self.page.screenshot(self.args.out / 'failure.png', mask_inputs=True)
                    self.report['failure_dom'] = self.scrub.text(self.page.body_text())[:12000]
                except Exception as screenshot_error:
                    self.report['screenshot_failure'] = type(screenshot_error).__name__
            finally:
                # All product cleanup happens while the browser is still alive.
                for session in list(self.active_sessions):
                    try:
                        self.rpc('session/cancel', {'args': {'request': {'sessionId': session}}}, '/api')
                        self.report['cleanup'].append({'kind': 'model-cancel', 'session_id': session, 'ok': True})
                    except Exception as error:
                        self.report['cleanup'].append({'kind': 'model-cancel', 'ok': False,
                                                       'error': self.scrub.text(error)})
                for terminal in list(self.network.terminals):
                    try:
                        self.rpc('terminal/close', {'args': {'agentId': terminal['session_id'],
                                                             'id': terminal['id']}}, '/api')
                        self.report['cleanup'].append({'kind': 'terminal-close', 'id': terminal['id'], 'ok': True})
                    except Exception as error:
                        self.report['cleanup'].append({'kind': 'terminal-close', 'ok': False,
                                                       'error': self.scrub.text(error)})
                try:
                    for cookie in self.devtools.call('Network.getCookies', urls=[self.origin]).get('cookies', []):
                        self.scrub.add(cookie.get('value'))
                except Exception:
                    pass
                if any(item.get('ok') is False for item in self.report['cleanup']):
                    self.report['result'] = 'failed'
                self.drain()
        except Exception as error:
            self.report['result'] = 'failed'
            self.report['failure'] = {'kind': type(error).__name__, 'error': self.scrub.text(error)}
        finally:
            if chrome is not None:
                chrome.close()
            if proxy is not None:
                proxy.stop()
            self.report['requests'] = self.ledger.entries
            self.report['unexpected_requests'] = [
                {'id': (item.get('rejection_identity') or {}).get('id'), 'path': item['path'],
                 'type': item['request_type'], 'method': item['method'], 'code': item.get('code'),
                 'status': item.get('status')} for item in self.ledger.unexpected()]
            self.write_report()
        print(json.dumps({'result': self.report['result'], 'checks': len(self.report['checks']),
                          'real_model': self.report['real_model']['status'],
                          'model_endpoint_class': self.endpoint_class,
                          'report': str(self.args.out / 'browser.json')}), flush=True)
        return 0 if self.report['result'] in {'passed-model-independent', 'passed-browser-only',
                                              'passed-loopback-fixture'} else 1

    def write_report(self):
        clean = self.scrub.clean(self.report)
        text = json.dumps(clean, ensure_ascii=False, indent=2, default=str)
        require(not any(secret in text for secret in self.scrub.secrets), 'ARTIFACT_SECRET_SCAN_FAILED')
        target = self.args.out / 'browser.json'
        target.write_text(text + '\n')
        target.chmod(0o600)
        lines = ['# Fresh actual browser acceptance', '',
                 '- Result: **' + str(clean.get('result')) + '**',
                 '- Evidence scope: **' + str(clean.get('evidence_scope')) + '**',
                 '- Full product acceptance: **false** (real coding CLI not exercised).',
                 '- Real model: **' + str((clean.get('real_model') or {}).get('status')) + '**',
                 '- Model endpoint class: **' + str(clean.get('model_endpoint_class')) + '**',
                 '- ' + str(clean.get('model_endpoint_note')),
                 '- External agent CLI: not exercised.', '- ' + str(clean.get('trace_gap')), '',
                 '## Proven checks']
        lines += ['- ' + item['name'] for item in clean.get('checks', [])]
        if 'cancel' in clean:
            lines += ['- Cancel: ' + json.dumps(clean['cancel'], ensure_ascii=False)]
        if 'failure' in clean:
            lines += ['', '## Failure', '```json',
                      json.dumps(clean['failure'], ensure_ascii=False), '```',
                      'Failure screenshot (scene kept, nothing cleaned): '
                      + str(clean.get('failure_screenshot'))]
        lines += ['', '## Scope notes',
                  'Offline fixtures and unit tests are not evidence for a real model or CLI.',
                  'A loopback offline-protocol-fixture authorization only admits the local plain-http',
                  'endpoint through the product seam; it never vouches for a public https endpoint.',
                  'Local probe setup seeds scratch files via RPC; Files search/open/edit/save are browser DOM.',
                  'Direct remote evidence uses the fresh manifest container identity, independent of DSH RPC.',
                  'All terminal/model cleanup occurs before the browser exits.', '']
        (self.args.out / 'report.md').write_text('\n'.join(lines))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=FRESH / 'dsh')
    parser.add_argument('--out', type=Path,
                        default=OUT / ('run-' + time.strftime('%Y%m%d-%H%M%S') + '-' + secrets.token_hex(3)))
    parser.add_argument('--browser', default=default_browser())
    parser.add_argument('--no-proxy', action='store_true',
                        help='Skip the connection-level allowlist proxy (Chromium 131 headless_shell '
                             'proxy pool can wedge after a proxied websocket drop); the allowlist is '
                             'then enforced at CDP level and any off-allowlist request fails the run.')
    parser.add_argument('--model-timeout', type=int, default=600)
    parser.add_argument('--evidence-scope', choices=('model-independent', 'browser-only'),
                        default='model-independent',
                        help='Default requires a configured public HTTPS model and independent remote tests; '
                             'browser-only is a separately labeled smoke, never model acceptance.')
    parser.add_argument('--allow-loopback-fixture', action='store_true',
                        help='Explicit development-only opt-in; success is passed-loopback-fixture, '
                             'never a public HTTPS model PASS.')
    parser.add_argument('--live-ready', action='store_true',
                        help='Explicit Lead live-ready acknowledgement, never use before authorization.')
    args = parser.parse_args()
    require(args.live_ready, 'WAIT_FOR_LEAD_LIVE_READY')
    try:
        return Probe(args).run()
    except Exception as error:
        # Startup diagnostics never echo manifest/auth URLs or subprocess output.
        print(json.dumps({'result': 'startup-failed', 'kind': type(error).__name__,
                          'error': Sanitizer().text(error)}), flush=True)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
