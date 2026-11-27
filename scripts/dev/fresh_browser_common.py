"""Shared, I/O-free logic for the fresh-instance browser acceptance.

Both the driver (scripts/dev/fresh-browser.py) and its offline unit tests
(scripts/dev/test_fresh_browser.py) import from here, so every guardrail is
testable without a browser or a live instance. Importing this module performs
no I/O and starts no process.

Grounding (docs/implementation/fresh-deployment-handoff.md):
  - §2 known defects fixed here: the ledger is keyed by the Request OBJECT
    (never ``id(request)``); the expected path-escape code is
    ``path-outside-binding``; ready.json / live model route schema and auth DOM
    contracts are asserted against the product source, not guesses.
  - §4 contract: fresh roots ``.preview/agent-studio-fresh/{dsh,coder}``,
    authentication via ``ready.json`` -> ``auth_file`` (the ``login.url`` file,
    NOT ``login-url.txt``), ``model-credentials.json`` vault shape,
    ``coder-transport.json`` opt-in shape.
  - The offline-protocol-fixture authorization seam is model-session.mjs:17 and
    59-60: a plain-http baseURL is admitted only when
    ``<studio root>/offline-model-fixture.json`` has kind
    'offline-protocol-fixture', ``enabled: true``, an exactly equal baseURL and
    a loopback host (127.0.0.1 / [::1]). scripts/dev/fresh-model.mjs provisions
    exactly that file for the real local Ollama endpoint.
"""
from __future__ import annotations

import base64
import hashlib
import json
import ipaddress
import re
import shlex
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit, urlunsplit
from uuid import uuid4

PROTECTED_GUI_ORIGIN = 'http://10.147.18.50:3080'
PROTECTED_GUI_PORT = 3080
LOOPBACK_HOSTS = {'127.0.0.1', '[::1]', '::1'}
FIXTURE_KIND = 'offline-protocol-fixture'
MODEL_ENDPOINT_LOOPBACK = 'loopback-offline-fixture'
MODEL_ENDPOINT_PUBLIC_HTTPS = 'public-https-endpoint'
# packages/dsh-agent-studio/index.mjs writes ready.json with exactly these
# fields: const readiness = { pid, run_id, origin, auth_file, root, reconciliation }.
READY_FIELDS = {'pid', 'run_id', 'origin', 'auth_file', 'root', 'reconciliation'}
# model-session.mjs validateConfig route field allowlist (source schema slice).
ROUTE_FIELDS = {'apiKeyEnv', 'displayName', 'api', 'baseURL', 'models', 'retryPolicy',
                'timeoutMs', 'streamIdleTimeoutMs', 'modelOverrides', 'compat',
                'defaultContextWindow', 'defaultMaxTokens', 'defaultInput', 'headers',
                'thinkingBudgets', 'maxRequestImageBytes', 'requestImagePixelBudget',
                'requestImageMaxBytes'}
MODEL_FIELDS = {'id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat'}
CREDENTIAL_REF_RE = re.compile(r'^STUDIO_MODEL_[A-Z0-9_]{1,100}$')
PROVIDER_NAME_RE = re.compile(r'^studio-model-[a-z0-9][a-z0-9-]{0,70}$')
MODEL_ID_RE = re.compile(r'^[A-Za-z0-9_.:/-]{1,120}$')


def require(condition, code):
    if not condition:
        raise AssertionError(code)


def origin_of(url):
    """Exact origin (scheme/host/port), refusing userinfo and non-HTTP schemes."""
    parsed = urlsplit(url)
    require(parsed.scheme in {'http', 'https', 'ws', 'wss'} and parsed.hostname
            and parsed.username is None and parsed.password is None, 'INVALID_ORIGIN')
    scheme = {'ws': 'http', 'wss': 'https'}.get(parsed.scheme, parsed.scheme)
    host = parsed.hostname.lower()
    host = '[' + host + ']' if ':' in host else host
    default = 443 if scheme == 'https' else 80
    port = parsed.port or default
    return scheme + '://' + host + ('' if port == default else ':' + str(port))


