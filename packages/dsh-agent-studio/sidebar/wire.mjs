// Shared by the Sidebar bridge's routes: the Sidebar's wire envelope, bounded bodies, workspace paths and error mapping.
import {homedir} from 'node:os';
import {posix} from 'node:path';

export class WireError extends Error {
  constructor(code,message,status=400) {super(message);this.code=code;this.status=status;}
}

const jsonHeaders=()=>({'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
// Explicit content-length lets DSH's webServer bypass async gzip for small Sidebar JSON payloads (#31).
export const send=(res,status,body)=>{
  const text=JSON.stringify(body);
  res.writeHead(status,{...jsonHeaders(),'content-length':Buffer.byteLength(text)});
  res.end(text);
};
export const sendListing=(res,value)=>send(res,200,{ok:true,value});
export const fail=(res,status,code,message)=>send(res,status,{ok:false,error:{code,message}});

export async function readBody(req,limit=1<<20) {
  const chunks=[];let total=0;
  for await (const chunk of req) {
    const bytes=typeof chunk==='string'?Buffer.from(chunk):chunk;
    total+=bytes.length;
    if(total>limit) throw new WireError('too-large','request body too large',413);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

/** The same request, readable again, for the Sidebar's own handler: everything but the body is the original's. */
export function replayable(req,body) {
  return Object.create(req,{[Symbol.asyncIterator]:{value:async function*(){yield body;}}});
}

// ---- namespace: the client's absolute paths are under the session's working directory (the anchor or a folder in it)

/** A path the client sent, as a workspace-relative path ('' for the workspace root). */
export function relativeToWorkspace(anchor,cwd,raw) {
  const value=String(raw);
  if(value==='~' || value.startsWith('~/') || value.includes('\0')) throw new WireError('bad-request','that path is not inside the workspace');
  const absolute=value.startsWith('/')?posix.normalize(value):posix.normalize(posix.join(cwd,value));
  const relative=posix.relative(anchor,absolute);
  if(relative==='..' || relative.startsWith('../') || posix.isAbsolute(relative)) throw new WireError('bad-request','that path is outside the workspace');
  return relative;
}

const under=(root,path)=>path===root || path.startsWith(root.endsWith('/')?root:`${root}/`);

export function normalizeAnchorPath(raw) {
  if(typeof raw!=='string' || raw==='' || raw.includes('\0')) return undefined;
  let candidate=raw.startsWith('//')?raw.replace(/^\/+/,'/'):raw;
  if(candidate==='~' || candidate.startsWith('~/')) {
    const home=homedir();
    candidate=candidate==='~'?home:`${home}${candidate.slice(1)}`;
  } else if(candidate==='/~' || candidate.startsWith('/~/')) {
    const home=homedir();
    candidate=candidate==='/~'?home:`${home}${candidate.slice(2)}`;
  }
  if(!candidate.startsWith('/')) return undefined;
  return posix.normalize(candidate.replace(/^\/+/,'/'));
}

/**
 * True when `raw` (including `//...` UNC-form and `~`/`~/`/`/~/` home-relative spellings)
 * normalizes to `anchorsRoot` or any path beneath it.
 */
export function pathUnderAnchors(anchorsRoot,raw) {
  if(typeof anchorsRoot!=='string' || anchorsRoot==='' || !anchorsRoot.startsWith('/')) return false;
  const norm=normalizeAnchorPath(raw);
  if(norm===undefined) return false;
  let root=posix.normalize(anchorsRoot.replace(/^\/+/,'/'));
  if(root.length>1 && root.endsWith('/')) root=root.slice(0,-1);
  const prefix=root==='/'?'/':`${root}/`;
  return norm===root || norm.startsWith(prefix);
}

/**
 * A path the client sent, as a workspace-relative path. The client is shown the host's own paths (they are what the agent's
 * tool output and the person's terminal say too), so those are accepted; so are the session's own directory (the anchor) and
 * paths relative to it, which are what dsh itself hands the client first.
 */
export function clientRelative(session,raw) {
  const root=session.workspace?.remote_root,value=String(raw);
  if(typeof root==='string' && value.startsWith('/') && !value.includes('\0')) {
    const normalized=posix.normalize(value);
    if(under(root,normalized)) return posix.relative(root,normalized);
  }
  return relativeToWorkspace(session.anchor,session.cwd,raw);
}
/** A workspace-relative path as the client is shown it: under the host's real directory. */
export const clientPath=(session,relative)=>posix.join(session.workspace.remote_root,relative);

const FILE_CODES={'fs-conflict':[409,'fs-conflict'],'file-exists':[409,'fs-conflict'],'fs-directory':[400,'fs-directory'],'not-found':[404,'not-found'],
  'too-large':[413,'too-large'],'file-too-large':[413,'too-large'],'file-changed':[409,'fs-conflict']};
const PATH_CODES=new Set(['outside-workspace','invalid-path','invalid-name','invalid-size','invalid-range','invalid-chunk','size-mismatch']);

const CONFLICT_LIFECYCLE=new Set(['container-destroyed-externally','host-identity-changed','environment-generation-changed']);
const GONE_LIFECYCLE=new Set(['workspace-removed']);
const UNAVAILABLE_LIFECYCLE=new Set(['container-stopped','remove-result-unknown','daemon-disconnected','daemon-timeout','daemon-offline','daemon-unavailable','fs-unavailable']);

/** Why a request on a host workspace failed, in the Sidebar's error envelope. */
export function describe(failure) {
  if(failure instanceof WireError) return {status:failure.status,code:failure.code,message:failure.message};
  const code=String(failure?.code ?? 'error');
  const message=String(failure?.message ?? code);
  // The graph cursor's own signals keep their code, so the panel can offer a refresh.
  if(code==='graph-stale') return {status:409,code,message};
  if(code==='graph-limit' || code==='bad-request') return {status:400,code,message};
  if(FILE_CODES[code]) return {status:FILE_CODES[code][0],code:FILE_CODES[code][1],message};
  if(code==='credential-not-configured' || code==='profile-not-ready') return {status:400,code:'git-error',message};
  if(PATH_CODES.has(code) || code.startsWith('invalid-')) return {status:400,code:'bad-request',message};
  if(CONFLICT_LIFECYCLE.has(code)) return {status:409,code,message};
  if(GONE_LIFECYCLE.has(code)) return {status:410,code,message};
  if(UNAVAILABLE_LIFECYCLE.has(code)) return {status:503,code,message:`The host workspace is not connected (${code}). Reconnect it in Hosts.`};
  const unavailable=code.startsWith('environment-') || code==='workspace-not-found' || code==='channel-disconnected' || code.startsWith('ssh-');
  return {status:unavailable?503:400,code:unavailable?'unavailable':code.startsWith('git')?'git-error':'fs-error',
    message:unavailable?`The host workspace is not connected (${code}). Reconnect it in Hosts.`:message};
}

/** True when a failure indicates the workspace/host channel itself is unavailable or changed (never swallow as empty tree). */
export function isChannelFailure(failure) {
  const code=String(failure?.code ?? '');
  return CONFLICT_LIFECYCLE.has(code) || GONE_LIFECYCLE.has(code) || UNAVAILABLE_LIFECYCLE.has(code)
    || code.startsWith('environment-') || code==='workspace-not-found' || code==='channel-disconnected' || code.startsWith('ssh-');
}

/** Reject cross-site/same-site Fetch Metadata and cross-origin POST requests against raw Sidebar write/upload endpoints. */
export function isTrustedSidebarOrigin(req) {
  const h=req?.headers ?? {};
  const fetchSite=String(h['sec-fetch-site'] ?? '').trim().toLowerCase();
  if(fetchSite==='cross-site' || fetchSite==='same-site') return false;
  const origin=String(h.origin ?? '').trim();
  if(!origin) return true;
  try {
    const u=new URL(origin);
    if(u.protocol!=='http:' && u.protocol!=='https:') return false;
    const host=String(h.host ?? '').trim();
    return Boolean(host) && new URL(`${u.protocol}//${host}`).host===u.host;
  } catch {
    return false;
  }
}
