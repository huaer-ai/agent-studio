// SSH host backend built on the official dsh SSH packages (dsh-ssh,
// dsh-fs-ssh, dsh-subprocess-ssh). One isolated Cordis context per
// environment root gives a ready ctx.fs / ctx.subprocess pair that the
// session router hands to native consumers unchanged.
//
// What this module adds on top of the official packages (docs/09 section 5.3):
//  - helper provisioning: install the version-matched helper on the host,
//    then prove its digest equals the locally installed copy of the same
//    release before any connection uses it;
//  - machine identity: record a stable host identity at registration so a
//    different machine behind the same alias is detected;
//  - loss notification: distinguish a deliberate close from connection loss.
//
// The host key itself is pinned by OpenSSH (StrictHostKeyChecking=yes is
// forced by dsh-ssh); this module never adds or relaxes known_hosts entries.
import {createHash} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {hostname} from 'node:os';
import {basename,dirname,join,posix} from 'node:path';
import {pathToFileURL} from 'node:url';
import {StudioError,requireThat} from '../store.mjs';
import {sshWorkspaceSandbox} from './ssh-workspace-sandbox.mjs';

export const SSH_ALIAS=/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/;
const VERSION=/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const SAFE_PATH=/^\/[A-Za-z0-9_.\/@+-]*$/;
const HELPER_PACKAGE='@deepseek-ai/dsh-ssh';
const SSH_PACKAGES=Object.freeze({
  sessionData:['dsh-session-data-persisted','PersistedSessionDataService'],
  projection:['dsh-session-projection','SessionProjectionRegistry'],
  policy:['dsh-sandbox-policy','SandboxPolicyService'],
  ssh:['dsh-ssh','SshConnection'],
  fs:['dsh-fs-ssh','SshFileSystem'],
  subprocess:['dsh-subprocess-ssh','SshSubprocessRuntime'],
  sandbox:['dsh-sandbox-ssh','SshSandboxProvider'],
});

const REASON_TOKEN=/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;
/**
 * What an ssh failure (exit status 255) was, read from ssh's own last line, so a host row can say whether the login was
 * refused, the host key did not match, or the machine could not be reached. Any other shape keeps the generic code.
 */
export function sshFailureCode(line) {
  const text=String(line ?? '');
  if(/host key verification failed|remote host identification has changed|host key for .* has changed/i.test(text)) return 'ssh-host-key-failed';
  if(/permission denied|too many authentication failures|no supported authentication methods/i.test(text)) return 'ssh-auth-failed';
  if(/connection refused|timed out|no route to host|network is unreachable|could not resolve hostname|name or service not known|connection closed by|connection reset|kex_exchange_identification/i.test(text)) return 'ssh-unreachable';
  return 'ssh-connect-failed';
}
const quote=value=>`'${value}'`;
function safePath(value,code) {requireThat(typeof value==='string' && SAFE_PATH.test(value) && !/(?:^|\/)\.\.(?:\/|$)/.test(value),code);return value;}

/** Run a POSIX sh script on the host over the deployment's OpenSSH alias (script on stdin, no quoting round trip). */
export function sshScript(alias,script,{timeoutMs=120000,ssh='ssh'}={}) {
  requireThat(SSH_ALIAS.test(alias ?? ''),'invalid-ssh-alias');
  return new Promise((resolve,reject)=>{
    const child=execFile(ssh,['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ForwardAgent=no','-o','ClearAllForwardings=yes','--',alias,'sh -s'],
      {timeout:timeoutMs,maxBuffer:1024*1024,killSignal:'SIGKILL'},(error,stdout,stderr)=>{
        if(error) {
          const last=String(stderr).trim().split('\n').slice(-1)[0];
          // Our own scripts end a refusal with one lower-case reason (`node-missing`, `not-a-directory`): that
          // reason is the code, so what a host row keeps (and shows after a reload) says why, not just "script failed".
          const reason=error.killed || error.code===255 ? undefined : REASON_TOKEN.test(last ?? '') ? last : undefined;
          const failure=new StudioError(error.killed?'ssh-timeout':error.code===255?sshFailureCode(last):reason ?? 'ssh-script-failed',
            `ssh ${alias}: ${last || error.message}`);
          failure.exitCode=error.code;reject(failure);return;
        }
        if(inputError || !child.stdin.writableFinished) {
          const failure=new StudioError('ssh-script-failed',`ssh ${alias}: script input was not delivered`);
          failure.cause=inputError;
          reject(failure);return;
        }
        resolve({stdout:String(stdout),stderr:String(stderr)});
      });
    // SSH can exit before consuming stdin. Its Socket emits a separate error
    // (#100); keep the exit status and stderr above authoritative on failure.
    let inputError;
    child.stdin.on('error',error=>{inputError=error;});
    child.stdin.end(script);
  });
}