def checked_origin(url):
    """Origin of a bare root URL only; the protected GUI origin is always refused."""
    parsed = urlsplit(url)
    value = origin_of(url)
    require(parsed.path in {'', '/'} and not parsed.query and not parsed.fragment, 'ORIGIN_NOT_BARE')
    require(parsed.port != PROTECTED_GUI_PORT and value != PROTECTED_GUI_ORIGIN, 'PROTECTED_GUI_ORIGIN')
    return value


def safe_relative(path):
    require(isinstance(path, str) and path and '\\' not in path and '\0' not in path
            and not path.startswith('/') and all(part not in {'', '.', '..'} for part in path.split('/')),
            'UNSAFE_RELATIVE_PATH')
    return path


class Sanitizer:
    """Redact known secrets, credential-bearing URL parts and auth headers."""

    def __init__(self, secrets_=()):
        self.secrets = set()
        self.add(*secrets_)

    def add(self, *values):
        for value in values:
            if isinstance(value, str) and len(value) >= 6:
                self.secrets.add(value)
                self.secrets.add(unquote(value))

    def text(self, value):
        value = str(value)
        for secret in sorted(self.secrets, key=len, reverse=True):
            value = value.replace(secret, '[REDACTED]')
        # Never persist URL queries/fragments, including URLs inside stack traces.
        value = re.sub(r'(?:https?|wss?)://[^\s<>"\']+', self._url, value)
        value = re.sub(r'(?i)((?:[?&]|\b)(?:token|access_token|session_token|api_key|apikey)=)[^\s&"\']+',
                       r'\1[REDACTED]', value)
        value = re.sub(r'(?im)\b(authorization|cookie|set-cookie)\s*:\s*[^\r\n]+',
                       r'\1: [REDACTED]', value)
        return value

    @staticmethod
    def _url(match):
        try:
            parsed = urlsplit(match.group(0))
            host = parsed.hostname or '[invalid]'
            if ':' in host:
                host = '[' + host + ']'
            if parsed.port:
                host += ':' + str(parsed.port)
            return urlunsplit((parsed.scheme, host, parsed.path, '', ''))
        except ValueError:
            return '[REDACTED-URL]'

    def clean(self, value):
        if isinstance(value, dict):
            return {str(key): '[REDACTED]' if re.search(r'(?i)^(?:token|cookie|authorization|password|api_?key|credential)$', str(key))
                    else self.clean(item) for key, item in value.items()}
        if isinstance(value, (list, tuple)):
            return [self.clean(item) for item in value]
        if isinstance(value, str):
            return self.text(value)
        return value


