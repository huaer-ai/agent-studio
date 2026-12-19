// Moving files between the browser and a workspace on a host (V-104).
//
//  - listing and downloading go through the environment's own file system, one
//    bounded window at a time (`readByteRange`), so nothing is ever buffered whole
//    on either side and a download can be cancelled by simply stopping;
//  - uploading cannot: the official SSH file system writes text, not bytes. An
//    upload therefore starts one short-lived program on the host
//    (./upload.host.mjs) and streams the chunks into its stdin; the program
//    publishes the file only once every byte has arrived and the size matches.
//
// Every path is relative to the workspace root and confined there: reads by
// resolving symbolic links and refusing anything that resolves outside the root,
// uploads by the same check made on the host itself.
import {readFileSync} from 'node:fs';
import {posix} from 'node:path';
import {randomUUID} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';
import {StudioError,requireThat} from '../store.mjs';
import {DaemonUpload,operateViaDaemon,tryDaemonWorkspaceList} from './daemon-fsops.mjs';

export const UPLOAD_SOURCE=readFileSync(new URL('./upload.host.mjs',import.meta.url),'utf8');
export const OPERATIONS_SOURCE=readFileSync(new URL('./fsops.host.mjs',import.meta.url),'utf8');
export const LIMITS=Object.freeze({file:100*1024*1024,chunk:512*1024,entries:2000,uploads:8,idleMs:60000,finishMs:60000,path:4096,name:200});
const BASE64=/^[A-Za-z0-9+/]*={0,2}$/;
const MUTATE_OPS=new Set(['write','rename','mkdir','createFile','remove']);

/** A path inside the workspace, relative to its root: '' for the root itself. */
export function relativePath(input,{allowRoot=true}={}) {
  requireThat(typeof input==='string' && input.length<=LIMITS.path && !input.includes('\0') && !/[\n\r]/.test(input),'invalid-path');
  const trimmed=input.replace(/\/+$/,'');
  requireThat(!trimmed.startsWith('/'),'invalid-path','the path must be relative to the workspace');
  const normal=posix.normalize(trimmed===''?'.':trimmed);
  requireThat(normal!=='..' && !normal.startsWith('../'),'invalid-path','the path leaves the workspace');
  const result=normal==='.'?'':normal;
  requireThat(allowRoot || result!=='','invalid-path','a file path is required');
  return result;
}
export function fileName(input) {
  requireThat(typeof input==='string' && input.length>=1 && input.length<=LIMITS.name && !/[/\0\n\r]/.test(input) && input!=='.' && input!=='..','invalid-name');
  return input;
}

/** The part of the environment this needs: file system, subprocess, root, optional Go Host Daemon, and optional host node. */
export class FileTransfer {
  constructor({fs,subprocess,root,hostRoot,node,daemon,limits=LIMITS,onMutate}) {this.fs=fs;this.subprocess=subprocess;this.root=root;this.hostRoot=hostRoot ?? root;this.node=node;this.daemon=daemon;this.limits=limits;this.onMutate=onMutate;}

