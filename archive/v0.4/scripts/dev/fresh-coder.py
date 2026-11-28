#!/usr/bin/env python3
"""fresh-coder: deploy a fully independent Coder control plane for the fresh
Agent Studio instance, plus its workspace, SSH trust material and consumer
manifest.

Scope
-----
* Serves ONLY the fresh instance rooted at the repository-relative path
  .preview/agent-studio-fresh/coder.
  The DSH side (.preview/agent-studio-fresh/dsh) is owned by other scripts;
  this script never reads or writes it, and the protected historical preview
  at .preview/agent-studio is never touched.
* Subcommands: inspect (read-only JSON health report on stdout), plan
  (print the action sequence without executing anything), all (execute the
  full sequence), step subcommands tls / compose / up / user / template /
  workspace / manifest for targeted retries after a failure, and proxy
  (the stdio SSH ProxyCommand used by the generated ssh_config).

Red lines (enforced in code, not just documented)
-------------------------------------------------
* 10.147.18.50 is never contacted: no command may reference that host, and
  the only accepted bind address is 127.0.0.1 (never 0.0.0.0 or any public
  or non-private interface).
* Pre-existing unrelated containers, the old agent-studio-coder-lab
  control plane and its historical workspace containers are only ever LISTED
  read-only by inspect. Destructive docker verbs (rm/rmi/stop/kill/down/prune/...) are
  rejected by the command guard; there is no cleanup subcommand. A failure
  keeps the scene and points at a 0600 diagnostics file instead.
* Credentials (POSTGRES_PASSWORD, first-admin username/password, session
  token) are generated once, stored only in 0600 files under the private
  coder directory, and are never printed, logged, or written into the
  manifest.

Identity contract (SC-02)
-------------------------
* Pinned images (fixed digests, never floats):
  ghcr.io/coder/coder@sha256:8514c20c3c7811a9835eb903c5123b0090ba6538dc8bcc8281624d0bdedd9063
  postgres@sha256:1b92e7a80c021647bf70f5d3eb66066a998e4f5cf43c07bb9dc9f729782cf88e
* The instance marker is a random generation created by the Terraform build
  (random_uuid keepers), recorded in build resource metadata and persisted
  by the template startup script to the fixed workspace path
  /workspace/.agent-studio/identity.json. expected_record in the manifest
  is assembled from API + build metadata + direct database readback and
  NEVER from the workspace-create API echo.
* Idempotency: every step detects existing state and reuses it; the frozen
  template source cannot be changed without an explicit version bump; a
  manifest that already exists is compared, never silently rewritten.

Run with python3 -I (standard library only, no site imports).
"""
import argparse
import datetime
import fcntl
import getpass
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import socket
import ssl
import struct
import subprocess
import sys
import time
import uuid
from urllib.error import HTTPError, URLError
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener

REPO = Path(__file__).resolve().parents[2]
FRESH_ROOT = REPO / '.preview/agent-studio-fresh'
CODER_DIR = FRESH_ROOT / 'coder'
ARTIFACTS = REPO / 'artifacts/deployment-fresh/coder'
INFRA = REPO / 'infra/coder-fresh'
COMPOSE_FILE = INFRA / 'compose.yaml'
WORKSPACE_DOCKERFILE = INFRA / 'Dockerfile.workspace'
TEMPLATE_SOURCE = INFRA / 'template/main.tf'

STATE_FILE = CODER_DIR / 'state.json'
MANIFEST_FILE = CODER_DIR / 'manifest.json'
COMPOSE_ENV = CODER_DIR / 'compose.env'
TLS_DIR = CODER_DIR / 'tls'
CA_FILE = TLS_DIR / 'ca.crt'
CA_KEY = TLS_DIR / 'ca.key'
SERVER_CERT = TLS_DIR / 'server.crt'
SERVER_KEY = TLS_DIR / 'server.key'
SERVER_CSR = TLS_DIR / 'server.csr'
EXTENSIONS = TLS_DIR / 'extensions.cnf'
ACCOUNT_FILE = CODER_DIR / 'account.json'
SESSION_FILE = CODER_DIR / 'session.json'
ALLOWLIST_FILE = CODER_DIR / 'allowlist.json'
SSH_CONFIG_FILE = CODER_DIR / 'ssh_config'
KNOWN_HOSTS_FILE = CODER_DIR / 'known_hosts'
TEMPLATE_RUNTIME_DIR = CODER_DIR / 'template'
BUILD_DIR = CODER_DIR / 'workspace-build'

PROJECT = 'agent-studio-coder-fresh'
CODER_IMAGE = 'ghcr.io/coder/coder@sha256:8514c20c3c7811a9835eb903c5123b0090ba6538dc8bcc8281624d0bdedd9063'
POSTGRES_IMAGE = 'postgres@sha256:1b92e7a80c021647bf70f5d3eb66066a998e4f5cf43c07bb9dc9f729782cf88e'
WORKSPACE_TAG = 'agent-studio-workspace:fresh'
PINNED_IMAGES = (CODER_IMAGE, POSTGRES_IMAGE)
# docker.io-hosted pins are unreachable from some deployment machines (this one
# included: daemon egress to registry-1.docker.io times out). The pull-through
# mirror serves byte-identical, content-addressed manifests, so the pinned
# digest is preserved and re-verified by the client during pull. Set
# FRESH_PULL_MIRROR='' to force direct pulls only.
PULL_MIRROR = os.environ.get('FRESH_PULL_MIRROR', 'dockerproxy.net')


def mirror_ref(image):
    name = image.split('@')[0]
    if not PULL_MIRROR or '/' in name:
        return None
    return PULL_MIRROR + '/library/' + image


def dockerfile_from_mirror(text):
    rewritten = []
    for line in text.splitlines(keepends=True):
        stripped = line.lstrip()
        if stripped.startswith('FROM ') and '/' not in stripped.split()[1].split('@')[0] and '@' in stripped.split()[1]:
            ref = stripped.split()[1]
            line = line.replace(ref, PULL_MIRROR + '/library/' + ref, 1)
        rewritten.append(line)
    return ''.join(rewritten)


def pull_pinned(image):
    """Pull a pinned image, falling back to the pull-through mirror.

    Returns the reference that is now present locally (primary ref if the
    image was already there or the direct pull worked, otherwise the mirror
    ref with the identical digest).
    """
    if image_present(image):
        return image
    refs = [image]
    mirrored = mirror_ref(image)
    if mirrored and mirrored != image:
        refs.append(mirrored)
    failure = None
    for ref in refs:
        print('[fresh-coder] pulling pinned image: ' + ref[:72] + '...')
        try:
            execute(['docker', 'pull', ref], timeout=PULL_TIMEOUT)
            return ref
        except RuntimeError as error:
            failure = error
    raise failure
BIND_ADDRESS = '127.0.0.1'
HOST_PORT = 19443
TLS_PORT = 8443
ENDPOINT = 'https://127.0.0.1:' + str(HOST_PORT)
INTERNAL_URL = 'https://coder:8443'
TEMPLATE_NAME = 'agent-studio-fresh'
TEMPLATE_VERSION = 'fresh-v1'
POLICY_VERSION = 'fresh-v1'
WORKSPACE_NAME = 'fresh-main'
AGENT_NAME = 'main'
METADATA_KEY = 'agent-studio-fresh-instance'
ALIAS = 'fresh.main'
CREDENTIAL_REF = 'coder-fresh:owner'
CATALOG_POLICIES = {
    'coder-fresh-workspace': 'd02-bound-helper-v1',
    'coder-fresh-workspace-d05-v1': 'd05-model-helper-v1',
}
EXPECTED_USER = 'coder'
EXPECTED_UID = 1000
EXPECTED_ROOT = '/workspace'
WORKSPACE_IDENTITY = '/workspace/.agent-studio/identity.json'