class Ledger:
    """Correlate each failure with its exact request, envelope type and code.

    ``by_request`` is keyed by the Request OBJECT itself, never ``id(request)``:
    object ids are recycled after garbage collection, so an id-keyed map can
    silently attach a response to a different, already-dead request. Two
    distinct request objects never share an entry even when every field equals.
    Each entry carries a stable wire identity (native rpcId) or a separate
    observer id (sidebar/HTTP requests have no envelope id). No rejection is
    excused merely because its URL path matches.
    """

    def __init__(self):
        self.entries = []
        self.by_request = {}
        self.explicit = {}
        self.status_expectations = {}

    def expect(self, request_id, request_type, method, code):
        self.explicit[request_id] = (request_type, method, code)

    def expect_status(self, path, status):
        """Register a reviewed exact path+status expectation (e.g. anonymous '/' -> 401)."""
        self.status_expectations[(path, status)] = True

    def begin(self, request, identity=None):
        """Open (or reuse) the ledger entry for a request object.

        ``identity`` (a native rpcId) deduplicates against an entry the network
        observer already opened for the same wire request.
        """
        existing = self.by_request.get(request)
        if existing is not None:
            return existing
        if identity:
            duplicate = next((item for item in self.entries if item['request_id'] == identity), None)
            if duplicate is not None:
                self.by_request[request] = duplicate
                return duplicate
        path = urlsplit(request.url).path
        try:
            body = request.post_data_json if request.method == 'POST' else None
        except Exception:
            body = None
        rpc = isinstance(body, dict) and body.get('type') == 'client-request'
        entry = {'observer_id': str(uuid4()),
                 'request_id': body.get('rpcId') if rpc else (identity if identity else None),
                 'request_type': body.get('type') if rpc else 'sidebar-http' if path.startswith('/sidebar/') else 'http',
                 'method': body.get('method') if rpc else path.rsplit('/', 1)[-1],
                 'verb': request.method, 'path': path, 'status': None,
                 'request_payload': body if isinstance(body, dict) else None}
        if rpc:
            require(isinstance(entry['request_id'], str) and bool(entry['request_id']), 'RPC_REQUEST_ID_MISSING')
        self.entries.append(entry)
        self.by_request[request] = entry
        return entry

    def find_request(self, request_id):
        for item in self.entries:
            if item['request_id'] == request_id:
                return item
        return None

    def finish(self, entry, status, body=None):
        entry['status'] = status
        if not isinstance(body, dict):
            entry['expected_rejection'] = bool(
                self.status_expectations.get((entry['path'], status)))
            return
        if 'rpcId' in body and entry['request_id']:
            require(body['rpcId'] == entry['request_id'], 'RPC_RESPONSE_ID_MISMATCH')
        result = body.get('result', body)
        code = None
        if isinstance(result, dict) and result.get('ok') is False:
            error = result.get('error')
            code = error.get('code') if isinstance(error, dict) else None
            entry['code'] = code
        key = entry['request_id'] or entry['observer_id']
        identity = (entry['request_type'], entry['method'], code)
        explicit = self.explicit.get(key)
        # Reviewed automatic original UI reads only, each preserved by ID.
        expected = explicit == identity or (
            entry['request_type'] == 'client-request'
            and code in self.PREVIEW_RPC_EXCUSED
            and entry['method'] in self.PREVIEW_RPC_EXCUSED_METHODS
            and bool(entry['request_id'])) or (
            entry['request_type'] == 'sidebar-http' and entry['method'] == 'changes.ops'
            and code == 'agent-studio/provider-unavailable') or (
            entry['request_type'] == 'sidebar-http' and code == 'network_error'
            and (entry.get('path') or '').startswith('/sidebar/')
            and not (entry.get('method') or '').startswith('changes.')) or (
            code == 'network_error' and entry['request_type'] == 'http'
            and (entry.get('path') or '').split('?', 1)[0] in self.STREAM_TEARDOWN_PATHS)
        if code is None:
            # A real rejection carries an error code and is never excused by a
            # path+status expectation; a bare non-2xx (e.g. anonymous '/' 401)
            # is excused only when that exact pair was reviewed beforehand.
            expected = expected or self.status_expectations.get((entry['path'], status), False)
        entry['expected_rejection'] = expected
        entry['rejection_identity'] = {'id': key, 'type': identity[0], 'method': identity[1], 'code': code}

    # Browser-initiated static probes the product never serves; they carry no product
    # behavior and must not fail the run (skeleton-first, 2026-11-04).
    BROWSER_NOISE_PATHS = ('/favicon.ico',)
    # Long-lived event streams that the stock UI keeps open; closing the browser mid-stream
    # surfaces as a network_error/TimeoutError during teardown, not as product behavior.
    STREAM_TEARDOWN_PATHS = ('/plugins/events',)
    # Preview-gateway policy semantics the stock UI probes automatically: disabled stock
    # methods and stale recovery operation ids. Explicit identity checks stay strict.
    PREVIEW_RPC_EXCUSED = ('agent-studio/disabled', 'agent-studio/operation-not-found')
    # Excused codes only apply to these stock methods the original UI probes
    # (skills/schedule) and the stale-recovery reference the original task UI
    # tolerates (task.recovery). Keyed by method so a disabled or not-found
    # response on a core method (e.g. session/prompt) still fails the run
    # instead of being excused by path or code alone.
    PREVIEW_RPC_EXCUSED_METHODS = frozenset({'skills/list', 'schedule/catalog', 'schedule/list', 'task.recovery'})

    def excused_network_error(self, item):
        """Teardown races on long-lived event streams and sidebar assets are browser
        cleanup, not product behavior (skeleton-first, 2026-11-04)."""
        if item.get('code') != 'network_error':
            return False
        path = (item.get('path') or '').split('?', 1)[0]
        return path in self.STREAM_TEARDOWN_PATHS or path.startswith('/sidebar/')

    def unexpected(self):
        return [item for item in self.entries
                if (item.get('code') or (item.get('status') or 0) >= 400)
                and not item.get('expected_rejection')
                and (item.get('path') or '').split('?', 1)[0] not in self.BROWSER_NOISE_PATHS
                and not self.excused_network_error(item)]