/** The identity of a machine: canonical SHA-256 matching Go hostfs.MachineIdentity() and bootstrap.sh (#41). */
export const identityOf=({machine,hostname})=>{
  const rawHost=String(hostname ?? '').trim();
  const dot=rawHost.indexOf('.');
  const shortHost=dot>0?rawHost.slice(0,dot):rawHost;
  const trimmedMid=String(machine ?? '').trim();
  const mid=trimmedMid || shortHost;
  return createHash('sha256').update(`${mid}\n${shortHost}\n`).digest('hex');
};

export async function localHostIdentity() {
  for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const machine = (await readFile(path, 'utf8')).trim();
      if (machine) return identityOf({ machine, hostname: hostname() });
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return identityOf({ hostname: hostname() });
}

const READ_MACHINE_ID_SH=`MID=""
for f in /etc/machine-id /var/lib/dbus/machine-id; do
  if [ -r "$f" ]; then _v="$(tr -d ' \\t\\r\\n' < "$f" 2>/dev/null || true)"; if [ -n "$_v" ]; then MID="$_v"; break; fi; fi
done
printf 'machine=%s\\n' "$MID"
printf 'hostname=%s\\n' "$(hostname -s 2>/dev/null || hostname)"`;

/** Read a host's identity now (one SSH command), for comparison with the one recorded at registration. */
export async function readHostIdentity(alias,{timeoutMs=30000,ssh}={}) {
  const {stdout}=await sshScript(alias,`${READ_MACHINE_ID_SH}\n`,{timeoutMs,ssh});
  return identityOf(parseFacts(stdout));
}

/** One short POSIX script: cores, one-minute load, memory (kB) and free space (kB) of the home directory. Linux gives all four; others may give fewer. */
export const RESOURCES_SCRIPT=`printf 'cores=%s\\n' "$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || true)"
printf 'load1=%s\\n' "$(cut -d' ' -f1 /proc/loadavg 2>/dev/null || true)"
printf 'memory=%s\\n' "$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{if(t>0) print t, a+0}' /proc/meminfo 2>/dev/null || true)"
printf 'disk_free_kb=%s\\n' "$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2{print $4}')"
`;

const number=(text,{integer=false}={})=>{
  const value=Number(String(text ?? '').trim());
  return String(text ?? '').trim()!=='' && Number.isFinite(value) && value>=0 && (!integer || Number.isInteger(value))?value:null;
};

/** What the probe printed, as numbers or null where the host does not say. */
export function parseResources(stdout) {
  const facts=parseFacts(String(stdout));
  const [total,available]=String(facts.memory ?? '').trim().split(/\s+/);
  const result={cores:number(facts.cores,{integer:true}),load1:number(facts.load1),memory_total_kb:number(total,{integer:true}),memory_available_kb:number(available,{integer:true}),disk_free_kb:number(facts.disk_free_kb,{integer:true})};
  if(result.cores===0) result.cores=null;
  if(result.memory_total_kb===0) {result.memory_total_kb=null;result.memory_available_kb=null;}
  return result;
}

/**
 * How much room a host has, from 0 to 1: the share of its cores not busy and the share of its memory available,
 * averaged over what is known. `unknown` when the host reported neither (ranked last).
 */