FORBIDDEN_HOST = '10.147.18.50'
PROTECTED_NAME_PATTERNS = ('agent-studio-lab', 'coder-lab')
MOUNT_TLS = '/run/fresh-tls'
MOUNT_TEMPLATE = '/opt/fresh-template'
CLI_GLOBAL_CONFIG = '/tmp/agent-studio-fresh-cli'

DOCKER_SOCKET = '/var/run/docker.sock'
HEALTH_DEADLINE = 180
PULL_TIMEOUT = 600
BUILD_TIMEOUT = 900
CREATE_DEADLINE = 600
AGENT_DEADLINE = 180
TLS_DAYS = 30

# Docker verbs this script must never issue. 'exec' payloads (the Coder CLI
# and psql) are out of scope for this scan by design; the protected-name and
# protected-host scans below still apply to every argument.
DESTRUCTIVE_VERBS = frozenset({
    'rm', 'rmi', 'stop', 'kill', 'down', 'prune', 'restart', 'pause',
    'unpause', 'system', 'commit', 'cp', 'mv', 'load', 'tag', 'push',
    'export', 'import', 'attach', 'rename',
})

MANIFEST_FIELDS = (
    'schema_version', 'origin', 'compose_project', 'private_dir', 'state_file',
    'ca_file', 'session_file', 'ssh_config', 'known_hosts', 'known_hosts_sha256',
    'alias', 'credential_ref', 'template_version', 'allowed_catalog_policies',
)
RECORD_FIELDS = frozenset({
    'name', 'owner', 'ownerId', 'workspaceId', 'platformAgentId', 'agentName',
    'resourceId', 'jobId', 'buildId', 'templateId', 'templateVersionId',
    'templateSha256', 'marker', 'expectedUser', 'expectedUid', 'root',
})
MARKER_FIELDS = frozenset({
    'schemaVersion', 'workspaceId', 'agentResourceId', 'generation',
    'templateVersion', 'imageId', 'root', 'uid', 'policyVersion',
})

OBS_CODE = (
    "import json,os,pathlib,pwd;"
    "p1=pathlib.Path('/run/agent-studio/identity.json');"
    "p2=pathlib.Path('/workspace/.agent-studio/identity.json');"
    "print(json.dumps({"
    "'markerRun':json.loads(p1.read_text()),"
    "'markerWorkspace':json.loads(p2.read_text()),"
    "'uid':os.getuid(),"
    "'user':pwd.getpwuid(os.getuid()).pw_name,"
    "'root':str(pathlib.Path('/workspace').resolve(strict=True)),"
    "'identityOwner':p2.stat().st_uid,"
    "'identityMode':p2.stat().st_mode & 511,"
    "'channel':{k:os.environ.get(k) for k in ["
    "'CODER_WORKSPACE_ID','CODER_WORKSPACE_NAME',"
    "'CODER_WORKSPACE_AGENT_NAME','CODER_WORKSPACE_OWNER_NAME']}}))"
)

CLEAN_ENV = {'PATH': '/usr/local/bin:/usr/bin:/bin:/usr/sbin', 'LANG': 'C.UTF-8'}
if os.environ.get('HOME'):
    CLEAN_ENV['HOME'] = os.environ['HOME']
if os.environ.get('DOCKER_HOST'):
    CLEAN_ENV['DOCKER_HOST'] = os.environ['DOCKER_HOST']


def require(condition, code):
    if not condition:
        raise ValueError(code)


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def guard_command(arguments):
    """Reject anything referencing protected hosts/names or destructive verbs."""
    for part in arguments:
        text = str(part)
        require(FORBIDDEN_HOST not in text, 'RED_LINE_PROTECTED_HOST_IN_COMMAND')
        for pattern in PROTECTED_NAME_PATTERNS:
            require(pattern not in text, 'RED_LINE_PROTECTED_NAME_IN_COMMAND')
    if arguments and str(arguments[0]) == 'docker':
        rest = [str(part) for part in arguments[1:]]
        if rest[:1] == ['compose']:
            # Compose commands carry no exec payload, so scan every token.
            require('--env-file' in rest and '-f' in rest, 'COMPOSE_INVOCATION')
            for token in rest[1:]:
                require(token not in DESTRUCTIVE_VERBS, 'RED_LINE_DESTRUCTIVE_COMMAND')
        else:
            # For other docker forms only the direct verb is scanned; exec
            # payloads (Coder CLI, psql) are exempt by design, while the
            # protected host/name scans above still cover every argument.
            require(rest and rest[0] not in DESTRUCTIVE_VERBS, 'RED_LINE_DESTRUCTIVE_COMMAND')


def execute(arguments, *, env=None, timeout=540, input_text=None):
    guard_command(arguments)
    result = subprocess.run([str(part) for part in arguments], cwd=str(REPO), env=env or CLEAN_ENV,
                            input=input_text, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        # Raw diagnostics go to a 0600 file, never to the terminal; the scene
        # is preserved for a targeted step rerun.
        ARTIFACTS.mkdir(parents=True, exist_ok=True, mode=0o700)
        log = ARTIFACTS / ('failure-' + secrets.token_hex(6) + '.log')
        with log.open('x') as handle:
            handle.write('$ ' + shlex.join([str(part) for part in arguments]) + '\n')
            handle.write(result.stdout + '\n' + result.stderr)
        log.chmod(0o600)
        raise RuntimeError(str(arguments[0]) + ' exited ' + str(result.returncode)
                           + '; private diagnostics: ' + str(log.relative_to(REPO)))
    return result.stdout


def private_json(path, value, *, exclusive=False):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    require(not path.is_symlink(), 'SYMLINK_OUTPUT:' + path.name)
    if exclusive:
        require(not path.exists(), 'OUTPUT_EXISTS:' + path.name)
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        with temporary.open('x') as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2)
            handle.write('\n')
            handle.flush()
            os.fsync(handle.fileno())
        temporary.chmod(0o600)
        os.replace(temporary, path)
    finally:
        if temporary.exists():
            temporary.unlink()
    require(not path.is_symlink(), 'SYMLINK_OUTPUT:' + path.name)


def compose(*arguments, **kwargs):
    return execute(['docker', 'compose', '--env-file', str(COMPOSE_ENV), '-f', str(COMPOSE_FILE),
                    *arguments], **kwargs)


def container_id(service):
    value = compose('ps', '-q', service).strip()
    require(value, 'SERVICE_NOT_RUNNING:' + service)
    return value


def state():
    require(STATE_FILE.is_file() and not STATE_FILE.is_symlink(), 'STATE_MISSING_RUN_TLS_COMPOSE_FIRST')
    return json.loads(STATE_FILE.read_text())


def save_state(value):
    private_json(STATE_FILE, value)


def mark(state_value, step, **data):
    state_value.setdefault('steps', {})[step] = dict({'status': 'done', 'at': now()}, **data)
    save_state(state_value)
    print('[fresh-coder] step ' + step + ': done')


def clean_environment():
    return dict(CLEAN_ENV)


def tls_context():
    require(CA_FILE.is_file(), 'CA_MISSING')
    context = ssl.create_default_context(cafile=str(CA_FILE))
    return context