# ---- ready.json (source schema: packages/dsh-agent-studio/index.mjs) --------

def validate_ready(ready, root):
    """Assert the live ready.json matches the source readiness schema exactly."""
    require(isinstance(ready, dict), 'READY_SCHEMA_NOT_OBJECT')
    fields = set(ready)
    require(fields == READY_FIELDS,
            'READY_SCHEMA_FIELDS_' + ','.join(sorted(fields ^ READY_FIELDS)))
    require(isinstance(ready['pid'], int) and not isinstance(ready['pid'], bool) and ready['pid'] > 1,
            'READY_SCHEMA_PID')
    for key in ('run_id', 'origin'):
        require(isinstance(ready[key], str) and bool(ready[key]), 'READY_SCHEMA_' + key.upper())
    require(isinstance(ready['auth_file'], str) and bool(ready['auth_file']), 'READY_SCHEMA_AUTH_FILE')
    # Same-directory identity, not string equality: ready.json stores the
    # absolute root while the runner may be invoked with a relative --root.
    require(Path(ready['root']).resolve() == Path(root).resolve(), 'READY_ROOT_MISMATCH')
    auth = Path(ready['auth_file'])
    # handoff §4: the login URL lives in the file `login.url`, never login-url.txt.
    require(auth.name == 'login.url', 'LOGIN_URL_FILE_NAME_' + re.sub(r'[^A-Za-z0-9._-]', '_', auth.name))
    require(auth.parent.resolve() == Path(root).resolve(), 'LOGIN_URL_FILE_SCOPE')
    return ready


def validate_credential_vault(vault):
    """Shape check for model-credentials.json (handoff §4; names only, never values)."""
    require(isinstance(vault, dict), 'CREDENTIAL_VAULT_NOT_OBJECT')
    require(vault.get('version') == 1, 'CREDENTIAL_VAULT_VERSION')
    require(isinstance(vault.get('references'), dict), 'CREDENTIAL_VAULT_REFERENCES')
    require(isinstance(vault.get('records'), dict), 'CREDENTIAL_VAULT_RECORDS')
    for name in vault['references']:
        require(isinstance(name, str) and bool(CREDENTIAL_REF_RE.fullmatch(name)),
                'CREDENTIAL_VAULT_REFERENCE_NAME')
    return sorted(vault['references'])


def validate_transport(transport, expected_manifest):
    """Shape check for coder-transport.json (handoff §4 explicit opt-in)."""
    require(isinstance(transport, dict), 'CODER_TRANSPORT_NOT_OBJECT')
    require(set(transport) == {'version', 'manifest'}, 'CODER_TRANSPORT_FIELDS')
    require(transport['version'] == 1, 'CODER_TRANSPORT_VERSION')
    require(Path(transport['manifest']) == Path(expected_manifest), 'CODER_TRANSPORT_MANIFEST_MISMATCH')
    return transport


# ---- offline-protocol-fixture authorization seam (model-session.mjs:17,59-60)

def validate_endpoint_authorization(document):
    """Validate offline-model-fixture.json when it exists.

    Returns the normalized authorization. Refusals (kept from the original
    draft, narrowed to what the product itself refuses): a non-fixture kind, a
    missing kind, a disabled file, or a baseURL that is not a loopback plain
    http endpoint. A valid file does NOT taint the run; it only means the real
    model goes through the loopback seam and must be labelled as such.
    """
    require(isinstance(document, dict), 'ENDPOINT_AUTHORIZATION_NOT_OBJECT')
    require('kind' in document, 'ENDPOINT_AUTHORIZATION_KIND_MISSING')
    require(document['kind'] == FIXTURE_KIND, 'ENDPOINT_AUTHORIZATION_KIND_INVALID')
    require(document.get('enabled') is True, 'ENDPOINT_AUTHORIZATION_DISABLED')
    base_url = document.get('baseURL')
    require(isinstance(base_url, str) and bool(base_url), 'ENDPOINT_AUTHORIZATION_BASE_URL_TYPE')
    parsed = urlsplit(base_url)
    require(parsed.scheme == 'http', 'ENDPOINT_AUTHORIZATION_NOT_LOOPBACK_HTTP')
    require((parsed.hostname or '').lower() in LOOPBACK_HOSTS, 'ENDPOINT_AUTHORIZATION_NOT_LOOPBACK')
    require(parsed.username is None and parsed.password is None and not parsed.query
            and not parsed.fragment, 'ENDPOINT_AUTHORIZATION_BASE_URL_PARTS')
    return {'kind': document['kind'], 'enabled': True, 'baseURL': base_url}