  /**
   * One file operation on the host: uses zero-Node Go Host Daemon when connected without Node (or daemon transport),
   * otherwise runs ./fsops.host.mjs over the environment subprocess.
   */
  async operate(operation,{input,signal,timeoutMs=60000}={}) {
    if(this.daemon && !(typeof this.node==='string' && this.node.startsWith('/'))) {
      requireThat(!this.daemon.closed,'daemon-disconnected','host daemon disconnected; reconnect the workspace before accessing files');
      const res=await operateViaDaemon(this.daemon,this.hostRoot,operation,{input,signal,strictRoot:this.fs?.sandboxMode==='workspace-write'});
      if(MUTATE_OPS.has(operation?.op)) this.onMutate?.();
      return res;
    }
    requireThat(typeof this.node==='string' && this.node.startsWith('/'),'fs-unavailable','this host has no registered node');
    signal?.throwIfAborted();
    const handle=this.subprocess.spawn({argv:[this.node,'--input-type=module','-e',OPERATIONS_SOURCE,JSON.stringify({...operation,root:this.root})],cwd:this.root,
      stdio:{stdin:'pipe',stdout:'pipe',stderr:{maxBytes:4096}},graceMs:2000,env:{}});
    const answer=Promise.withResolvers();
    const decoder=new StringDecoder('utf8');
    let buffer='',settled=false;
    const resolveAnswer=value=>{if(!settled){settled=true;answer.resolve(value);}};
    const rejectAnswer=error=>{if(!settled){settled=true;answer.reject(error);}};
    const tryParseLine=()=>{
      const newline=buffer.indexOf('\n');
      if(newline<0) return false;
      try {resolveAnswer(JSON.parse(buffer.slice(0,newline)));}
      catch {rejectAnswer(new StudioError('fs-failed','the host program answered something unreadable'));}
      return true;
    };
    const stdoutEnded=(handle.stdout.readableEnded || handle.stdout.destroyed)?Promise.resolve():new Promise(resolve=>{
      let closed=false;
      const done=()=>{
        if(closed) return;
        closed=true;
        buffer+=decoder.end();
        if(!settled && !tryParseLine() && buffer.trim().length>0) {
          try {resolveAnswer(JSON.parse(buffer.trim()));}
          catch {rejectAnswer(new StudioError('fs-failed','the host program answered something unreadable'));}
        }
        resolve();
      };
      handle.stdout.once('end',done);
      handle.stdout.once('close',done);
      handle.stdout.on('error',err=>{void err;done();});
    });
    handle.stdout.on('data',chunk=>{
      if(settled) return;
      buffer+=typeof chunk==='string'?chunk:decoder.write(chunk);
      tryParseLine();
    });
    handle.stdin.on('error',err=>{void err;});
    const stderr=()=>handle.collected?.stderr?.readFrom(0).text.trim().slice(0,400) ?? '';
    handle.done.then(
      async()=>{
        await stdoutEnded;
        rejectAnswer(new StudioError('fs-failed',stderr() || 'the host program ended without an answer'));
      },
      error=>rejectAnswer(new StudioError(error?.code ?? 'fs-failed',`the host program could not run: ${error?.message ?? error}`)),
    );
    const timer=setTimeout(()=>{rejectAnswer(new StudioError('fs-timeout','the host did not answer in time'));handle.terminate();},timeoutMs);
    timer.unref?.();
    const cancel=()=>{rejectAnswer(signal.reason ?? new StudioError('cancelled','the request was cancelled'));handle.terminate();};
    signal?.addEventListener('abort',cancel,{once:true});
    try {
      handle.stdin.end(input);
      const reply=await answer.promise;
      if(!reply.ok) throw new StudioError(String(reply.code ?? 'fs-error'),String(reply.message ?? 'the operation failed'));
      if(MUTATE_OPS.has(operation?.op)) this.onMutate?.();
      return reply.value;
    } finally {
      clearTimeout(timer);signal?.removeEventListener('abort',cancel);
      handle.terminate();
    }
  }