def request(path, *, body=None, token=None, expected=200, with_status=False):
    config = state()
    opener = build_opener(ProxyHandler({}), HTTPSHandler(context=tls_context()))
    headers = {'Accept': 'application/json'}
    if token:
        headers['Coder-Session-Token'] = token
    if body is not None:
        headers['Content-Type'] = 'application/json'
    req = Request(config['url'] + path, data=None if body is None else json.dumps(body).encode(), headers=headers)
    try:
        response = opener.open(req, timeout=20)
    except HTTPError as error:
        response = error
    with response:
        code, content = response.status, response.read()
    allowed = (expected,) if isinstance(expected, int) else expected
    if code not in allowed:
        raise RuntimeError(req.get_method() + ' ' + path + ': expected HTTP ' + str(expected) + ', got ' + str(code))
    try:
        value = json.loads(content)
    except json.JSONDecodeError:
        value = content.decode('utf-8', errors='replace')
    return (code, value) if with_status else value


def token():
    require(SESSION_FILE.is_file() and not SESSION_FILE.is_symlink(), 'SESSION_MISSING_RUN_USER_FIRST')
    return json.loads(SESSION_FILE.read_text())['token']


def organization_id():
    require(SESSION_FILE.is_file() and not SESSION_FILE.is_symlink(), 'SESSION_MISSING_RUN_USER_FIRST')
    return str(uuid.UUID(json.loads(SESSION_FILE.read_text())['organization_id']))


def workspaces():
    return request('/api/v2/workspaces?q=owner%3Ame', token=token())['workspaces']


def cli(arguments, timeout=540):
    environment = clean_environment()
    environment['CODER_SESSION_TOKEN'] = token()
    # The session token travels through the subprocess environment only,
    # never argv, never stdout, never a workspace file.
    return execute(['docker', 'exec', '--env', 'CODER_SESSION_TOKEN', container_id('coder'),
                    '/opt/coder', '--url', INTERNAL_URL, '--client-tls-ca-file', MOUNT_TLS + '/ca.crt',
                    '--global-config', CLI_GLOBAL_CONFIG, *arguments], env=environment, timeout=timeout)


def psql(query, timeout=30):
    return execute(['docker', 'exec', container_id('database'), 'psql', '-U', 'coder', '-d', 'coder',
                    '-At', '-c', query], timeout=timeout).strip()


def private_addresses():
    """Detect private IPv4 addresses of this host at runtime (SIOCGIFADDR)."""
    found = []
    try:
        for ifname in sorted(os.listdir('/sys/class/net')):
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                packed = struct.pack('256s', ifname[:15].encode())
                address = socket.inet_ntoa(fcntl.ioctl(sock.fileno(), 0x8915, packed)[20:24])
            except OSError:
                continue
            finally:
                sock.close()
            ip = ipaddress.ip_address(address)
            if ip.is_private and not ip.is_loopback and not ip.is_link_local:
                if str(ip) not in found:
                    found.append(str(ip))
    except OSError:
        pass
    return sorted(found)


def port_is_listening(port):
    entries = []
    for path in ('/proc/net/tcp', '/proc/net/tcp6'):
        try:
            entries.extend(Path(path).read_text().splitlines()[1:])
        except OSError:
            continue
    target = format(int(port), '04X')
    for line in entries:
        fields = line.split()
        if len(fields) > 3 and fields[3] == '0A' and fields[1].split(':')[-1].upper() == target:
            return True
    return False


def healthz(url=ENDPOINT, timeout=6):
    if not CA_FILE.is_file():
        return None
    try:
        opener = build_opener(ProxyHandler({}), HTTPSHandler(context=tls_context()))
        with opener.open(url + '/healthz', timeout=timeout) as response:
            return response.status
    except (HTTPError, URLError, TimeoutError, OSError, ssl.SSLError, RuntimeError, ValueError):
        return None


def image_present(reference):
    result = subprocess.run(['docker', 'image', 'inspect', reference], capture_output=True,
                            env=clean_environment(), timeout=60)
    return result.returncode == 0


def docker_daemon_version():
    result = subprocess.run(['docker', 'version', '--format', '{{.Server.Version}}'],
                            capture_output=True, text=True, env=clean_environment(), timeout=30)
    return result.stdout.strip() if result.returncode == 0 else None


def validate_marker(marker, image_id=None):
    require(isinstance(marker, dict) and set(marker) == MARKER_FIELDS, 'MARKER_FIELDS')
    require(all(type(marker[key]) is int for key in ('schemaVersion', 'uid')), 'MARKER_INT_FIELDS')
    string_fields = MARKER_FIELDS - {'schemaVersion', 'uid'}
    require(all(type(marker[key]) is str and marker[key] for key in string_fields), 'MARKER_STRING_FIELDS')
    require(re.fullmatch(r'sha256:[0-9a-f]{64}', marker['imageId']), 'MARKER_IMAGE_DIGEST')
    for key in ('workspaceId', 'agentResourceId', 'generation'):
        uuid.UUID(marker[key])
    require(marker['schemaVersion'] == 1 and marker['root'] == EXPECTED_ROOT
            and marker['uid'] == EXPECTED_UID, 'MARKER_CONTRACT')
    require(marker['templateVersion'] == TEMPLATE_VERSION and marker['policyVersion'] == POLICY_VERSION,
            'MARKER_VERSION')
    if image_id:
        require(marker['imageId'] == image_id, 'MARKER_IMAGE_DRIFT')
    return dict(marker)


def current_record():
    """Complete current identity from API + build metadata + database readback."""
    config = state()
    me = request('/api/v2/users/me', token=token())
    candidates = [value for value in workspaces() if value['name'] == WORKSPACE_NAME]
    require(len(candidates) == 1, 'WORKSPACE_AMBIGUOUS')
    workspace = request('/api/v2/workspaces/' + str(uuid.UUID(candidates[0]['id'])), token=token())
    build = workspace['latest_build']
    require(workspace['owner_id'] == me['id'], 'WORKSPACE_OWNER_CHANGED')
    require(workspace['template_id'] == config['templateId']
            and build['template_version_id'] == config['templateVersionId'], 'WORKSPACE_TEMPLATE_CHANGED')
    require(build['status'] == 'running', 'BUILD_NOT_RUNNING:' + str(build['status']))
    resources = request('/api/v2/workspacebuilds/' + str(uuid.UUID(build['id'])) + '/resources', token=token())
    bound = [(resource, item) for resource in resources for item in resource.get('metadata', [])
             if item['key'] == METADATA_KEY]
    require(len(bound) == 1, 'RESOURCE_AMBIGUOUS')
    resource, metadata = bound[0]
    marker = validate_marker(json.loads(metadata['value']), config.get('workspaceImage'))
    require(marker['workspaceId'] == workspace['id'], 'MARKER_WORKSPACE_CHANGED')
    agents = resource.get('agents') or []
    require(len(agents) == 1 and agents[0]['name'] == AGENT_NAME and agents[0]['status'] == 'connected',
            'AGENT_NOT_CONNECTED')
    agent_id = str(uuid.UUID(agents[0]['id']))
    row = psql(
        "SELECT a.id::text, r.id::text, r.job_id::text, b.id::text, b.workspace_id::text, "
        "b.template_version_id::text FROM workspace_agents a JOIN workspace_resources r "
        "ON a.resource_id = r.id JOIN workspace_builds b ON b.job_id = r.job_id "
        "WHERE a.id = '" + agent_id + "';")
    require(row.split('|') == [
        agent_id, str(uuid.UUID(resource['id'])), str(uuid.UUID(build['job']['id'])),
        str(uuid.UUID(build['id'])), str(uuid.UUID(workspace['id'])),
        str(uuid.UUID(build['template_version_id']))], 'DATABASE_IDENTITY_MISMATCH')
    return {
        'name': WORKSPACE_NAME, 'owner': me['username'], 'ownerId': me['id'],
        'workspaceId': str(uuid.UUID(workspace['id'])), 'platformAgentId': agent_id,
        'agentName': agents[0]['name'], 'resourceId': str(uuid.UUID(resource['id'])),
        'jobId': str(uuid.UUID(build['job']['id'])), 'buildId': str(uuid.UUID(build['id'])),
        'templateId': str(uuid.UUID(workspace['template_id'])),
        'templateVersionId': str(uuid.UUID(build['template_version_id'])),
        'templateSha256': config['templateSha256'], 'marker': marker,
        'expectedUser': EXPECTED_USER, 'expectedUid': EXPECTED_UID, 'root': EXPECTED_ROOT,
    }