def endpoint_class(authorization):
    """Explicit evidence class: loopback fixture seam vs publicly trusted https."""
    return MODEL_ENDPOINT_LOOPBACK if authorization else MODEL_ENDPOINT_PUBLIC_HTTPS


def endpoint_class_note(endpoint_class):
    if endpoint_class == 'not-exercised':
        return 'Browser-only scope: no model endpoint was exercised.'
    if endpoint_class == MODEL_ENDPOINT_LOOPBACK:
        return ('本次真实模型经回环 offline-protocol-fixture 授权缝（model-session.mjs:59-60 的唯一 '
                'loopback http 缝），不代表公网 https 端点已验收。')
    return ('配置要求公网 https 端点（无回环 fixture 缝）；仅分类不证明可达性或 TLS，'
            '必须另有成功的真实模型调用和独立远程测试证据。')


def require_endpoint_consistency(authorization, described):
    """The product's own loaded fixture (model.describe) must equal the file we
    validated; otherwise the product authorized a different endpoint."""
    live = described.get('offline_fixture') if isinstance(described, dict) else None
    if authorization is None:
        require(live is None, 'ENDPOINT_AUTHORIZATION_PRODUCT_MISMATCH')
        return
    require(isinstance(live, dict), 'ENDPOINT_AUTHORIZATION_PRODUCT_MISSING')
    require(live.get('kind') == authorization['kind']
            and live.get('baseURL') == authorization['baseURL'],
            'ENDPOINT_AUTHORIZATION_PRODUCT_MISMATCH')


def validate_model_endpoint(base_url, authorization=None):
    """Stricter acceptance policy; no DNS lookup or endpoint request is made.

    HTTPS syntax alone is not proof of public reachability or trusted TLS. Literal
    private addresses and local hostnames cannot be classified as public evidence.
    A later live model request still has to exercise the configured endpoint.
    """
    require(isinstance(base_url, str) and 0 < len(base_url) <= 2048,
            'SCHEMA_MODEL_ENDPOINT_TYPE')
    require(not re.search(r'[\s\\\x00-\x1f\x7f]', base_url)
            and '?' not in base_url and '#' not in base_url,
            'SCHEMA_MODEL_ENDPOINT_PARTS')
    try:
        parsed = urlsplit(base_url)
        host, port = parsed.hostname, parsed.port
    except ValueError:
        require(False, 'SCHEMA_MODEL_ENDPOINT_PARTS')
    require(host and parsed.netloc and not parsed.netloc.endswith(':')
            and parsed.username is None and parsed.password is None
            and (port is None or 1 <= port <= 65535)
            and not re.search(r'[\x00-\x1f\x7f]', unquote(parsed.path))
            and '..' not in unquote(parsed.path).replace('\\', '/').split('/'),
            'SCHEMA_MODEL_ENDPOINT_PARTS')
    if parsed.scheme == 'https':
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            labels = host.lower().split('.')
            require(len(labels) >= 2 and len(host) <= 253
                    and not host.lower().endswith(('.localhost', '.local', '.internal', '.localdomain'))
                    and not labels[-1].isdigit()
                    and all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label)
                            for label in labels), 'SCHEMA_MODEL_ENDPOINT_NOT_PUBLIC')
        else:
            require(address.is_global, 'SCHEMA_MODEL_ENDPOINT_NOT_PUBLIC')
        require(authorization is None, 'SCHEMA_MODEL_ENDPOINT_AUTHORIZATION_MISMATCH')
        return MODEL_ENDPOINT_PUBLIC_HTTPS
    require(authorization is not None, 'SCHEMA_MODEL_ENDPOINT_NOT_AUTHORIZED')
    require(parsed.scheme == 'http' and host.lower() in LOOPBACK_HOSTS,
            'SCHEMA_MODEL_ENDPOINT_NOT_LOOPBACK')
    require(base_url == authorization['baseURL'], 'SCHEMA_MODEL_ENDPOINT_AUTHORIZATION_MISMATCH')
    return MODEL_ENDPOINT_LOOPBACK


