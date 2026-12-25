// One file operation, the half of the program that runs ON the host (the Sidebar's file tree and editor on host workspaces).
//
// Central starts it with `node --input-type=module -e <this text> <spec JSON>` (document bytes, for a save, on stdin) and
// reads back exactly one JSON line on stdout: {"ok":true,"value":…} or {"ok":false,"code":…,"message":…}.
//
// What it guarantees on the host, whatever the workspace contains:
//  - every path is relative to the workspace root and is resolved there: the directory that holds the entry, once symbolic
//    links are resolved, lies inside the root (a link in the workspace cannot lead an operation out of it), and a file that
//    is read or written is itself resolved inside the root;
//  - a row that is a symbolic link is renamed and removed as the link, never through it;
//  - the workspace root itself is never renamed or removed;
//  - a save goes to a hidden temporary file in the same directory (created exclusively) and replaces the file by rename, so
//    a reader never sees half a document; with `expectedMtimeMs` it refuses when the file changed or disappeared since it was
//    read (`fs-conflict`); the file's mode, its line ending style (CRLF) and its byte order mark are kept;
//  - creating never replaces: a name that exists is `fs-conflict`.
// It uses only node: built-ins and prints nothing but the one result line.
import {closeSync,constants,fchmodSync,fstatSync,fsyncSync,linkSync,lstatSync,mkdirSync,openSync,readdirSync,readFileSync,readSync,realpathSync,renameSync,rmSync,statSync,unlinkSync,utimesSync,writeSync} from 'node:fs';
import {basename,dirname,join,posix,sep} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {createServer} from 'node:net';

const spec=(()=>{try {return JSON.parse(process.argv[1]);} catch {return undefined;}})();

function finish(value,code=0) {process.stdout.write(`${JSON.stringify(value)}\n`,()=>process.exit(code));}
class Refusal extends Error {constructor(code,message) {super(message);this.code=code;}}
const refuse=(code,message)=>{throw new Refusal(code,message);};
const FAILURES={ENOENT:'not-found',ENOTDIR:'not-a-directory',EISDIR:'fs-directory',EACCES:'permission-denied',EPERM:'permission-denied',ENOSPC:'no-space',EROFS:'read-only',EDQUOT:'no-space',EEXIST:'fs-conflict',ENOTEMPTY:'fs-conflict'};
const failed=(error,what)=>error instanceof Refusal?error:new Refusal(FAILURES[error?.code] ?? 'fs-error',`${what} (${error?.code ?? error?.message})`);

let rootReal;
const inside=real=>real===rootReal || real.startsWith(rootReal.endsWith(sep)?rootReal:rootReal+sep);