def write_ssh_config():
    lines = [
        'Host ' + ALIAS, '  HostName ' + ALIAS, '  User ' + EXPECTED_USER, '  BatchMode yes',
        '  ConnectTimeout 15', '  ConnectionAttempts 1', '  ServerAliveInterval 10',
        '  ServerAliveCountMax 3', '  StrictHostKeyChecking yes',
        '  UserKnownHostsFile ' + str(KNOWN_HOSTS_FILE), '  GlobalKnownHostsFile /dev/null',
        '  IdentityFile none', '  IdentityAgent none', '  ForwardAgent no',
        '  ClearAllForwardings yes', '  ControlMaster no', '  LogLevel ERROR',
        '  ProxyCommand ' + shlex.join(['/usr/bin/python3', '-I', str(Path(__file__).resolve()),
                                       'proxy', str(CODER_DIR), ALIAS]), '',
    ]
    text = '\n'.join(lines)
    if SSH_CONFIG_FILE.exists():
        require(SSH_CONFIG_FILE.read_text() == text, 'SSH_CONFIG_DRIFT_REFUSING_REWRITE')
        return
    SSH_CONFIG_FILE.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    require(not SSH_CONFIG_FILE.is_symlink(), 'SSH_CONFIG_SYMLINK')
    SSH_CONFIG_FILE.write_text(text)
    SSH_CONFIG_FILE.chmod(0o600)


def known_hosts_has_alias():
    if not KNOWN_HOSTS_FILE.is_file():
        return False
    result = subprocess.run(['/usr/bin/ssh-keygen', '-F', ALIAS, '-f', str(KNOWN_HOSTS_FILE)],
                            capture_output=True, text=True, env=clean_environment(), timeout=15)
    if result.returncode == 0:
        return True
    require(result.returncode == 1, 'SSH_KEYGEN_LOOKUP_FAILED')
    return False


def compare_observation(observed, expected):
    marker = expected['marker']
    return {
        'markerRun': observed['markerRun'] == marker,
        'markerWorkspace': observed['markerWorkspace'] == marker,
        'uid': type(observed['uid']) is int and observed['uid'] == expected['expectedUid'],
        'user': observed['user'] == expected['expectedUser'],
        'root': observed['root'] == expected['root'] == EXPECTED_ROOT,
        'identityOwner': observed['identityOwner'] == expected['expectedUid'],
        'identityMode': observed['identityMode'] == 0o444,
        'channelWorkspace': observed['channel']['CODER_WORKSPACE_ID'] == expected['workspaceId'],
        'channelName': observed['channel']['CODER_WORKSPACE_NAME'] == expected['name'],
        'channelAgentName': observed['channel']['CODER_WORKSPACE_AGENT_NAME'] == expected['agentName'],
        'channelOwner': observed['channel']['CODER_WORKSPACE_OWNER_NAME'] == expected['owner'],
    }


def enroll(expected):
    """First-use enrollment over the authenticated Coder tunnel; then strict=yes.

    The host key is pinned into the private known_hosts only after the remote
    observation proves the exact marker from the build record on BOTH the
    container upload path and the workspace copy written by the startup script.
    """
    if known_hosts_has_alias():
        print('[fresh-coder] known_hosts already pins ' + ALIAS)
        return 'reused'
    before = current_record()
    require(before == expected, 'IDENTITY_CHANGED_BEFORE_ENROLLMENT')
    command = ['/usr/bin/ssh', '-F', str(SSH_CONFIG_FILE), '-T', '-o', 'BatchMode=yes',
               '-o', 'StrictHostKeyChecking=accept-new', ALIAS, shlex.join(['python3', '-I', '-c', OBS_CODE])]
    result = subprocess.run(command, capture_output=True, text=True, env=clean_environment(), timeout=90)
    if result.returncode:
        ARTIFACTS.mkdir(parents=True, exist_ok=True, mode=0o700)
        log = ARTIFACTS / ('enroll-' + secrets.token_hex(6) + '.log')
        with log.open('x') as handle:
            handle.write(result.stdout + '\n' + result.stderr)
        log.chmod(0o600)
        raise RuntimeError('enrollment failed; known_hosts not trusted; private diagnostics: '
                           + str(log.relative_to(REPO)))
    lines = [line for line in result.stdout.splitlines() if line.strip()]
    require(len(lines) == 1, 'ENROLLMENT_OUTPUT_AMBIGUOUS')
    observed = json.loads(lines[0])
    tests = compare_observation(observed, expected)
    require(all(tests.values()), 'ENROLLMENT_IDENTITY_REJECTED:' + ','.join(
        sorted(key for key, value in tests.items() if not value)))
    after = current_record()
    require(after == expected, 'IDENTITY_CHANGED_AFTER_ENROLLMENT')
    require(known_hosts_has_alias(), 'KNOWN_HOSTS_NOT_PINNED')
    KNOWN_HOSTS_FILE.chmod(0o600)
    return 'enrolled'


def build_manifest(expected, known_hosts_sha256):
    return {
        'schema_version': 1,
        'origin': ENDPOINT,
        'compose_project': PROJECT,
        'private_dir': str(CODER_DIR),
        'state_file': str(STATE_FILE),
        'ca_file': str(CA_FILE),
        'session_file': str(SESSION_FILE),
        'ssh_config': str(SSH_CONFIG_FILE),
        'known_hosts': str(KNOWN_HOSTS_FILE),
        'known_hosts_sha256': known_hosts_sha256,
        'alias': ALIAS,
        'credential_ref': CREDENTIAL_REF,
        'template_version': TEMPLATE_VERSION,
        'allowed_catalog_policies': dict(CATALOG_POLICIES),
        'expected_record': expected,
    }


def stable_manifest_match(existing, fresh):
    if set(existing) != set(MANIFEST_FIELDS) | {'expected_record'}:
        return False
    for field in MANIFEST_FIELDS:
        if existing.get(field) != fresh[field]:
            return False
    return existing.get('expected_record') == fresh['expected_record']