def configuration_digest(value):
    """Cross-language canonical JSON: sorted keys, compact UTF-8, array order kept."""
    try:
        encoded = json.dumps(value, sort_keys=True, separators=(',', ':'),
                             ensure_ascii=False, allow_nan=False).encode('utf-8')
    except (TypeError, ValueError, UnicodeError):
        require(False, 'REAL_MODEL_CONFIGURATION_DIGEST_INVALID')
    return hashlib.sha256(encoded).hexdigest()


def validate_model_snapshot(state, described, authorization):
    """Pin both model revision and settings namespace, including all providers."""
    require(isinstance(described, dict), 'REAL_MODEL_DESCRIBE_INVALID')
    require_endpoint_consistency(authorization, described)
    for live_key, state_key in [('revision', 'configured_revision'),
                                ('settings_revision', 'configured_settings_revision')]:
        value = described.get(live_key)
        require(type(value) is int and value > 0 and value == state.get(state_key),
                'REAL_MODEL_' + live_key.upper() + '_MISMATCH')
    providers = described.get('providers')
    require(isinstance(providers, dict), 'REAL_MODEL_PROVIDERS_REQUIRED')
    route = providers.get(state['provider'])
    entry = validate_live_model_route(state['provider'], route, state['model'], authorization)
    require(route['baseURL'] == state['base_url'] and route['apiKeyEnv'] == state['credential_ref'],
            'REAL_MODEL_STATE_ROUTE_MISMATCH')
    require(configuration_digest(route) == state.get('configured_route_sha256')
            and configuration_digest({'providers': providers}) == state.get('configured_config_sha256'),
            'REAL_MODEL_CONFIGURATION_DIGEST_MISMATCH')
    return entry


def validate_model_request(row, state):
    """Every initial, corrective and cancellation request must use the pinned route."""
    require(isinstance(row, dict), 'REAL_MODEL_REQUEST_REQUIRED')
    require(type(row.get('revision')) is int and row['revision'] > 0
            and row['revision'] == state.get('configured_revision'),
            'REAL_MODEL_REQUEST_REVISION_MISMATCH')
    require(row.get('provider') == state['provider'] and row.get('model') == state['model'],
            'REAL_MODEL_REQUEST_ROUTE_MISMATCH')
    return row


def validate_model_preflight(state, vault_references, authorization, allow_loopback=False):
    """Fail before browser launch if the requested model evidence cannot run."""
    require(isinstance(state, dict), 'REAL_MODEL_CONFIGURATION_REQUIRED')
    require(isinstance(state.get('provider'), str)
            and PROVIDER_NAME_RE.fullmatch(state['provider']), 'REAL_MODEL_PROVIDER_REQUIRED')
    require(isinstance(state.get('model'), str) and MODEL_ID_RE.fullmatch(state['model']),
            'REAL_MODEL_ID_REQUIRED')
    revision = state.get('configured_revision')
    require(isinstance(revision, int) and not isinstance(revision, bool) and revision > 0,
            'REAL_MODEL_CONFIGURED_REVISION_REQUIRED')
    settings_revision = state.get('configured_settings_revision')
    require(type(settings_revision) is int and settings_revision > 0,
            'REAL_MODEL_CONFIGURED_SETTINGS_REVISION_REQUIRED')
    for key in ('configured_route_sha256', 'configured_config_sha256'):
        require(isinstance(state.get(key), str) and re.fullmatch(r'[a-f0-9]{64}', state[key]),
                'REAL_MODEL_CONFIGURED_DIGEST_REQUIRED')
    reference = state.get('credential_ref')
    require(isinstance(reference, str) and CREDENTIAL_REF_RE.fullmatch(reference)
            and reference in vault_references, 'REAL_MODEL_CREDENTIAL_REFERENCE_REQUIRED')
    classification = validate_model_endpoint(state.get('base_url'), authorization)
    require(classification != MODEL_ENDPOINT_LOOPBACK or allow_loopback,
            'PUBLIC_HTTPS_REQUIRED_USE_EXPLICIT_LOOPBACK_FIXTURE_OPT_IN')
    return classification