export function headroom(resources) {
  const parts=[];
  if(resources.cores!==null && resources.load1!==null) parts.push(Math.min(1,Math.max(0,1-resources.load1/resources.cores)));
  if(resources.memory_total_kb!==null && resources.memory_available_kb!==null) parts.push(Math.min(1,resources.memory_available_kb/resources.memory_total_kb));
  return parts.length===0?{score:0,unknown:true}:{score:Math.round(parts.reduce((a,b)=>a+b,0)/parts.length*1000)/1000,unknown:false};
}

export async function readHostResources(alias,{timeoutMs=15000,ssh}={}) {
  const {stdout}=await sshScript(alias,RESOURCES_SCRIPT,{timeoutMs,ssh});
  return parseResources(stdout);
}

function parseFacts(stdout) {
  const facts={};
  for(const line of stdout.split('\n')) {
    const at=line.indexOf('=');
    if(at>0) facts[line.slice(0,at)]=line.slice(at+1);
  }
  return facts;
}

/**
 * Copy the local install tree (the same release, same bytes) to the host.
 * Hosts often have no registry access; the digest check afterwards still
 * proves the entry on the host equals the local release. Extraction lands in
 * a temporary directory renamed into place, so an interrupted upload never
 * leaves a half-written release.
 */
export function uploadHelperTree(alias,{modules,version,installRoot,timeoutMs=300000,ssh='ssh'}) {
  requireThat(SSH_ALIAS.test(alias ?? ''),'invalid-ssh-alias');
  requireThat(VERSION.test(version ?? ''),'invalid-helper-version');
  requireThat(basename(modules)==='node_modules','invalid-helper-modules');
  if(installRoot!==undefined) safePath(installRoot,'invalid-install-root');
  const remote=`set -eu
base=${installRoot===undefined?'"$HOME/.agent-studio/helper"':quote(installRoot)}
root="$base/${version}"
if [ -f "$root/node_modules/${HELPER_PACKAGE}/lib/helper.js" ]; then cat >/dev/null; exit 0; fi
mkdir -p "$base"
tmp="$root.partial.$$"
rm -rf "$tmp"
mkdir -p "$tmp"
tar -xzf - -C "$tmp"
mv "$tmp" "$root"`;
  return new Promise((resolve,reject)=>{
    const pack=spawn('tar',['-czf','-','-C',dirname(modules),'node_modules'],{stdio:['ignore','pipe','pipe']});
    const child=spawn(ssh,['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ForwardAgent=no','-o','ClearAllForwardings=yes','--',alias,remote],{stdio:['pipe','ignore','pipe']});
    let stderr='',packStderr='',pipeAborted=false,settled=false;
    const timer=setTimeout(()=>{pipeAborted=true;child.kill('SIGKILL');pack.kill('SIGKILL');finish(new StudioError('ssh-timeout','helper upload timed out'));},timeoutMs);
    const finish=error=>{if(settled) return;settled=true;clearTimeout(timer);error?reject(error):resolve();};
    const onPipeError=error=>{
      pipeAborted=true;
      pack.kill('SIGTERM');
      if(error?.code!=='EPIPE') stderr=`${stderr}\n${error?.message ?? error}`.slice(-4096);
    };
    child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-4096);});
    pack.stderr.on('data',chunk=>{packStderr=(packStderr+chunk).slice(-4096);});
    child.stdin.on('error',onPipeError);
    pack.stdout.on('error',onPipeError);
    pack.stdout.pipe(child.stdin);
    pack.on('error',error=>{child.kill('SIGTERM');finish(new StudioError('helper-pack-failed',error.message));});
    child.on('error',error=>{pipeAborted=true;pack.kill('SIGTERM');finish(new StudioError('ssh-connect-failed',error.message));});
    pack.on('close',(code,signal)=>{
      if(code!==0 && !pipeAborted && signal!=='SIGPIPE' && !settled) {
        child.kill('SIGTERM');
        const detail=packStderr.trim().split('\n').slice(-1)[0];
        finish(new StudioError('helper-pack-failed',detail?`tar exited ${code}: ${detail}`:`tar exited ${code}`));
      }
    });
    child.on('close',code=>{
      pipeAborted=true;
      pack.kill('SIGTERM');
      const last=stderr.trim().split('\n').slice(-1)[0];
      code===0?finish():finish(new StudioError(code===255?sshFailureCode(last):'helper-upload-failed',`ssh ${alias}: ${last || `exit ${code}`}`));
    });
  });
}