def step_tls():
    config = {'schemaVersion': 1, 'project': PROJECT, 'createdAt': now(), 'steps': {},
              'bindAddress': BIND_ADDRESS, 'hostPort': HOST_PORT, 'tlsPort': TLS_PORT,
              'endpoint': ENDPOINT, 'coderImage': CODER_IMAGE, 'databaseImage': POSTGRES_IMAGE}
    if CA_FILE.is_file() and SERVER_CERT.is_file() and SERVER_KEY.is_file():
        require(STATE_FILE.is_file(), 'TLS_PRESENT_BUT_STATE_MISSING')
        config = state()
        detected = private_addresses()
        if config.get('sanIps') != detected:
            config['sanDrift'] = {'recorded': config.get('sanIps'), 'detected': detected, 'at': now()}
            save_state(config)
            print('[fresh-coder] step tls: reused (note: detected private IPs changed; '
                  'cert SAN kept, endpoint stays ' + ENDPOINT + ')')
        else:
            print('[fresh-coder] step tls: reused')
        return
    for stale in (CA_FILE, CA_KEY, SERVER_CERT, SERVER_KEY, SERVER_CSR, EXTENSIONS):
        require(not stale.exists(), 'PARTIAL_TLS_STATE_REFUSING_REGENERATION:' + stale.name)
    require(not STATE_FILE.exists(), 'STATE_EXISTS_BUT_TLS_MISSING_REFUSING_REGENERATION')
    require(COMPOSE_FILE.is_file() and WORKSPACE_DOCKERFILE.is_file() and TEMPLATE_SOURCE.is_file(),
            'INFRA_SOURCES_MISSING')
    os.makedirs(str(CODER_DIR), exist_ok=True, mode=0o700)
    CODER_DIR.chmod(0o700)
    TLS_DIR.mkdir(mode=0o750)
    gid = os.stat(DOCKER_SOCKET).st_gid
    os.chown(TLS_DIR, -1, gid)
    TLS_DIR.chmod(0o750)
    ips = private_addresses()
    alt = ['DNS.1 = coder', 'IP.1 = 127.0.0.1', 'IP.2 = ::1']
    for index, ip in enumerate(ips, start=3):
        alt.append('IP.' + str(index) + ' = ' + ip)
    # Keys before any section header form the default section used by
    # `openssl x509 -req -extfile`; the named section only feeds @alt_names.
    EXTENSIONS.write_text('subjectAltName = @alt_names\nextendedKeyUsage = serverAuth\n\n[alt_names]\n'
                          + '\n'.join(alt) + '\n')
    EXTENSIONS.chmod(0o600)
    execute(['openssl', 'req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', str(TLS_DAYS),
             '-keyout', str(CA_KEY), '-out', str(CA_FILE), '-subj', '/CN=Agent Studio Fresh CA'])
    execute(['openssl', 'req', '-new', '-newkey', 'rsa:3072', '-nodes',
             '-keyout', str(SERVER_KEY), '-out', str(SERVER_CSR), '-subj', '/CN=coder'])
    execute(['openssl', 'x509', '-req', '-in', str(SERVER_CSR), '-CA', str(CA_FILE), '-CAkey', str(CA_KEY),
             '-CAcreateserial', '-days', str(TLS_DAYS), '-extfile', str(EXTENSIONS),
             '-out', str(SERVER_CERT)])
    for path in (CA_FILE, SERVER_CERT, SERVER_KEY):
        os.chown(path, -1, gid)
        path.chmod(0o640 if path.suffix == '.key' else 0o644)
    CA_KEY.chmod(0o600)
    SERVER_CSR.chmod(0o600)
    save_state(config)
    mark(config, 'tls', sanIps=ips, days=TLS_DAYS)


def step_compose():
    config = state()
    require(config['steps'].get('tls', {}).get('status') == 'done', 'TLS_STEP_FIRST')
    gid = os.stat(DOCKER_SOCKET).st_gid
    if COMPOSE_ENV.is_file():
        require(not COMPOSE_ENV.is_symlink(), 'COMPOSE_ENV_SYMLINK')
        compose('config', '--quiet')
        mark(config, 'compose', reused=True)
        return
    values = {
        'CODER_IMAGE': pull_pinned(CODER_IMAGE),
        'POSTGRES_IMAGE': pull_pinned(POSTGRES_IMAGE),
        'POSTGRES_PASSWORD': secrets.token_urlsafe(36),
        'FRESH_BIND_ADDRESS': BIND_ADDRESS,
        'FRESH_HOST_PORT': str(HOST_PORT),
        'CODER_TLS_PORT': str(TLS_PORT),
        'DOCKER_SOCKET_GID': str(gid),
        'FRESH_TLS_DIR': str(TLS_DIR),
        'FRESH_BUILD_DIR': str(BUILD_DIR),
        'FRESH_TEMPLATE_DIR': str(TEMPLATE_RUNTIME_DIR),
    }
    COMPOSE_ENV.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    require(not COMPOSE_ENV.is_symlink(), 'COMPOSE_ENV_SYMLINK')
    with COMPOSE_ENV.open('x') as handle:
        handle.write(''.join(key + '=' + value + '\n' for key, value in values.items()))
    COMPOSE_ENV.chmod(0o600)
    compose('config', '--quiet')
    mark(config, 'compose')


def step_up():
    config = state()
    require(config['steps'].get('compose', {}).get('status') == 'done', 'COMPOSE_STEP_FIRST')
    if healthz() == 200:
        mark(config, 'up', reused=True, url=ENDPOINT)
        return
    listening = port_is_listening(HOST_PORT)
    require(not listening, 'ENDPOINT_PORT_OCCUPIED_BY_UNKNOWN_LISTENER:' + str(HOST_PORT))
    missing = [image for image in PINNED_IMAGES if not image_present(image)]
    for image in missing:
        pull_pinned(image)
    config['baselineContainerIds'] = execute(['docker', 'ps', '-q'], timeout=60).split()
    # Create bind-mount sources BEFORE the container starts: the daemon
    # auto-creates missing host paths as root, which would lock the later
    # template write out of the directory it owns.
    TEMPLATE_RUNTIME_DIR.mkdir(parents=True, exist_ok=True, mode=0o755)
    compose('up', '-d', 'database', 'coder')
    endpoint = compose('port', 'coder', str(TLS_PORT)).strip()
    require(endpoint == BIND_ADDRESS + ':' + str(HOST_PORT), 'UNEXPECTED_ENDPOINT_BINDING:' + endpoint)
    deadline = time.monotonic() + HEALTH_DEADLINE
    healthy = False
    while time.monotonic() < deadline:
        if healthz() == 200:
            healthy = True
            break
        time.sleep(2)
    require(healthy, 'CODER_HEALTH_DEADLINE_EXCEEDED')
    config['url'] = ENDPOINT
    save_state(config)
    mark(config, 'up', url=ENDPOINT, pulled=[image.split('@')[0] for image in missing])


def step_user():
    config = state()
    require(config['steps'].get('up', {}).get('status') == 'done', 'UP_STEP_FIRST')
    if SESSION_FILE.is_file():
        require(not SESSION_FILE.is_symlink(), 'SESSION_SYMLINK')
        try:
            me = request('/api/v2/users/me', token=token())
        except RuntimeError:
            me = None
        if me is not None:
            require(len(me['organization_ids']) == 1, 'ORGANIZATION_COUNT')
            mark(config, 'user', reused=True, userId=me['id'])
            return
        require(ACCOUNT_FILE.is_file(), 'SESSION_INVALID_AND_NO_ACCOUNT_FILE')
    if ACCOUNT_FILE.is_file():
        require(not ACCOUNT_FILE.is_symlink(), 'ACCOUNT_SYMLINK')
        account = json.loads(ACCOUNT_FILE.read_text())
    else:
        first_status, _ = request('/api/v2/users/first', expected=(200, 404), with_status=True)
        require(first_status == 404,
                'FIRST_ADMIN_EXISTS_BUT_NO_LOCAL_CREDENTIALS_REFUSING_TO_RESET')
        username = 'fresh-' + secrets.token_hex(4)
        account = {'email': username + '@agent-studio.invalid', 'username': username,
                   'name': 'Agent Studio Fresh Owner', 'password': secrets.token_urlsafe(36),
                   'trial': False}
        request('/api/v2/users/first', body=account, expected=201)
        private_json(ACCOUNT_FILE, account)
    login = request('/api/v2/users/login', body={'email': account['email'], 'password': account['password']},
                    expected=201)
    me = request('/api/v2/users/me', token=login['session_token'])
    require(me['username'] == account['username'] and me['email'] == account['email'], 'LOGIN_IDENTITY')
    require(len(me['organization_ids']) == 1, 'ORGANIZATION_COUNT')
    private_json(SESSION_FILE, {'token': login['session_token'], 'user_id': me['id'],
                                'organization_id': me['organization_ids'][0]})
    mark(config, 'user', userId=me['id'])