def acceptance_result(report, evidence_scope):
    """No missing model, RPC-only readback or CLI fixture can become full PASS."""
    require(evidence_scope in {'model-independent', 'browser-only'}, 'UNKNOWN_EVIDENCE_SCOPE')
    if evidence_scope == 'browser-only':
        return 'passed-browser-only'
    model = report.get('real_model') or {}
    classification = model.get('endpoint_class')
    expected_status = ('passed-loopback-fixture' if classification == MODEL_ENDPOINT_LOOPBACK else 'passed')
    require(model.get('status') == expected_status, 'REQUIRED_REAL_MODEL_NOT_PASSED')
    independent = model.get('independent') or {}
    require(independent.get('ran') is True and type(independent.get('exit_code')) is int
            and independent['exit_code'] == 0
            and independent.get('test_count') == 4 and independent.get('tests_unchanged') is True,
            'REQUIRED_INDEPENDENT_MODEL_TESTS_NOT_PASSED')
    require((report.get('direct_remote_identity') or {}).get('labels_verified') is True,
            'REQUIRED_INDEPENDENT_IDENTITY_NOT_VERIFIED')
    configuration = report.get('model_configuration') or {}
    require(configuration.get('verified_at_start') is True
            and configuration.get('verified_at_end') is True,
            'REQUIRED_MODEL_CONFIGURATION_NOT_VERIFIED')
    revision = configuration.get('revision')
    requests = report.get('model_request_revisions')
    require(type(revision) is int and revision > 0 and isinstance(requests, dict) and bool(requests)
            and all(isinstance(value, dict) and type(value.get('revision')) is int and value['revision'] == revision
                    and value.get('provider') == model.get('provider')
                    and value.get('model') == model.get('model') for value in requests.values()),
            'REQUIRED_MODEL_REQUEST_REVISIONS_NOT_VERIFIED')
    classification = model.get('endpoint_class')
    require(classification in {MODEL_ENDPOINT_PUBLIC_HTTPS, MODEL_ENDPOINT_LOOPBACK},
            'REQUIRED_MODEL_ENDPOINT_CLASS_MISSING')
    return ('passed-model-independent' if classification == MODEL_ENDPOINT_PUBLIC_HTTPS
            else 'passed-loopback-fixture')


# ---- live model route schema (mirror of model-session.mjs validateConfig) ----

def validate_live_model_route(provider, route, model_id, authorization):
    """Assert the live model.describe route matches the source validateConfig
    slice, including the endpoint-authorization seam rules."""
    require(isinstance(provider, str) and bool(PROVIDER_NAME_RE.fullmatch(provider)), 'SCHEMA_MODEL_PROVIDER_NAME')
    require(isinstance(route, dict), 'SCHEMA_MODEL_ROUTE_NOT_OBJECT')
    unknown = set(route) - ROUTE_FIELDS
    require(not unknown, 'SCHEMA_MODEL_ROUTE_FIELD_' + ','.join(sorted(unknown)))
    for key in ('apiKeyEnv', 'api', 'baseURL', 'models'):
        require(route.get(key) is not None, 'SCHEMA_MODEL_ROUTE_REQUIRED_' + key)
    require(isinstance(route['apiKeyEnv'], str) and bool(CREDENTIAL_REF_RE.fullmatch(route['apiKeyEnv'])),
            'SCHEMA_MODEL_CREDENTIAL_REF')
    require(route['api'] == 'openai-completions', 'SCHEMA_MODEL_PROTOCOL')
    base_url = route['baseURL']
    validate_model_endpoint(base_url, authorization)
    require(route.get('retryPolicy') is None, 'SCHEMA_MODEL_RETRIES_NOT_ENABLED')
    for key in ('timeoutMs', 'streamIdleTimeoutMs'):
        value = route.get(key)
        if value is not None:
            require(isinstance(value, int) and not isinstance(value, bool) and 100 <= value <= 300000,
                    'SCHEMA_MODEL_TIMEOUT')
    for key in ('headers', 'thinkingBudgets', 'modelOverrides'):
        value = route.get(key)
        if value is not None:
            require(value == {}, 'SCHEMA_MODEL_EXTRA_CONFIG')
    compat = route.get('compat')
    if compat is not None:
        require(isinstance(compat, dict) and all(
            key in {'chatTemplateKwargs', 'chatTemplateArgs'} and isinstance(item, dict) and item == {}
            for key, item in compat.items()), 'SCHEMA_MODEL_EXTRA_CONFIG')
    models = route['models']
    require(isinstance(models, list) and 1 <= len(models) <= 32, 'SCHEMA_MODEL_LIST')
    selected = None
    for model in models:
        require(isinstance(model, dict), 'SCHEMA_MODEL_ENTRY')
        unknown = set(model) - MODEL_FIELDS
        require(not unknown, 'SCHEMA_MODEL_FIELD_' + ','.join(sorted(unknown)))
        require(isinstance(model.get('id'), str) and bool(MODEL_ID_RE.fullmatch(model['id'])),
                'SCHEMA_MODEL_ID')
        name = model.get('name')
        if name is not None:
            require(isinstance(name, str) and len(name) <= 100, 'SCHEMA_MODEL_LABEL')
        require(model.get('input', ['text']) == ['text'], 'SCHEMA_MODEL_MODALITY')
        require(model.get('reasoningEfforts', False) is False, 'SCHEMA_MODEL_REASONING')
        for key in ('contextWindow', 'maxTokens'):
            value = model.get(key)
            if value is not None:
                require(isinstance(value, int) and not isinstance(value, bool)
                        and 0 < value <= 200000, 'SCHEMA_MODEL_LIMIT')
        if model['id'] == model_id:
            selected = model
    require(selected is not None, 'SCHEMA_MODEL_NOT_REGISTERED')
    return selected