/** sha256 of the helper entry inside a local install tree of the same release. */
export async function localHelperDigest(modules) {
  const entry=join(modules,HELPER_PACKAGE,'lib/helper.js');
  const manifest=JSON.parse(await readFile(join(modules,HELPER_PACKAGE,'package.json'),'utf8'));
  return {version:manifest.version,sha256:createHash('sha256').update(await readFile(entry)).digest('hex')};
}

/**
 * Install (idempotently) the version-matched helper on the host and verify it.
 * @param alias OpenSSH alias of the host
 * @param options.version helper release; must equal the local install
 * @param options.expectedSha256 digest of the same release's helper entry, computed locally
 * @param options.node absolute Node path on the host (default: `node` on the login PATH)
 * @param options.installRoot absolute directory for helper releases (default ~/.agent-studio/helper)
 * @param options.upload local node_modules tree of the same release to copy instead of installing from npm
 * @param options.executables absolute host paths of `claude` / `codex` to use instead of looking them up on PATH
 * @returns verified helper coordinates and host identity facts
 */
export async function provisionHelper(alias,{version,expectedSha256,node,installRoot,npm,upload,executables={},timeoutMs=300000,ssh}={}) {
  requireThat(VERSION.test(version ?? ''),'invalid-helper-version');
  // `upload` (a local node_modules tree of the same release) avoids needing
  // registry access on the host; without it the host installs from npm.
  if(upload!==undefined) await uploadHelperTree(alias,{modules:upload,version,installRoot,timeoutMs,ssh});
  requireThat(/^[0-9a-f]{64}$/.test(expectedSha256 ?? ''),'invalid-helper-digest');
  if(node!==undefined) safePath(node,'invalid-node-path');
  if(installRoot!==undefined) safePath(installRoot,'invalid-install-root');
  if(npm!==undefined) safePath(npm,'invalid-npm-path');
  const pinned={};
  for(const name of ['claude','codex','agy','opencode']) if(executables[name]!==undefined) pinned[name]=safePath(executables[name],`invalid-${name}-path`);
  const script=`set -eu
node=${node===undefined?'"$(command -v node || true)"':quote(node)}
npm=${npm===undefined?'"$(command -v npm || true)"':quote(npm)}
base=${installRoot===undefined?'"$HOME/.agent-studio/helper"':quote(installRoot)}
root="$base/${version}"
entry="$root/node_modules/${HELPER_PACKAGE}/lib/helper.js"
[ -n "$node" ] && [ -x "$node" ] || { echo "node-missing" >&2; exit 3; }
if [ ! -f "$entry" ]; then
  [ -n "$npm" ] || { echo "npm-missing" >&2; exit 4; }
  mkdir -p "$root"
  cd "$root"
  [ -f package.json ] || printf '{"private":true}' > package.json
  "$npm" install --ignore-scripts --no-audit --no-fund --loglevel=error "${HELPER_PACKAGE}@${version}" >&2
fi
printf 'node=%s\\n' "$node"
printf 'nodeVersion=%s\\n' "$("$node" --version)"
printf 'entry=%s\\n' "$entry"
printf 'sha256=%s\\n' "$(sha256sum "$entry" | cut -d' ' -f1)"
${READ_MACHINE_ID_SH}
printf 'uname=%s\\n' "$(uname -sm)"
printf 'rg=%s\\n' "$(command -v rg || true)"
printf 'git=%s\\n' "$(command -v git || true)"
# A path a person pinned must run; checked outside any command substitution, whose exit would not stop the script.
pinned_check() { [ -z "$2" ] || [ -x "$2" ] || { echo "$1-not-executable" >&2; exit 5; }; }
pinned_check claude ${quote(pinned.claude ?? '')}
pinned_check codex ${quote(pinned.codex ?? '')}
pinned_check agy ${quote(pinned.agy ?? '')}
pinned_check opencode ${quote(pinned.opencode ?? '')}
cli() { if [ -n "$2" ]; then printf '%s' "$2"; else command -v "$1" || true; fi; }
printf 'claude=%s\\n' "$(cli claude ${quote(pinned.claude ?? '')})"
printf 'codex=%s\\n' "$(cli codex ${quote(pinned.codex ?? '')})"
printf 'agy=%s\\n' "$(cli agy ${quote(pinned.agy ?? '')})"
printf 'opencode=%s\\n' "$(cli opencode ${quote(pinned.opencode ?? '')})"
`;
  const facts=parseFacts((await sshScript(alias,script,{timeoutMs,ssh})).stdout);
  requireThat(facts.sha256===expectedSha256,'helper-digest-mismatch');
  safePath(facts.node,'invalid-node-path');safePath(facts.entry,'invalid-helper-path');
  const major=Number(/^v(\d+)\./.exec(facts.nodeVersion ?? '')?.[1]);
  requireThat(major>=22,'host-node-too-old');
  const identity=identityOf(facts);
  return {version,helper:facts.entry,sha256:facts.sha256,node:facts.node,nodeVersion:facts.nodeVersion,
    identity,hostname:facts.hostname,platform:facts.uname,tools:{rg:facts.rg||null,git:facts.git||null,claude:facts.claude||null,codex:facts.codex||null,agy:facts.agy||null,opencode:facts.opencode||null,pinned}};
}