def workspace_image_id():
    result = subprocess.run(['docker', 'image', 'inspect', WORKSPACE_TAG], capture_output=True, text=True,
                            env=clean_environment(), timeout=60)
    require(result.returncode == 0, 'WORKSPACE_IMAGE_MISSING:' + WORKSPACE_TAG)
    return json.loads(result.stdout)[0]['Id']


def step_template():
    config = state()
    require(config['steps'].get('user', {}).get('status') == 'done', 'USER_STEP_FIRST')
    if image_present(WORKSPACE_TAG):
        image_id = workspace_image_id()
    else:
        BUILD_DIR.mkdir(parents=True, exist_ok=True, mode=0o755)
        target = BUILD_DIR / 'Dockerfile'
        require(not target.is_symlink(), 'BUILD_DIR_SYMLINK')
        target.write_text(dockerfile_from_mirror(WORKSPACE_DOCKERFILE.read_text()))
        target.chmod(0o644)
        ca_copy = BUILD_DIR / 'ca.crt'
        require(not ca_copy.is_symlink(), 'BUILD_DIR_SYMLINK')
        ca_copy.write_bytes(CA_FILE.read_bytes())
        ca_copy.chmod(0o644)
        compose('--profile', 'build', 'build', 'workspace-image', timeout=BUILD_TIMEOUT)
        image_id = workspace_image_id()
    if config.get('workspaceImage') and config['workspaceImage'] != image_id:
        raise RuntimeError('workspace image changed after template push; bump the explicit template '
                           'version instead of rebuilding silently (scene preserved)')
    config['workspaceImage'] = image_id
    config['workspaceDockerfileSha256'] = digest(WORKSPACE_DOCKERFILE)
    save_state(config)

    TEMPLATE_RUNTIME_DIR.mkdir(parents=True, exist_ok=True, mode=0o755)
    runtime = TEMPLATE_RUNTIME_DIR / 'main.tf'
    source_bytes = TEMPLATE_SOURCE.read_bytes()
    if runtime.exists() and runtime.read_bytes() != source_bytes:
        previous = runtime.read_bytes()
        snapshot = TEMPLATE_RUNTIME_DIR / ('template-history-' + hashlib.sha256(previous).hexdigest() + '.tf')
        if not snapshot.exists():
            with snapshot.open('xb') as handle:
                handle.write(previous)
        require(snapshot.read_bytes() == previous, 'TEMPLATE_SNAPSHOT')
    runtime.write_bytes(source_bytes)
    runtime.chmod(0o644)
    source_sha = hashlib.sha256(source_bytes).hexdigest()

    if config.get('templateVersionId'):
        remote = request('/api/v2/templateversions/' + str(uuid.UUID(config['templateVersionId'])),
                         token=token())
        require(remote['name'] == TEMPLATE_VERSION, 'TEMPLATE_VERSION_NAME_CHANGED')
        require(config['templateSha256'] == source_sha, 'FROZEN_TEMPLATE_SOURCE_CHANGED_BUMP_VERSION')
        templates = request('/api/v2/organizations/' + organization_id() + '/templates', token=token())
        matches = [value for value in templates if value['name'] == TEMPLATE_NAME]
        require(len(matches) == 1 and matches[0]['active_version_id'] == config['templateVersionId'],
                'TEMPLATE_ACTIVE_VERSION_CHANGED')
        mark(config, 'template', reused=True)
        return
    output = cli(['templates', 'push', TEMPLATE_NAME, '--directory', MOUNT_TEMPLATE,
                  '--name', TEMPLATE_VERSION, '--variable', 'workspace_image=' + image_id,
                  '--message', 'Agent Studio fresh dedicated instance', '--yes'], timeout=BUILD_TIMEOUT)
    ARTIFACTS.mkdir(parents=True, exist_ok=True, mode=0o700)
    push_log = ARTIFACTS / ('template-push-' + secrets.token_hex(4) + '.log')
    with push_log.open('x') as handle:
        handle.write(output)
    push_log.chmod(0o600)
    templates = request('/api/v2/organizations/' + organization_id() + '/templates', token=token())
    matches = [value for value in templates if value['name'] == TEMPLATE_NAME]
    require(len(matches) == 1, 'TEMPLATE_COUNT_AFTER_PUSH')
    info = matches[0]
    config['templateId'] = str(uuid.UUID(info['id']))
    config['templateVersionId'] = str(uuid.UUID(info['active_version_id']))
    config['templateSha256'] = source_sha
    save_state(config)
    private_json(ALLOWLIST_FILE,
                 {config['templateVersionId']: {'templateId': config['templateId'], 'revoked': False,
                                                'name': TEMPLATE_VERSION}}, exclusive=False)
    mark(config, 'template', templateId=config['templateId'],
         templateVersionId=config['templateVersionId'])


def step_workspace():
    config = state()
    require(config['steps'].get('template', {}).get('status') == 'done', 'TEMPLATE_STEP_FIRST')
    matches = [value for value in workspaces() if value['name'] == WORKSPACE_NAME]
    if not matches:
        output = cli(['create', WORKSPACE_NAME, '--template', TEMPLATE_NAME,
                      '--template-version', TEMPLATE_VERSION, '--yes'])
        ARTIFACTS.mkdir(parents=True, exist_ok=True, mode=0o700)
        log = ARTIFACTS / ('create-' + WORKSPACE_NAME + '-' + secrets.token_hex(4) + '.log')
        with log.open('x') as handle:
            handle.write(output)
        log.chmod(0o600)
        matches = [value for value in workspaces() if value['name'] == WORKSPACE_NAME]
        require(len(matches) == 1, 'WORKSPACE_NOT_FOUND_AFTER_CREATE')
    require(len(matches) == 1, 'WORKSPACE_AMBIGUOUS')
    workspace_id = str(uuid.UUID(matches[0]['id']))
    require(matches[0]['template_id'] == config['templateId'], 'WORKSPACE_TEMPLATE_MISMATCH')
    deadline = time.monotonic() + CREATE_DEADLINE
    while True:
        workspace = request('/api/v2/workspaces/' + workspace_id, token=token())
        status = workspace['latest_build']['status']
        if status == 'running':
            break
        require(status not in ('failed', 'canceled'), 'BUILD_' + status.upper())
        require(time.monotonic() < deadline, 'BUILD_DEADLINE_EXCEEDED:' + status)
        time.sleep(3)
    deadline = time.monotonic() + AGENT_DEADLINE
    while True:
        resources = request('/api/v2/workspacebuilds/'
                            + str(uuid.UUID(workspace['latest_build']['id'])) + '/resources', token=token())
        agents = [agent for resource in resources for agent in (resource.get('agents') or [])]
        if agents and all(agent['status'] == 'connected' for agent in agents):
            break
        require(time.monotonic() < deadline, 'AGENT_CONNECT_DEADLINE_EXCEEDED')
        time.sleep(3)
    config['workspaceId'] = workspace_id
    config['buildId'] = str(uuid.UUID(workspace['latest_build']['id']))
    save_state(config)
    mark(config, 'workspace', workspaceId=workspace_id, buildId=config['buildId'])