  async #target(path,signal) {
    const rootTarget=await this.fs.resolve('.',{cwd:this.root,signal});
    const target=path===''?rootTarget:await this.fs.resolve(path,{cwd:this.root,signal});
    requireThat(this.fs.contains(rootTarget,target),'outside-workspace','the path resolves outside the workspace');
    return {rootTarget,target};
  }

  /** The direct entries of a directory, directories first; anything resolving outside the workspace shows as `other`. */
  async list(path,signal) {
    const where=relativePath(path);
    // Only bypass the generic adapter when this exact connection provides its FS.
    if(this.daemon && !this.daemon.closed && this.fs.daemon===this.daemon) {
      const value=await tryDaemonWorkspaceList(this.daemon,this.hostRoot,where,this.limits.entries,this.fs.sandboxMode==='workspace-write',signal);
      if(value!==undefined) {
        requireThat(Array.isArray(value.entries) && typeof value.truncated==='boolean','fs-error','invalid workspace list result');
        return {path:where,entries:value.entries,truncated:value.truncated};
      }
    }
    const {rootTarget,target}=await this.#target(where,signal);
    const info=await this.fs.stat(target,signal);
    requireThat(info!==undefined,'not-found');
    requireThat(info.type==='directory','not-a-directory');
    const found=await this.fs.listDir(target,signal);
    const entries=found.map(entry=>{
      const type=entry.type==='other' || !this.fs.contains(rootTarget,entry.target)?'other':entry.type;
      return {name:entry.name,type,
        ...(type==='file' && Number.isFinite(entry.size)?{size:entry.size}:{}),
        ...(type==='file' && entry.version!==undefined?{version:entry.version}:{})};
    });
    entries.sort((a,b)=>(a.type==='directory'?0:1)-(b.type==='directory'?0:1) || (a.name<b.name?-1:a.name>b.name?1:0));
    return {path:where,entries:entries.slice(0,this.limits.entries),truncated:entries.length>this.limits.entries};
  }

  /** One window of a file. `version` (from the first window) makes a file that changed meanwhile an error, not a torn download. */
  async download({path,offset=0,length=this.limits.chunk,version},signal) {
    const where=relativePath(path,{allowRoot:false});
    requireThat(Number.isSafeInteger(offset) && offset>=0,'invalid-range');
    requireThat(Number.isSafeInteger(length) && length>=1 && length<=this.limits.chunk,'invalid-range',`between 1 and ${this.limits.chunk} bytes`);
    const {target}=await this.#target(where,signal);
    const info=await this.fs.stat(target,signal);
    requireThat(info!==undefined,'not-found');
    requireThat(info.type==='file','not-a-file');
    requireThat(Number.isSafeInteger(info.size),'size-unknown');
    requireThat(info.size<=this.limits.file,'file-too-large',`larger than the ${this.limits.file} byte limit`);
    requireThat(version===undefined || JSON.stringify(version)===JSON.stringify(info.version),'file-changed','the file changed while it was being downloaded');
    requireThat(offset<=info.size,'invalid-range','the offset is past the end of the file');
    const bytes=offset===info.size?new Uint8Array(0):await this.fs.readByteRange(target,{offset,length:Math.min(length,info.size-offset)},signal);
    return {data:Buffer.from(bytes).toString('base64'),offset,length:bytes.length,size:info.size,version:info.version,eof:offset+bytes.length>=info.size};
  }

  /** Start an upload: uses Go Host Daemon streaming upload when running zero-Node, else upload.host.mjs. */
  async openUpload({path,name,size,overwrite=false},signal) {
    const dir=relativePath(path);
    fileName(name);
    requireThat(Number.isSafeInteger(size) && size>=0,'invalid-size');
    requireThat(size<=this.limits.file,'file-too-large',`larger than the ${this.limits.file} byte limit`);
    if(this.daemon && !(typeof this.node==='string' && this.node.startsWith('/'))) {
      signal?.throwIfAborted();
      requireThat(!this.daemon.closed,'daemon-disconnected','host daemon disconnected; reconnect the workspace before uploading');
      try {
        const strictRoot=this.fs?.sandboxMode==='workspace-write';
        const res=await this.daemon.fsUploadBegin({root:this.hostRoot,dir,name,size,maxBytes:this.limits.file,overwrite:overwrite===true,...(strictRoot?{strictRoot:true}:{})},{signal});
        return new DaemonUpload({daemon:this.daemon,id:res.upload_id,size,limits:this.limits});
      } catch(error) {
        const code=error?.fsCode;
        if(code==='already-exists' || code==='FS_ALREADY_EXISTS') throw new StudioError('file-exists',error.message);
        if(code && !code.startsWith('FS_')) throw new StudioError(code,error.message);
        throw new StudioError('upload-failed',error?.message ?? 'upload could not start');
      }
    }
    requireThat(typeof this.node==='string' && this.node.startsWith('/'),'upload-unavailable','this host has no registered node');
    signal?.throwIfAborted();
    const spec={root:this.root,dir,name,size,max:this.limits.file,overwrite:overwrite===true};
    // The request's own signal only covers waiting for the host's answer: the program outlives this call.
    const upload=new Upload({handle:this.subprocess.spawn({argv:[this.node,'--input-type=module','-e',UPLOAD_SOURCE,JSON.stringify(spec)],cwd:this.root,
      stdio:{stdin:'pipe',stdout:'pipe',stderr:{maxBytes:4096}},graceMs:2000,env:{}}),size,limits:this.limits});
    const cancel=()=>upload.abort();
    signal?.addEventListener('abort',cancel,{once:true});
    try {
      await upload.ready;
      signal?.throwIfAborted();
    }
    catch(error) {upload.abort();throw error;}
    finally {signal?.removeEventListener('abort',cancel);}
    return upload;
  }
}