export const BROWSE_LIMIT=500;
const shellQuote=value=>`'${value.replaceAll("'","'\\''")}'`;

/** The shell program that lists the sub-directories of one host directory (POSIX sh; the path is quoted, never interpolated bare). */
export function browseScript(path,{hidden=false}={}) {
  const target=path===undefined?'"$HOME"':shellQuote(path);
  return `set -eu
dir=${target}
[ -d "$dir" ] || { echo "not-a-directory" >&2; exit 3; }
cd "$dir" 2>/dev/null || { echo "permission-denied" >&2; exit 4; }
printf 'path=%s\n' "$(pwd -P)"
printf 'home=%s\n' "$HOME"
nl='
'
count=0
for entry in ${hidden?'.[!.]* ..?* ':''}*; do
  [ -d "$entry" ] || continue
  case "$entry" in *"$nl"*) continue;; esac
  count=$((count+1))
  [ "$count" -le ${BROWSE_LIMIT+1} ] || break
  printf 'dir=%s\n' "$entry"
done
`;
}

/** Parse browseScript output into a bounded, sorted listing. */
export function parseBrowse(stdout) {
  const facts={entries:[]};
  for(const line of stdout.split('\n')) {
    const at=line.indexOf('=');
    if(at<=0) continue;
    const key=line.slice(0,at),value=line.slice(at+1);
    if(key==='dir') facts.entries.push(value);
    else facts[key]=value;
  }
  const truncated=facts.entries.length>BROWSE_LIMIT;
  const names=[...new Set(facts.entries)].sort((left,right)=>left.localeCompare(right)).slice(0,BROWSE_LIMIT);
  return {path:facts.path,home:facts.home,entries:names,truncated};
}

/**
 * List the sub-directories of a directory on a host (every directory, readable or not, is a candidate
 * workspace root; this only helps a person choose one). `path` defaults to the host user's home.
 */