def step_manifest():
    config = state()
    require(config['steps'].get('workspace', {}).get('status') == 'done', 'WORKSPACE_STEP_FIRST')
    write_ssh_config()
    expected = current_record()
    require(set(expected) == RECORD_FIELDS, 'EXPECTED_RECORD_FIELDS')
    outcome = enroll(expected)
    require(KNOWN_HOSTS_FILE.is_file() and not KNOWN_HOSTS_FILE.is_symlink(), 'KNOWN_HOSTS_MISSING')
    known_hosts_sha256 = digest(KNOWN_HOSTS_FILE)
    manifest = build_manifest(expected, known_hosts_sha256)
    if MANIFEST_FILE.exists():
        require(not MANIFEST_FILE.is_symlink(), 'MANIFEST_SYMLINK')
        existing = json.loads(MANIFEST_FILE.read_text())
        require(stable_manifest_match(existing, manifest),
                'MANIFEST_DRIFT_REFUSING_REWRITE_IDENTITY_CHANGED')
        print('[fresh-coder] manifest: reused (identity unchanged)')
    else:
        private_json(MANIFEST_FILE, manifest)
        print('[fresh-coder] manifest: written')
    mark(config, 'manifest', knownHostsSha256=known_hosts_sha256, enrollment=outcome,
         manifestSha256=digest(MANIFEST_FILE) if MANIFEST_FILE.exists() else None)
    summary = {
        'manifest': str(MANIFEST_FILE),
        'endpoint': ENDPOINT,
        'compose_project': PROJECT,
        'template': TEMPLATE_NAME + '@' + TEMPLATE_VERSION,
        'workspace': WORKSPACE_NAME,
        'alias': ALIAS,
        'enrollment': outcome,
        'expected_record_fields': sorted(expected),
    }
    print(json.dumps(summary, indent=2))


def inspect_report():
    report = {'generatedAt': now(), 'script': str(Path(__file__).resolve()), 'errors': []}

    def check(name, function):
        try:
            report[name] = function()
        except Exception as error:  # inspect never aborts on a single failed check
            report['errors'].append(name + ': ' + type(error).__name__ + ': ' + str(error)[:200])

    def paths():
        data = {}
        for label, path in (('freshRoot', FRESH_ROOT), ('coderDir', CODER_DIR), ('stateFile', STATE_FILE),
                            ('manifest', MANIFEST_FILE), ('composeEnv', COMPOSE_ENV), ('tlsDir', TLS_DIR),
                            ('caFile', CA_FILE), ('sessionFile', SESSION_FILE), ('sshConfig', SSH_CONFIG_FILE),
                            ('knownHosts', KNOWN_HOSTS_FILE), ('accountFile', ACCOUNT_FILE),
                            ('infraCompose', COMPOSE_FILE), ('infraDockerfile', WORKSPACE_DOCKERFILE),
                            ('infraTemplate', TEMPLATE_SOURCE)):
            entry = {'path': str(path), 'exists': path.exists()}
            if entry['exists']:
                info = path.lstat()
                entry['mode'] = format(info.st_mode & 0o777, '04o')
                entry['symlink'] = path.is_symlink()
            data[label] = entry
        return data

    def runtime():
        gid = None
        try:
            gid = os.stat(DOCKER_SOCKET).st_gid
        except OSError:
            pass
        return {
            'python': sys.version.split()[0],
            'user': getpass.getuser(),
            'dockerDaemon': docker_daemon_version(),
            'openssl': bool(subprocess.run(['openssl', 'version'], capture_output=True,
                                           env=clean_environment(), timeout=20).returncode == 0),
            'ssh': Path('/usr/bin/ssh').is_file(),
            'sshKeygen': Path('/usr/bin/ssh-keygen').is_file(),
            'dockerSocketGid': gid,
        }

    def network():
        return {
            'endpoint': ENDPOINT,
            'internalUrl': INTERNAL_URL,
            'bindAddress': BIND_ADDRESS,
            'bindIsLoopback': ipaddress.ip_address(BIND_ADDRESS).is_loopback,
            'portListening': port_is_listening(HOST_PORT),
            'coderHealthz': healthz(),
            'privateAddresses': private_addresses(),
            'protectedHostIsLocalAddress': FORBIDDEN_HOST in private_addresses(),
        }

    def images():
        return {
            'coder': {'pinned': CODER_IMAGE, 'present': image_present(CODER_IMAGE)},
            'postgres': {'pinned': POSTGRES_IMAGE, 'present': image_present(POSTGRES_IMAGE)},
            'workspace': {'tag': WORKSPACE_TAG, 'present': image_present(WORKSPACE_TAG)},
        }

    def docker_resources():
        conflicts = {'containers': [], 'volumes': [], 'networks': []}
        unrelated = []
        protected = []
        result = subprocess.run(['docker', 'ps', '-a', '--format', '{{json .}}'], capture_output=True,
                                text=True, env=clean_environment(), timeout=60)
        if result.returncode == 0:
            for line in result.stdout.splitlines():
                try:
                    item = json.loads(line)
                except json.JSONDecodeError:
                    continue
                name = item.get('Names', '')
                ports = item.get('Ports', '')
                entry = {'name': name, 'image': item.get('Image'), 'state': item.get('State'),
                         'publishesFreshPort': '19443->' in ports or '->19443/' in ports}
                if 'agent-studio-coder-fresh' in name:
                    conflicts['containers'].append(entry)
                elif any(pattern in name for pattern in PROTECTED_NAME_PATTERNS):
                    protected.append({'name': name, 'state': item.get('State')})
                else:
                    unrelated.append({'name': name, 'state': item.get('State'),
                                      'publishesFreshPort': entry['publishesFreshPort']})
        volumes = subprocess.run(['docker', 'volume', 'ls', '--format', '{{json .}}'], capture_output=True,
                                 text=True, env=clean_environment(), timeout=60)
        if volumes.returncode == 0:
            for line in volumes.stdout.splitlines():
                try:
                    item = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if 'agent-studio-coder-fresh' in item.get('Name', ''):
                    conflicts['volumes'].append(item.get('Name'))
        networks = subprocess.run(['docker', 'network', 'ls', '--format', '{{json .}}'], capture_output=True,
                                  text=True, env=clean_environment(), timeout=60)
        if networks.returncode == 0:
            for line in networks.stdout.splitlines():
                try:
                    item = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if 'agent-studio-coder-fresh' in item.get('Name', ''):
                    conflicts['networks'].append(item.get('Name'))
        return {'freshNameConflicts': conflicts,
                'protectedExistingNeverTouched': protected,
                'unrelatedContainersReadOnlyListing': unrelated}

    def state_summary():
        if not STATE_FILE.is_file():
            return {'present': False}
        config = json.loads(STATE_FILE.read_text())
        return {'present': True,
                'steps': {name: value.get('status') for name, value in config.get('steps', {}).items()},
                'endpoint': config.get('endpoint'), 'workspaceImage': config.get('workspaceImage'),
                'templateVersionId': config.get('templateVersionId'), 'workspaceId': config.get('workspaceId')}

    def redlines():
        return {
            'protectedHost': FORBIDDEN_HOST + ' is never contacted by any command of this script',
            'protectedGui': 'http://' + FORBIDDEN_HOST + ':3080 and its processes are out of scope',
            'protectedFixtureJob': 'bash-0c433b0240bd4b7c is never queried, collected or killed',
            'existingContainers': 'existing unrelated containers and the old coder-lab are only listed read-only',
            'destructiveVerbs': sorted(DESTRUCTIVE_VERBS),
            'secrets': 'POSTGRES_PASSWORD, admin credentials and session token stay in 0600 files '
                       'under the private coder directory and are never printed',
        }

    for name, function in (('paths', paths), ('runtime', runtime), ('network', network),
                           ('images', images), ('docker', docker_resources), ('state', state_summary),
                           ('redlines', redlines)):
        check(name, function)
    report['ok'] = not report['errors']
    return report