/** One running host program, written to in order and finished once. */
export class Upload {
  #handle;#written=0;#closed=false;#done=false;#busy=false;#failure;#size;#buffer='';#limits;#failWith;
  constructor({handle,size,limits}) {
    this.#handle=handle;this.#size=size;this.#limits=limits;
    const ready=Promise.withResolvers(),finished=Promise.withResolvers();
    this.ready=ready.promise;this.finished=finished.promise;
    for(const promise of [this.ready,this.finished]) promise.catch(err=>{void err;});
    const failWith=this.#failWith=error=>{
      this.#failure??=error;this.#closed=true;
      ready.reject(this.#failure);finished.reject(this.#failure);
    };
    const decoder=new StringDecoder('utf8');
    const consume=()=>{
      for(let newline=this.#buffer.indexOf('\n');newline>=0;newline=this.#buffer.indexOf('\n')) {
        const line=this.#buffer.slice(0,newline);this.#buffer=this.#buffer.slice(newline+1);
        let event;
        try {event=JSON.parse(line);} catch {continue;}
        if(event.event==='ready') ready.resolve();
        else if(event.event==='done') {if(!this.#closed) this.#done=true;finished.resolve({size:event.size});}
        else if(event.event==='error') failWith(new StudioError(String(event.code ?? 'upload-failed'),String(event.message ?? 'the upload failed')));
      }
    };
    const stdoutEnded=(handle.stdout.readableEnded || handle.stdout.destroyed)?Promise.resolve():new Promise(resolve=>{
      let closed=false;
      const done=()=>{
        if(closed) return;
        closed=true;
        this.#buffer+=decoder.end();
        consume();
        resolve();
      };
      handle.stdout.once('end',done);
      handle.stdout.once('close',done);
      handle.stdout.on('error',err=>{void err;done();});
    });
    handle.stdout.on('data',chunk=>{
      this.#buffer+=typeof chunk==='string'?chunk:decoder.write(chunk);
      consume();
    });
    handle.stdin.on('error',err=>{void err;});
    handle.done.then(
      async()=>{
        await stdoutEnded;
        if(!this.#done) failWith(new StudioError('upload-failed',this.#stderr() || 'the host program ended without finishing the upload'));
      },
      error=>{if(!this.#done) failWith(new StudioError(error?.code ?? 'upload-failed',`the host program could not run: ${error?.message ?? error}`));},
    );
  }
  #stderr() {return this.#handle.collected?.stderr?.readFrom(0).text.trim().slice(0,400) ?? '';}
  get written() {return this.#written;}
  get closed() {return this.#closed;}

  /** The next chunk, which must start where the previous one ended; resolves once the host has taken it. */
  async write(offset,bytes) {
    if(this.#failure) throw this.#failure;
    requireThat(!this.#closed,'upload-closed');
    requireThat(!this.#busy,'upload-busy','another upload operation is already in progress');
    requireThat(offset===this.#written,'upload-out-of-order',`expected offset ${this.#written}`);
    requireThat(bytes.length>=1 && bytes.length<=this.#limits.chunk,'invalid-chunk');
    requireThat(this.#written+bytes.length<=this.#size,'size-mismatch','more data than was announced');
    this.#busy=true;
    try {
      try {
        await new Promise((resolve,reject)=>this.#handle.stdin.write(bytes,error=>error?reject(error):resolve()));
      } catch(error) {
        // The host program ended first and said why; that reason is the useful one.
        await new Promise(resolve=>setTimeout(resolve,20));
        throw this.#failure ?? new StudioError('upload-failed',`the connection to the host failed: ${error?.message ?? error}`);
      }
      if(this.#closed) throw this.#failure ?? new StudioError('upload-closed');
      this.#written+=bytes.length;
    } finally {this.#busy=false;}
  }

  /** All data sent: let the host program publish the file and report. Whatever goes wrong, the program is stopped. */
  async finish() {
    let timer;
    requireThat(!this.#busy,'upload-busy','another upload operation is already in progress');
    this.#busy=true;
    try {
      if(this.#failure) throw this.#failure;
      requireThat(!this.#closed,'upload-closed');
      requireThat(this.#written===this.#size,'size-mismatch',`${this.#written} of ${this.#size} bytes were sent`);
      this.#handle.stdin.end();
      timer=setTimeout(()=>{this.#failWith(new StudioError('upload-timeout','the host did not finish the upload in time'));try {this.#handle.terminate();} catch(err) {void err;}},this.#limits.finishMs);
      timer.unref?.();
      const result=await this.finished;
      if(this.#closed) throw this.#failure ?? new StudioError('upload-closed','upload was aborted while committing');
      this.#closed=true;
      return result;
    } catch(error) {
      this.abort();
      throw error;
    } finally {clearTimeout(timer);this.#busy=false;}
  }

  /** Stop and clean up: the host program removes its temporary file. */
  abort() {
    this.#closed=true;
    try {this.#handle.stdin.end();} catch { /* already gone */ }
    this.#handle.terminate();
  }
}

/** Upload sessions across workspaces: each belongs to one principal and one workspace, and expires when idle. */
export class WorkspaceTransfers {
  #epoch=0;
  constructor(router,{limits=LIMITS,timers={set:setTimeout,clear:clearTimeout}}={}) {
    this.router=router;this.limits=limits;this.timers=timers;this.uploads=new Map();this.pending=new Set();this.transfers=new Map();
  }
  /** The transfer for a workspace anchor; throws (fail closed) while the workspace is not serving. */
  for(anchor) {
    const entry=this.router.serving(anchor);
    const known=this.transfers.get(anchor);
    if(known?.key===entry.key && known.entry===entry) return known.transfer;
    const transfer=new FileTransfer({fs:entry.raw ?? entry.fs,subprocess:entry.subprocess,root:entry.root,hostRoot:entry.hostRoot ?? entry.root,node:entry.node,daemon:entry.daemon,limits:this.limits,onMutate:()=>entry.fs?.invalidate?.()});
    this.transfers.set(anchor,{key:entry.key,entry,transfer});
    return transfer;
  }
  async begin(principal,workspace,anchor,request,signal) {
    requireThat(this.uploads.size+this.pending.size<this.limits.uploads,'too-many-uploads');
    const serving=this.router.serving(anchor);
    const transfer=this.for(anchor);
    const controller=new AbortController();
    const slot={anchor,workspace,epoch:this.#epoch,invalidated:false,controller};
    this.pending.add(slot);
    const combined=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
    let upload;
    try {
      upload=await transfer.openUpload(request,combined);
      if(slot.invalidated || slot.epoch!==this.#epoch) {
        upload.abort();
        throw new StudioError('workspace-unavailable','workspace invalidated while starting upload');
      }
      const current=this.router.serving(anchor);
      if(serving.generation!==undefined && current.generation!==serving.generation) {
        upload.abort();
        throw new StudioError('environment-generation-changed','workspace generation changed during upload');
      }
      const id=randomUUID();
      const entry={principal,workspace,anchor,generation:serving.generation,upload,timer:undefined,busy:false};
      this.uploads.set(id,entry);
      this.#arm(id,entry);
      return {upload_id:id,chunk_bytes:this.limits.chunk};
    } catch(error) {
      if(upload && !upload.closed) upload.abort();
      throw error;
    } finally {this.pending.delete(slot);}
  }
  #assertUploadLive(id,entry) {
    try {
      const current=this.router.serving(entry.anchor);
      if(entry.generation!==undefined && current.generation!==entry.generation) {
        throw new StudioError('environment-generation-changed','workspace generation changed during upload');
      }
    } catch(error) {
      this.#drop(id,true);
      throw error;
    }
  }
  #arm(id,entry) {
    this.timers.clear(entry.timer);
    entry.timer=this.timers.set(()=>this.#drop(id,true),this.limits.idleMs);
    entry.timer.unref?.();
  }
  #drop(id,abort) {
    const entry=this.uploads.get(id);
    if(!entry) return;
    this.timers.clear(entry.timer);
    this.uploads.delete(id);
    if(abort) entry.upload.abort();
  }
  #owned(principal,id) {
    const entry=this.uploads.get(id);
    requireThat(entry!==undefined && entry.principal===principal,'upload-not-found');
    return entry;
  }
  async chunk(principal,id,{offset,data}) {
    const entry=this.#owned(principal,id);
    requireThat(!entry.busy,'upload-busy','another upload operation is already in progress');
    this.#assertUploadLive(id,entry);
    requireThat(typeof data==='string' && data.length<=Math.ceil(this.limits.chunk/3)*4+4 && BASE64.test(data),'invalid-chunk');
    this.#arm(id,entry);
    entry.busy=true;
    try {await entry.upload.write(offset,Buffer.from(data,'base64'));}
    catch(error) {this.#drop(id,true);throw error;}
    finally {entry.busy=false;}
    if(this.uploads.get(id)!==entry) throw new StudioError('upload-closed','upload was aborted during chunk');
    return {written:entry.upload.written};
  }
  async commit(principal,id) {
    const entry=this.#owned(principal,id);
    requireThat(!entry.busy,'upload-busy','another upload operation is already in progress');
    this.#assertUploadLive(id,entry);
    this.timers.clear(entry.timer);
    entry.busy=true;
    try {
      const done=await entry.upload.finish();
      if(this.uploads.get(id)!==entry) throw new StudioError('upload-closed','upload was aborted during commit');
      this.#drop(id,false);
      this.router.workspaces?.get?.(entry.anchor)?.fs?.invalidate?.();
      return done;
    } catch(error) {
      this.#drop(id,true);
      throw error;
    } finally {entry.busy=false;}
  }
  abort(principal,id) {
    const entry=this.uploads.get(id);
    if(entry===undefined) return {aborted:false};
    requireThat(entry.principal===principal,'upload-not-found');
    this.#drop(id,true);
    return {aborted:true};
  }
  /** A workspace went away or was replaced: only its uploads are aborted (#55). */
  forget(anchor,workspace) {
    this.transfers.delete(anchor);
    for(const slot of this.pending) {
      if(slot.anchor===anchor || (workspace!==undefined && slot.workspace===workspace)) {
        slot.invalidated=true;
        slot.controller.abort(new StudioError('workspace-unavailable','workspace invalidated during upload'));
      }
    }
    for(const [id,entry] of [...this.uploads]) {
      if(entry.anchor===anchor || (workspace!==undefined && entry.workspace===workspace)) this.#drop(id,true);
    }
  }
  dispose() {
    this.#epoch++;
    for(const slot of this.pending) {
      slot.invalidated=true;
      slot.controller.abort(new StudioError('workspace-unavailable','transfers disposed'));
    }
    for(const id of [...this.uploads.keys()]) this.#drop(id,true);
    this.transfers.clear();
  }
}