/** A relative path from the client: no escape, no NUL; '' is the root. */
function normal(relative) {
  if(typeof relative!=='string' || relative.includes('\0') || /[\n\r]/.test(relative) || relative.length>4096) refuse('invalid-path','the path is not usable');
  const result=posix.normalize(relative===''?'.':relative.replace(/\/+$/,'')||'.');
  if(result.startsWith('/') || result==='..' || result.startsWith('../')) refuse('outside-workspace','the path leaves the workspace');
  return result==='.'?'':result;
}
/** The entry at a relative path, found through its resolved parent directory (the entry itself is not resolved). */
function entry(relative) {
  const path=normal(relative);
  if(path==='') refuse('invalid-path','the workspace root cannot be used here');
  const dir=posix.dirname(path)==='.'?'':posix.dirname(path);
  let parentReal;
  try {parentReal=realpathSync(join(rootReal,dir));} catch(error) {throw failed(error,'cannot reach the directory');}
  if(!inside(parentReal)) refuse('outside-workspace','the directory resolves outside the workspace');
  const name=posix.basename(path);
  return {path,dir,name,parentReal,target:join(parentReal,name)};
}
/** An existing directory row (the root included), resolved inside the root. */
function directory(relative) {
  const path=normal(relative);
  let real;
  try {real=realpathSync(join(rootReal,path));} catch(error) {throw failed(error,'cannot reach the directory');}
  if(!inside(real)) refuse('outside-workspace','the directory resolves outside the workspace');
  if(!statSync(real).isDirectory()) refuse('not-a-directory','that is not a directory');
  return {path,real};
}
function newName(name) {
  if(typeof name!=='string' || !/^[^/\0\n\r]{1,200}$/.test(name) || name==='.' || name==='..') refuse('invalid-name','the name is not usable');
  return name;
}
/** An existing file, resolved (links followed) and required to lie inside the root. */
function file(relative) {
  const found=entry(relative);
  let real;
  try {real=realpathSync(found.target);} catch(error) {throw failed(error,'cannot reach the file');}
  if(!inside(real)) refuse('outside-workspace','the file resolves outside the workspace');
  return {...found,real,info:statSync(real)};
}
const joined=(dir,name)=>dir===''?name:`${dir}/${name}`;
const MAX_VERSION_HASH_BYTES=16n*1024n*1024n;
function versionOf(path,knownBytes) {
  const st=statSync(path,{bigint:true});
  const base=`${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`;
  if(!st.isFile() || st.size>MAX_VERSION_HASH_BYTES) return base;
  if(Buffer.isBuffer(knownBytes)) {
    return `${base}:${createHash('sha256').update(knownBytes).digest('hex').slice(0,16)}`;
  }
  let fd;
  try {
    fd=openSync(path,constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const fst=fstatSync(fd,{bigint:true});
    if(!fst.isFile() || fst.size>MAX_VERSION_HASH_BYTES) return base;
    const h=createHash('sha256');
    const buf=Buffer.alloc(65536);
    let pos=0;
    while(true) {
      const n=readSync(fd,buf,0,buf.length,pos);
      if(n<=0) break;
      h.update(buf.subarray(0,n));
      pos+=n;
    }
    return `${base}:${h.digest('hex').slice(0,16)}`;
  } catch(err) { void err; return base; }
  finally { if(fd!==undefined) try { closeSync(fd); } catch(err) { void err; } }
}

const envMs=(name,fallback)=>{const n=Number(process.env[name]);return Number.isFinite(n) && n>0?n:fallback;};
const LOCK_WAIT_MS=envMs('AGENT_STUDIO_FSOPS_LOCK_WAIT_MS',45000),CORRUPT_GRACE_MS=envMs('AGENT_STUDIO_FSOPS_CORRUPT_GRACE_MS',5000);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const targetLockKey=realTarget=>{const s=statSync(dirname(realTarget),{bigint:true});return createHash('sha256').update(`${s.dev}:${s.ino}:${basename(realTarget)}`).digest('hex');};

function processStartInfo(pid) {
  if(process.platform!=='linux') return null;
  try {
    const text=readFileSync(`/proc/${pid}/stat`,'utf8'),end=text.lastIndexOf(')');
    if(end<0) return null;
    const fields=text.slice(end+2).split(' ');
    return {state:fields[0] ?? '',startTime:fields[19] ?? null};
  } catch(err) {return err?.code==='ENOENT'?{missing:true}:null;}
}
function isHolderDead(meta) {
  if(!meta || typeof meta!=='object' || !Number.isInteger(meta.pid) || meta.pid<=0) return false;
  try {process.kill(meta.pid,0);} catch(err) {return err?.code==='ESRCH';}
  const info=processStartInfo(meta.pid);
  if(!info) return false;
  if(info.missing) {try {process.kill(meta.pid,0);return false;} catch(err) {return err?.code==='ESRCH';}}
  if(info.state==='Z' || info.state==='X') return true;
  return typeof meta.startTime==='string' && meta.startTime!=='' && Boolean(info.startTime) && info.startTime!==meta.startTime;
}
function readLockFile(lockPath) {
  let fd;
  try {
    fd=openSync(lockPath,constants.O_RDONLY|(constants.O_NOFOLLOW ?? 0));
    const st=fstatSync(fd,{bigint:true}),buf=Buffer.alloc(512),n=readSync(fd,buf,0,buf.length,0),mtimeMs=Number(st.mtimeNs/1000000n);
    try {
      const meta=JSON.parse(buf.subarray(0,n).toString('utf8'));
      if(meta && typeof meta==='object' && typeof meta.token==='string' && /^[0-9a-f]{16,64}$/.test(meta.token) && Number.isInteger(meta.pid) && meta.pid>0) return {ino:st.ino,mtimeMs,meta,corrupt:false};
    } catch(err) {void err;}
    return {ino:st.ino,mtimeMs,meta:null,corrupt:true};
  } catch(err) {void err;return null;}
  finally {if(fd!==undefined) {try {closeSync(fd);} catch(err) {void err;}}}
}
function writeAllSync(fd,data) {
  const buf=Buffer.isBuffer(data)?data:Buffer.from(String(data),'utf8');
  for(let off=0;off<buf.length;) {const n=writeSync(fd,buf,off,buf.length-off);if(n<=0) refuse('fs-error','short write to file');off+=n;}
}
function createClaimFile(dir,prefix) {
  const token=randomBytes(16).toString('hex'),start=processStartInfo(process.pid),claimPath=join(dir,`${prefix}.claim-${token}`);
  const payload=JSON.stringify({token,pid:process.pid,startTime:start && !start.missing?start.startTime:null})+'\n';
  let fd;
  try {
    fd=openSync(claimPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);
    writeAllSync(fd,payload);
    const ino=fstatSync(fd,{bigint:true}).ino;
    closeSync(fd);fd=undefined;
    return {claimPath,token,ino};
  } catch(error) {
    if(fd!==undefined) {try {closeSync(fd);} catch(err) {void err;}}
    try {unlinkSync(claimPath);} catch(err) {void err;}
    throw error;
  }
}
function unlinkIfSameIno(path,expectedIno,expectedToken) {
  const cur=readLockFile(path);
  if(!cur || cur.ino!==expectedIno || (expectedToken!==undefined && cur.meta?.token!==expectedToken)) return false;
  try {unlinkSync(path);return true;} catch(err) {void err;return false;}
}
const isReclaimable=obs=>Boolean(obs && (obs.corrupt?(Date.now()-obs.mtimeMs)>=CORRUPT_GRACE_MS:isHolderDead(obs.meta)));
function tryReclaimLock(lockPath,obs,depth=0) {
  if(!isReclaimable(obs) || depth>2) return false;
  const guardPath=`${lockPath}.r-${obs.corrupt?`c-${obs.ino.toString(16)}`:obs.meta.token}`;
  let claim,guardOwned=false;
  try {claim=createClaimFile(dirname(lockPath),`.as-r${depth}`);} catch(err) {void err;return false;}
  try {
    try {linkSync(claim.claimPath,guardPath);guardOwned=true;}
    catch(err) {
      if(err?.code==='EEXIST') {const g=readLockFile(guardPath);if(isReclaimable(g)) tryReclaimLock(guardPath,g,depth+1);}
      return false;
    }
    const cur=readLockFile(lockPath);
    if(!cur || cur.ino!==obs.ino || (obs.corrupt?!cur.corrupt:cur.meta?.token!==obs.meta.token) || !isReclaimable(cur)) return false;
    try {unlinkSync(lockPath);return true;} catch(err) {void err;return false;}
  } finally {
    try {unlinkSync(claim.claimPath);} catch(err) {void err;}
    if(guardOwned) unlinkIfSameIno(guardPath,claim.ino,claim.token);
  }
}
async function withFileLock(realTarget,key,deadline,work) {
  const dir=dirname(realTarget),lockPath=join(dir,`.as-lock-${key.slice(0,24)}.lock`);
  let claim,acquired=false;
  try {claim=createClaimFile(dir,`.as-lock-${key.slice(0,12)}`);} catch(error) {throw failed(error,'cannot lock the file');}
  try {
    while(!acquired) {
      try {linkSync(claim.claimPath,lockPath);acquired=true;}
      catch(error) {
        if(error?.code!=='EEXIST') throw failed(error,'cannot lock the file');
        const obs=readLockFile(lockPath);
        if(obs && tryReclaimLock(lockPath,obs,0)) continue;
        if(Date.now()>=deadline) refuse('fs-conflict','timed out waiting for concurrent write lock');
        await sleep(5+Math.floor(Math.random()*5));
      }
    }
  } finally {try {unlinkSync(claim.claimPath);} catch(err) {void err;}}
  try {return work();} finally {unlinkIfSameIno(lockPath,claim.ino,claim.token);}
}
function tryListenUds(sockName) {
  return new Promise((resolve,reject)=>{
    const server=createServer(),onError=err=>{server.removeListener('listening',onListening);reject(err);};
    const onListening=()=>{server.removeListener('error',onError);server.on('error',err=>{void err;});resolve(server);};
    server.once('error',onError);server.once('listening',onListening);server.listen(sockName);
  });
}
async function withUdsLock(key,deadline,work) {
  const sockName=`\0agent-studio-fsops-lock:${key}`;
  let server;
  while(!server) {
    try {server=await tryListenUds(sockName);}
    catch(error) {
      if(error?.code==='EADDRINUSE') {
        if(Date.now()>=deadline) refuse('fs-conflict','timed out waiting for concurrent write lock');
        await sleep(5+Math.floor(Math.random()*5));continue;
      }
      throw failed(error,'cannot lock the file');
    }
  }
  try {return work();}
  finally {await new Promise(resolve=>{try {server.close(()=>resolve());} catch(err) {void err;resolve();}});}
}
async function withTargetLock(realTarget,work) {
  const key=targetLockKey(realTarget),deadline=Date.now()+LOCK_WAIT_MS;
  if(process.platform==='linux') return withUdsLock(key,deadline,work);
  return withFileLock(realTarget,key,deadline,work);
}

function resolveWriteTarget(found) {
  let existing;
  try {existing=lstatSync(found.target);} catch(error) {if(error.code!=='ENOENT') throw failed(error,'cannot inspect the file');}
  let target=found.target,prevStatBig,prevInfo;
  if(existing!==undefined) {
    let real;
    try {real=realpathSync(found.target);} catch(error) {throw failed(error,'cannot reach the file');}
    if(!inside(real)) refuse('outside-workspace','the file resolves outside the workspace');
    prevInfo=statSync(real);
    if(!prevInfo.isFile()) refuse('not-a-file','that is not a regular file');
    prevStatBig=statSync(real,{bigint:true});
    target=real;
  }
  return {existing,target,prevInfo,prevStatBig};
}

function performLockedWrite(found,{existing,target,prevInfo,prevStatBig}) {
  if(spec.expectedVersion!==undefined && spec.expectedVersion!==null && spec.expectedVersion!=='') {
    if(typeof spec.expectedVersion!=='string') refuse('bad-request','expectedVersion must be a string');
    const currentVersion=prevStatBig===undefined?undefined:versionOf(target);
    if(currentVersion===undefined || currentVersion!==spec.expectedVersion) refuse('fs-conflict','the file changed on the host since it was opened');
  }
  if(spec.expectedMtimeMs!==undefined && spec.expectedMtimeMs!==null) {
    // A baseline can only come from reading a file that existed: a missing file means it was removed meanwhile.
    const current=prevInfo===undefined?undefined:prevInfo.mtimeMs;
    if(current===undefined || current!==spec.expectedMtimeMs) refuse('fs-conflict','the file changed on the host since it was opened');
  }
  let text=input.toString('utf8');
  let bom=false;
  if(existing!==undefined) {
    const sample=readBytes(target,0,65536);
    bom=sample.length>=3 && sample[0]===0xEF && sample[1]===0xBB && sample[2]===0xBF;
    const crlf=(sample.toString('latin1').match(/\r\n/g) ?? []).length,lf=(sample.toString('latin1').match(/(?<!\r)\n/g) ?? []).length;
    if(crlf>lf && !text.includes('\r')) text=text.replace(/\n/g,'\r\n');
  }
  const bytes=Buffer.concat([bom?Buffer.from([0xEF,0xBB,0xBF]):Buffer.alloc(0),Buffer.from(text,'utf8')]);
  const directoryReal=dirname(target);
  if(existing===undefined) {
    let curDir,liveParent;
    try {curDir=realpathSync(directoryReal);liveParent=realpathSync(join(rootReal,found.dir));} catch(error) {throw failed(error,'cannot reach the directory');}
    if(curDir!==found.parentReal || liveParent!==found.parentReal || !inside(curDir)) refuse('outside-workspace','the parent directory changed before writing');
  } else if(!inside(realpathSync(directoryReal))) refuse('outside-workspace','the file directory resolves outside the workspace');
  const temporary=join(directoryReal,`.${found.name.slice(0,100)}.${randomBytes(6).toString('hex')}.write`);
  let fd;
  try {
    fd=openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o666);
    writeAllSync(fd,bytes);
    if(prevInfo!==undefined) fchmodSync(fd,prevInfo.mode & 0o7777);
    fsyncSync(fd);closeSync(fd);fd=undefined;
    renameSync(temporary,target);
  } catch(error) {
    if(fd!==undefined) {try {closeSync(fd);} catch(err) {void err;}}
    try {unlinkSync(temporary);} catch(err) {void err;}
    throw failed(error,'cannot write the file');
  }
  let nextBig=statSync(target,{bigint:true});
  if(prevStatBig!==undefined && nextBig.mtimeNs<=prevStatBig.mtimeNs) {
    const bumpedMs=Number(prevStatBig.mtimeNs/1000000n)+1;
    try {utimesSync(target,new Date(bumpedMs),new Date(bumpedMs));nextBig=statSync(target,{bigint:true});} catch(err) {void err;}
  }
  return {mtimeMs:statSync(target).mtimeMs,version:versionOf(target,bytes),size:bytes.length};
}