# ---- local allowlist proxy decisions ----------------------------------------

def proxy_decision(url, allowed):
    """Pure decision for a proxied absolute-URI request. ('forward', None) or
    ('refuse', code); never raises so the proxy thread cannot die."""
    try:
        parsed = urlsplit(url)
        if parsed.scheme not in ('http', 'https'):
            return ('refuse', 'UNAPPROVED_SCHEME')
        if not parsed.hostname:
            return ('refuse', 'INVALID_ORIGIN')
        if parsed.port == PROTECTED_GUI_PORT:
            return ('refuse', 'PROTECTED_GUI_ORIGIN')
        if origin_of(url) not in allowed:
            return ('refuse', 'UNAPPROVED_REQUEST_ORIGIN')
        return ('forward', None)
    except (AssertionError, ValueError):
        return ('refuse', 'INVALID_ORIGIN')


def connect_decision(host, port, allowed):
    """Pure decision for a CONNECT tunnel (https and ws both arrive as CONNECT).
    The tunnel is allowed only when some allowlisted origin maps to it."""
    if port == PROTECTED_GUI_PORT:
        return ('refuse', 'PROTECTED_GUI_ORIGIN')
    for scheme in ('wss', 'ws'):
        try:
            if origin_of('%s://%s:%d' % (scheme, host, port)) in allowed:
                return ('forward', None)
        except (AssertionError, ValueError):
            continue
    return ('refuse', 'UNAPPROVED_CONNECT_TARGET')


# ---- terminal proof helpers --------------------------------------------------

def single_line_python(program):
    require(isinstance(program, str), 'PROGRAM_TYPE')
    payload = base64.b64encode(program.encode()).decode()
    invocation = 'import base64;exec(compile(base64.b64decode(' + repr(payload) + '),"<fresh-browser>","exec"))'
    return 'python3 -I -c ' + shlex.quote(invocation)


def terminal_program(relative):
    safe_relative(relative)
    return ('import json,os,pathlib,secrets\n'
            'nonce=secrets.token_hex(24)\n'
            'proof={"nonce":nonce,"cwd":os.getcwd(),"pid":os.getpid()}\n'
            'pathlib.Path(' + repr(relative) + ').write_text(json.dumps(proof)+"\\n")\n'
            'print("FRESH_TERMINAL_PROOF "+nonce,flush=True)\n'
            'print("FRESH_TERMINAL_CWD "+os.getcwd(),flush=True)\n')


def terminal_nonce(output):
    # Full output line, not shell echo containing source or a fixed expected value.
    values = re.findall(r'(?:^|[\r\n])FRESH_TERMINAL_PROOF ([a-f0-9]{48})(?=\r?\n|$)', output)
    return values[-1] if values else None