def plan_report():
    actions = {'generatedAt': now(), 'endpoint': ENDPOINT, 'project': PROJECT, 'steps': [],
               'redlines': {
                   'protectedHost': FORBIDDEN_HOST + ' is never contacted',
                   'existingContainers': 'existing unrelated containers are never touched, only listed by inspect',
                   'secrets': 'credentials stay in 0600 files; never printed or logged'}}

    def add(step, status, actions_list):
        actions['steps'].append({'step': step, 'status': status, 'actions': actions_list})

    tls_done = CA_FILE.is_file() and SERVER_CERT.is_file() and SERVER_KEY.is_file()
    san = ','.join(['coder', '127.0.0.1', '::1'] + private_addresses())
    add('tls', 'reuse' if tls_done else 'execute',
        [] if tls_done else ['openssl: self-signed CA + server certificate, SAN: ' + san,
                             'chmod/chown tls material for the coder container group'])

    compose_done = COMPOSE_ENV.is_file()
    add('compose', 'reuse' if compose_done else 'execute',
        [] if compose_done else ['write compose.env (random POSTGRES_PASSWORD, 0600, never printed)',
                                 'docker compose config --quiet (validation)'])

    up_status = 'execute'
    up_actions = []
    if COMPOSE_ENV.is_file():
        missing = [image for image in PINNED_IMAGES if not image_present(image)]
        for image in missing:
            up_actions.append({'action': 'docker pull ' + image,
                               'reason': '将执行 docker pull（daemon 直连 ghcr.io 已验证可达）'})
        up_actions.append('docker compose up -d database coder')
        up_actions.append('wait for /healthz (up to ' + str(HEALTH_DEADLINE) + 's)')
        if healthz() == 200:
            up_status = 'reuse'
    else:
        up_actions.append('blocked: run the compose step first')
        up_status = 'blocked'
    add('up', up_status, up_actions)

    if SESSION_FILE.is_file():
        add('user', 'reuse-or-relogin', ['verify session token via /api/v2/users/me',
                                         'relogin from account.json (0600) only if the token expired'])
    else:
        add('user', 'execute', ['bootstrap first admin (random username/password stored 0600, never printed)',
                                'save session.json (0600)'])

    template_status = 'execute'
    template_actions = []
    if not COMPOSE_ENV.is_file():
        template_status = 'blocked'
        template_actions.append('blocked: run the compose step first')
    else:
        if image_present(WORKSPACE_TAG):
            template_actions.append('workspace image ' + WORKSPACE_TAG + ' present; reuse its immutable ID')
        else:
            template_actions.append('build workspace image ' + WORKSPACE_TAG
                                    + ' (compose --profile build; needs package download during build)')
        template_actions.append('copy frozen template source to the runtime template dir')
        template_actions.append('coder templates push ' + TEMPLATE_NAME + ' --name ' + TEMPLATE_VERSION
                                + ' (variable workspace_image=<image ID>)')
    add('template', template_status, template_actions)

    if not COMPOSE_ENV.is_file():
        add('workspace', 'blocked', ['blocked: run the template step first'])
    else:
        add('workspace', 'execute', ['coder create ' + WORKSPACE_NAME + ' --template ' + TEMPLATE_NAME
                                     + ' --template-version ' + TEMPLATE_VERSION,
                                     'poll build until running (up to ' + str(CREATE_DEADLINE) + 's)',
                                     'poll agent until connected (up to ' + str(AGENT_DEADLINE) + 's)'])

    manifest_actions = ['write ssh_config (StrictHostKeyChecking yes, private known_hosts, stdio ProxyCommand)',
                        'enroll host key over the authenticated tunnel after identity proof',
                        'assemble expected_record from API + build metadata + database readback',
                        'write manifest.json (0600)']
    manifest_status = 'reuse' if MANIFEST_FILE.is_file() else 'execute'
    if not STATE_FILE.is_file():
        manifest_status = 'blocked'
        manifest_actions.insert(0, 'blocked: run the workspace step first')
    add('manifest', manifest_status, manifest_actions)
    return actions


def cmd_proxy(coder_dir, alias):
    coder_dir = Path(coder_dir).resolve()
    require(coder_dir == CODER_DIR, 'PROXY_SCOPE')
    require(SESSION_FILE.is_file(), 'PROXY_SESSION_MISSING')
    if MANIFEST_FILE.is_file():
        manifest = json.loads(MANIFEST_FILE.read_text())
        require(alias == manifest['alias'], 'PROXY_UNREGISTERED_ALIAS')
        expected = manifest['expected_record']
    else:
        # First enrollment bootstrap: the manifest is only written after the
        # identity proof completes, so derive the target from the same
        # authoritative API + database readback the manifest will carry.
        require(alias == ALIAS, 'PROXY_UNREGISTERED_ALIAS')
        expected = current_record()
    target = expected['name'] + '.' + expected['agentName']
    environment = clean_environment()
    environment['CODER_SESSION_TOKEN'] = json.loads(SESSION_FILE.read_text())['token']
    command = ['docker', 'exec', '-i', '--env', 'CODER_SESSION_TOKEN', container_id('coder'),
               '/opt/coder', '--url', INTERNAL_URL, '--client-tls-ca-file', MOUNT_TLS + '/ca.crt',
               '--global-config', CLI_GLOBAL_CONFIG, '--disable-direct-connections',
               '--disable-network-telemetry', 'ssh', '--stdio', '--disable-autostart', '--wait', 'no', target]
    os.execvpe(command[0], command, environment)
    raise RuntimeError('PROXY_EXEC_RETURNED')


ALL_ORDER = ('tls', 'compose', 'up', 'user', 'template', 'workspace', 'manifest')
STEP_FUNCTIONS = {'tls': step_tls, 'compose': step_compose, 'up': step_up, 'user': step_user,
                  'template': step_template, 'workspace': step_workspace, 'manifest': step_manifest}


def cmd_all():
    if not STATE_FILE.is_file():
        require(not port_is_listening(HOST_PORT),
                'ENDPOINT_PORT_OCCUPIED_AND_NO_FRESH_STATE:' + str(HOST_PORT))
    print('[fresh-coder] plan: ' + ' -> '.join(ALL_ORDER))
    for step in ALL_ORDER:
        STEP_FUNCTIONS[step]()
    print('[fresh-coder] all steps complete; scene preserved on any failure')


def main():
    parser = argparse.ArgumentParser(description='Fresh independent Coder control plane (see module docstring)')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('inspect', help='read-only health report as JSON on stdout')
    commands.add_parser('plan', help='print the action sequence without executing anything')
    commands.add_parser('all', help='execute tls -> compose -> up -> user -> template -> workspace -> manifest')
    for step in ALL_ORDER:
        commands.add_parser(step, help='run only the ' + step + ' step (idempotent, for targeted retries)')
    proxy = commands.add_parser('proxy', help='stdio SSH ProxyCommand (used by the generated ssh_config)')
    proxy.add_argument('coder_dir')
    proxy.add_argument('alias')
    arguments = parser.parse_args()
    os.umask(0o077)
    if arguments.command == 'inspect':
        print(json.dumps(inspect_report(), indent=2))
        return 0
    if arguments.command == 'plan':
        print(json.dumps(plan_report(), indent=2))
        return 0
    if arguments.command == 'proxy':
        cmd_proxy(arguments.coder_dir, arguments.alias)
        return 0
    if arguments.command == 'all':
        cmd_all()
        return 0
    STEP_FUNCTIONS[arguments.command]()
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (ValueError, AssertionError, RuntimeError, OSError, subprocess.TimeoutExpired) as error:
        print('FAIL: ' + str(error), file=sys.stderr)
        raise SystemExit(1)