function readBytes(real,offset,length) {
  const fd=openSync(real,constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if(!fstatSync(fd).isFile()) refuse('not-a-file','that is not a regular file');
    const buffer=Buffer.alloc(length);
    let total=0;
    while(total<length) {const count=readSync(fd,buffer,total,length-total,offset+total);if(count<=0) break;total+=count;}
    return buffer.subarray(0,total);
  } finally {closeSync(fd);}
}
const utf8=bytes=>{try {return new TextDecoder('utf-8',{fatal:true,ignoreBOM:false}).decode(bytes);} catch {return undefined;}};
function overlongLine(text,probe,limit) {
  const end=Math.min(text.length,probe);
  for(let start=0;start<end;) {
    const nl=text.indexOf('\n',start),stop=nl===-1 || nl>end?end:nl;
    if(stop-start>=limit) return true;
    if(nl===-1 || nl>=end) return false;
    start=nl+1;
  }
  return false;
}

const OPERATIONS={
  /** One file for the editor: its text, or why it is not text, or why it is too big to edit. */
  read() {
    const found=file(spec.path);
    if(found.info.isDirectory()) refuse('fs-directory',`"${spec.path}" is a directory`);
    if(!found.info.isFile()) refuse('not-a-file','that is not a regular file');
    const {size,mtimeMs}=found.info,version=versionOf(found.real),head=bytes=>bytes.subarray(0,spec.head).toString('base64');
    if(size>spec.maxEditable) return {kind:'too-large',size,mtimeMs,version,head:head(readBytes(found.real,0,spec.head)),reason:'size'};
    const bytes=readBytes(found.real,0,size);
    if(bytes.subarray(0,8000).includes(0)) return {kind:'binary',size,mtimeMs,version,head:head(bytes)};
    let text=utf8(bytes);
    if(text===undefined) return {kind:'binary',size,mtimeMs,version,head:head(bytes)};
    if(text.charCodeAt(0)===0xFEFF) text=text.slice(1);
    if(overlongLine(text,spec.lineProbe,spec.maxLine)) return {kind:'too-large',size,mtimeMs,version,head:head(bytes),reason:'line'};
    return {kind:'text',content:text,size,mtimeMs,version};
  },
  /** A byte window of a large text file, ending at a line break where there is one. */
  readPage() {
    const found=file(spec.path);
    if(found.info.isDirectory()) refuse('fs-directory',`"${spec.path}" is a directory`);
    if(!found.info.isFile()) refuse('not-a-file','that is not a regular file');
    const {size,mtimeMs}=found.info,offset=Math.max(0,Math.floor(Number(spec.offset) || 0));
    if(offset>=size) return {kind:'text',text:'',offset,nextOffset:size,eof:true,size,mtimeMs,encoding:'utf8'};
    let window=readBytes(found.real,offset,Math.min(spec.pageBytes,size-offset)),next=offset+window.length;
    if(next<size) {
      const last=window.lastIndexOf(0x0A);
      if(last>=0) {window=window.subarray(0,last+1);next=offset+last+1;}
      else {
        let end=window.length;
        while(end>0 && (window[end-1] & 0xC0)===0x80) end--;
        if(end>0 && window[end-1]>=0xC0) end--;
        if(end>0) {window=window.subarray(0,end);next=offset+end;}
      }
    }
    return {kind:'text',text:new TextDecoder('utf-8').decode(window),offset,nextOffset:next,eof:next>=size,size,mtimeMs,encoding:'utf8'};
  },
  stat() {
    const found=file(spec.path);
    return {isFile:found.info.isFile(),isDirectory:found.info.isDirectory(),size:found.info.size,mtimeMs:found.info.mtimeMs,version:versionOf(found.real)};
  },
  realpath() {
    const path=normal(spec.path);
    if(path==='') return {path:''};
    let real;
    try {real=realpathSync(join(rootReal,path));} catch(error) {
      if(error?.code!=='ENOENT') throw failed(error,'cannot resolve the path');
      for(let d=posix.dirname(path);d && d!=='.';d=posix.dirname(d)) try {if(!inside(realpathSync(join(rootReal,d)))) refuse('outside-workspace','the path resolves outside the workspace');break;} catch(e) {if(e instanceof Refusal) throw e;if(e?.code!=='ENOENT') break;}
      return {path};
    }
    if(!inside(real)) refuse('outside-workspace','the path resolves outside the workspace');
    const rel=posix.relative(rootReal.split(sep).join('/'),real.split(sep).join('/'));
    return {path:rel==='.'?'':rel};
  },
  rename() {
    const found=entry(spec.path),name=newName(spec.name),destination=join(found.parentReal,name);
    try {lstatSync(found.target);} catch(error) {throw failed(error,'cannot find the entry');}
    try {lstatSync(destination);refuse('fs-conflict',`"${name}" already exists`);} catch(error) {if(error instanceof Refusal) throw error;if(error.code!=='ENOENT') throw failed(error,'cannot inspect the destination');}
    try {renameSync(found.target,destination);} catch(error) {throw failed(error,'cannot rename');}
    return {path:joined(found.dir,name)};
  },
  mkdir() {
    const parent=directory(spec.path),name=newName(spec.name);
    try {mkdirSync(join(parent.real,name),{mode:0o777});} catch(error) {throw failed(error,'cannot create the folder');}
    return {path:joined(parent.path,name)};
  },
  createFile() {
    const parent=directory(spec.path),name=newName(spec.name);
    try {closeSync(openSync(join(parent.real,name),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o666));} catch(error) {throw failed(error,'cannot create the file');}
    return {path:joined(parent.path,name)};
  },
  remove() {
    const found=entry(spec.path);
    let info;
    try {info=lstatSync(found.target);} catch(error) {throw failed(error,'cannot find the entry');}
    try {if(info.isDirectory()) rmSync(found.target,{recursive:true,force:false}); else unlinkSync(found.target);} catch(error) {throw failed(error,'cannot remove');}
    return {path:found.path};
  },

  /** Replace a file with the document on stdin (see the header), or create it. */
  async write() {
    const found=entry(spec.path);
    for(let attempt=0;attempt<3;attempt++) {
      const initial=resolveWriteTarget(found);
      const outcome=await withTargetLock(initial.target,()=>{
        const current=resolveWriteTarget(found);
        if(current.target!==initial.target) return {retry:true};
        return {retry:false,value:performLockedWrite(found,current)};
      });
      if(!outcome.retry) return outcome.value;
    }
    refuse('fs-conflict','the target path changed while waiting to write');
  },

  /** Names (or, for a query with a slash, paths) containing the query, walking the workspace within a budget. */
  search() {
    const query=String(spec.query ?? '').toLowerCase();
    if(query==='' || query.length>500) refuse('bad-request','the query is empty or too long');
    const names=(spec.exclude?.names ?? []).map(source=>new RegExp(source)),paths=(spec.exclude?.paths ?? []).map(source=>new RegExp(source));
    const byPath=query.includes('/'),matches=[],dirs=[];
    let visited=0,truncated=false,incomplete=false,skippedDirs=0;
    const queue=[''];
    walk: while(queue.length>0) {
      const dir=queue.shift();
      let entries;
      try {entries=readdirSync(join(rootReal,dir),{withFileTypes:true});} catch(error) {
        if(dir==='') throw failed(error,'cannot list the workspace root');
        incomplete=true;skippedDirs++;continue;
      }
      for(const item of entries) {
        if(++visited>spec.maxVisited) {truncated=true;break walk;}
        const relative=joined(dir,item.name);
        if(names.some(regex=>regex.test(item.name)) || paths.some(regex=>regex.test(relative))) continue;
        if((byPath?relative:item.name).toLowerCase().includes(query)) {
          matches.push(relative);
          if(item.isDirectory()) dirs.push(relative);
          if(matches.length>=spec.maxMatches) {truncated=true;break walk;}
        }
        if(item.isDirectory()) queue.push(relative);
      }
    }
    return {matches,dirs,truncated,...(incomplete?{incomplete:true,skippedDirs}:{})};
  },
};

const chunks=[];
let input=Buffer.alloc(0);
async function main() {
  if(spec===null || typeof spec!=='object' || typeof spec.root!=='string' || typeof spec.op!=='string' || !Object.hasOwn(OPERATIONS,spec.op)) return finish({ok:false,code:'bad-request',message:'malformed file operation'},1);
  try {rootReal=realpathSync(spec.root);} catch(error) {return finish({ok:false,code:'not-found',message:`the workspace directory is not there (${error.code})`},1);}
  if(spec.op==='write') {
    let size=0;
    for await (const chunk of process.stdin) {
      size+=chunk.length;
      if(size>spec.maxBytes) return finish({ok:false,code:'too-large',message:`larger than the ${spec.maxBytes} byte limit`},1);
      chunks.push(chunk);
    }
    input=Buffer.concat(chunks);
  }
  try {finish({ok:true,value:await OPERATIONS[spec.op]()});}
  catch(error) {
    const refusal=error instanceof Refusal?error:failed(error,'the operation failed');
    finish({ok:false,code:refusal.code,message:refusal.message},1);
  }
}
main();