export async function browseDirectory(alias,{path,hidden=false}={},{script=sshScript,timeoutMs=20000}={}) {
  if(path!==undefined) requireThat(typeof path==='string' && path.startsWith('/') && path.length<=4096 && !/[\u0000-\u001f]/.test(path),'invalid-browse-path');
  let output;
  try {output=await script(alias,browseScript(path,{hidden}),{timeoutMs});}
  catch(error) {
    const detail=String(error.message ?? '');
    if(/not-a-directory/.test(detail)) throw new StudioError('not-a-directory',`not a directory on the host: ${path}`);
    if(/permission-denied/.test(detail)) throw new StudioError('permission-denied',`cannot open ${path}`);
    throw error;
  }
  const listing=parseBrowse(output.stdout);
  requireThat(typeof listing.path==='string' && listing.path.startsWith('/'),'browse-failed');
  return {...listing,parent:listing.path==='/'?null:posix.dirname(listing.path)};
}

async function loadPackages(modules) {
  const loaded={};
  const cordis=await import(pathToFileURL(join(modules,'@deepseek-ai/cordis/lib/index.js')).href);
  for(const [key,[name,exported]] of Object.entries(SSH_PACKAGES)) {
    const module=await import(pathToFileURL(join(modules,'@deepseek-ai',name,'lib/index.js')).href);
    loaded[key]=module[exported] ?? module.default;
    requireThat(typeof loaded[key]==='function','ssh-package-missing',name);
  }
  return {Context:cordis.Context,...loaded};
}

/**
 * Open one environment root on a provisioned host.
 * @returns {fs, subprocess, sandbox, connection, lost, close} — `sandbox` confines
 *   argv on the host itself and limits workspace-write to the project; `lost` resolves
 *   with the failure when the connection drops without a deliberate close.
 */
export async function openSshEnvironment({alias,helper,node,workspace,modules,mode='workspace-write',readyTimeoutMs=30000,requestTimeoutMs,leaseMs,sandboxUnavailable}) {
  requireThat(SSH_ALIAS.test(alias ?? ''),'invalid-ssh-alias');
  safePath(workspace,'invalid-workspace-root');safePath(helper.helper,'invalid-helper-path');safePath(node ?? helper.node,'invalid-node-path');
  const packages=await loadPackages(modules);
  const ctx=new packages.Context(),fibers=[];
  const plug=(plugin,config)=>{fibers.push(ctx.plugin(plugin,config));};
  plug(packages.sessionData);
  plug(packages.projection);
  plug(packages.policy,{mode,workspaceRoot:workspace});
  plug(packages.ssh,{host:alias,helper:helper.helper,helperHash:helper.sha256,workspace,launch:{kind:'node-script',node:node ?? helper.node},
    ...(requestTimeoutMs===undefined?{}:{requestTimeoutMs}),...(leaseMs===undefined?{}:{leaseMs})});
  plug(packages.fs);
  plug(packages.subprocess);
  plug(packages.sandbox);
  let closing=false,timer;
  const close=async()=>{
    if(closing) return;closing=true;clearTimeout(timer);
    for(const fiber of fibers.reverse()) {try {await fiber.dispose();} catch { /* best-effort teardown */ }}
  };
  try {
    const services=await new Promise((resolve,reject)=>{
      timer=setTimeout(()=>reject(new StudioError('ssh-environment-timeout')),readyTimeoutMs);
      ctx.inject(['ssh','fs','subprocess','sandbox'],scope=>{resolve({fs:scope.fs,subprocess:scope.subprocess,sandbox:scope.sandbox,connection:scope.ssh});});
    });
    clearTimeout(timer);
    const remote=await services.connection.ready;
    const sandbox=sshWorkspaceSandbox({...services,remote,unavailable:sandboxUnavailable});
    const lost=new Promise(resolve=>{
      services.connection.lifetime.signal.addEventListener('abort',()=>{
        if(!closing) resolve(new StudioError('channel-disconnected',services.connection.failure?.message ?? 'ssh connection lost'));
      },{once:true});
    });
    return {...services,sandbox,lost,close};
  } catch(error) {
    await close();
    throw error instanceof StudioError?error:new StudioError('ssh-environment-failed',error?.message ?? String(error));
  }
}
