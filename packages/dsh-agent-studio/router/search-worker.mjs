// Resident search worker, central half (V-103).
//
// A file search through the official subprocess-ssh costs about six round trips:
// every process gets its own forwarded streams and TLS handshake. This keeps one
// small program running on each open environment's host (./search-worker.host.mjs)
// and sends each `rg` request over that already-open connection: one round trip
// plus the search itself, with the output streaming back as it is produced.
//
// To everything above it this is still a subprocess provider: `wrap()` returns the
// environment's subprocess with one difference, `spawn` of an eligible ripgrep
// run answers with a SubprocessHandle backed by the worker. Everything else, and
// every case the worker cannot serve (not started yet, died, busy, refused,
// options it does not model), goes to the official spawn unchanged, so the
// worker can only make a search faster, never make one fail that would have worked.
import {readFileSync} from 'node:fs';
import {basename,isAbsolute} from 'node:path';
import {PassThrough} from 'node:stream';

/** The program that runs on the host, sent as the text of `node --input-type=module -e`. */
export const WORKER_SOURCE=readFileSync(new URL('./search-worker.host.mjs',import.meta.url),'utf8');
export const FRAME={STDOUT:1,STDERR:2,EXIT:3,ERROR:4,READY:5,SPAWN:10,CANCEL:11,PAUSE:12,RESUME:13};
const HEADER=9;

export const encodeFrame=(type,id,payload=Buffer.alloc(0))=>{
  const header=Buffer.alloc(HEADER);
  header[0]=type;header.writeUInt32BE(id,1);header.writeUInt32BE(payload.length,5);
  return Buffer.concat([header,payload]);
};

/** Incremental parser for the worker's frames: push chunks, get whole frames. */
export class FrameReader {
  #chunks=[];#length=0;
  #peek(n) {
    if(this.#length<n) return null;
    if(this.#chunks[0].length>=n) return this.#chunks[0].subarray(0,n);
    const flat=Buffer.concat(this.#chunks,this.#length);
    this.#chunks=[flat];
    return flat.subarray(0,n);
  }
  #take(n) {
    if(n===0) return Buffer.alloc(0);
    if(this.#chunks.length===1) {
      const first=this.#chunks[0],out=Buffer.from(first.subarray(0,n));
      this.#chunks=first.length>n?[first.subarray(n)]:[];
      this.#length-=n;
      return out;
    }
    const out=Buffer.allocUnsafe(n);
    let off=0;
    while(off<n) {
      const head=this.#chunks[0],take=Math.min(head.length,n-off);
      head.copy(out,off,0,take);off+=take;
      if(take===head.length) this.#chunks.shift(); else this.#chunks[0]=head.subarray(take);
    }
    this.#length-=n;
    return out;
  }
  push(chunk) {
    if(chunk && chunk.length>0) {this.#chunks.push(chunk);this.#length+=chunk.length;}
    const frames=[];
    while(this.#length>=HEADER) {
      const hdr=this.#peek(HEADER);
      const length=hdr.readUInt32BE(5);
      if(this.#length<HEADER+length) break;
      const frame=this.#take(HEADER+length);
      frames.push({type:frame[0],id:frame.readUInt32BE(1),payload:frame.subarray(HEADER)});
    }
    return frames;
  }
}

/** A collect-mode stream: the first `maxBytes` are kept, readable by offset, lossy once more arrived. */
class CollectedStream {
  #chunks=[];#size=0;#lossy=false;
  constructor(maxBytes) {this.maxBytes=maxBytes;}
  push(chunk) {
    const room=this.maxBytes-this.#size;
    if(room<=0) {this.#lossy=true;return;}
    if(chunk.length>room) {this.#chunks.push(chunk.subarray(0,room));this.#size=this.maxBytes;this.#lossy=true;return;}
    this.#chunks.push(chunk);this.#size+=chunk.length;
  }
  readFrom(fromByte) {
    const all=Buffer.concat(this.#chunks);
    return {text:all.subarray(fromByte).toString('utf8'),nextOffset:all.length,lossy:this.#lossy};
  }
}

// The options with which ripgrep runs another program; the host worker refuses them, so they never reach it.
const RUNS_PROGRAMS=/^--(?:pre|pre-glob|hostname-bin)(?:=|$)/;
export const MAX_CONCURRENT=16;
const isRipgrep=program=>typeof program==='string' && (program==='rg' || (isAbsolute(program) && basename(program)==='rg'));
const modeSupported=mode=>mode==='pipe' || (mode!==null && typeof mode==='object' && Number.isFinite(mode.maxBytes) && mode.spill===undefined);

/** Whether a spawn is a ripgrep run the worker models exactly (stdin closed, piped or bounded outputs, no extra channel). */
export function eligible(spec) {
  const stdio=spec?.stdio;
  return Array.isArray(spec?.argv) && isRipgrep(spec.argv[0]) && !spec.argv.slice(1).some(item=>typeof item!=='string' || item.includes('\0') || RUNS_PROGRAMS.test(item))
    && typeof spec.cwd==='string' && isAbsolute(spec.cwd)
    && stdio?.stdin==='ignore' && modeSupported(stdio.stdout) && modeSupported(stdio.stderr) && stdio.control===undefined;
}

/** One request being served by the worker, shaped as the SubprocessHandle consumers expect. */
class WorkerProcess {
  constructor(client,id,spec) {
    this.client=client;this.id=id;this.exited=false;this.cancelled=false;
    const make=mode=>mode==='pipe'?new PassThrough():undefined;
    this.stdin=undefined;this.control=undefined;
    this.stdout=make(spec.stdio.stdout);this.stderr=make(spec.stdio.stderr);
    this.collected={};
    if(typeof spec.stdio.stdout==='object') this.collected.stdout=new CollectedStream(spec.stdio.stdout.maxBytes);
    if(typeof spec.stdio.stderr==='object') this.collected.stderr=new CollectedStream(spec.stdio.stderr.maxBytes);
    this.done=new Promise((resolve,reject)=>{this.settle={resolve,reject};});
    this.done.catch(()=>{}); // a provider failure is delivered through `done`; an unobserved one must not crash the process
    for(const stream of [this.stdout,this.stderr]) stream?.on('error',()=>{});
    const abort=()=>this.terminate();
    if(spec.signal) {
      if(spec.signal.aborted) queueMicrotask(abort);
      else {
        spec.signal.addEventListener('abort',abort,{once:true});
        this.done.then(()=>spec.signal.removeEventListener('abort',abort),()=>spec.signal.removeEventListener('abort',abort));
      }
    }
  }
  /** Output from the host. A slow consumer pauses just this request's child rather than the whole connection. */
  data(kind,chunk) {
    const collector=this.collected[kind];
    if(collector) {collector.push(chunk);return;}
    const stream=this[kind];
    if(!stream || stream.destroyed) return;
    if(!stream.write(chunk) && kind==='stdout') {
      this.client.control(FRAME.PAUSE,this.id);
      stream.once('drain',()=>this.client.control(FRAME.RESUME,this.id));
    }
  }
  exit({code,signal}) {
    if(this.exited) return;
    this.exited=true;
    this.stdout?.end();this.stderr?.end();
    this.settle.resolve({exitCode:code ?? null,signal:signal ?? null});
  }
  fail(error) {
    if(this.exited) return;
    this.exited=true;
    this.stdout?.destroy(error);this.stderr?.destroy(error);
    this.settle.reject(error);
  }
  terminate() {
    if(this.exited || this.cancelled) return;
    this.cancelled=true;
    this.client.control(FRAME.CANCEL,this.id);
  }
  /** The managed range is empty once the host reported the exit (or the request failed). */
  async waitForExit(signal) {
    if(signal?.aborted) return false;
    const settled=this.done.then(()=>true,()=>true);
    if(!signal) return settled;
    return Promise.race([settled,new Promise(resolve=>signal.addEventListener('abort',()=>resolve(false),{once:true}))]);
  }
}

/**
 * The worker of one environment. `subprocess` is the environment's own (official)
 * provider, used to start the worker and as the fallback; `node` is the host's
 * Node (absolute, verified at registration); `cwd` any directory that exists there.
 */
export class ResidentSearch {
  #handle;#reader=new FrameReader();#requests=new Map();#nextId=1;#starting;
  constructor({subprocess,node,cwd,startTimeoutMs=30000,onEvent=()=>{}}) {
    this.subprocess=subprocess;this.node=node;this.cwd=cwd;this.startTimeoutMs=startTimeoutMs;this.onEvent=onEvent;
    this.state='idle';
  }
  get ready() {return this.state==='ready';}
  /** Process id of the worker when the provider exposes one (diagnostics and tests; the official SSH handle has none). */
  processId() {return this.#handle?.pid;}

  /** Start the worker in the background; never rejects (a worker that cannot start only means the official spawn is used). */
  warm() {
    if(this.state==='closed') return Promise.resolve(false);
    if(this.#starting) return this.#starting;
    this.state='starting';
    this.#starting=this.#start().then(()=>true,error=>{
      this.#reset();
      this.onEvent({type:'unavailable',message:String(error?.message ?? error)});
      return false;
    }).finally(()=>{this.#starting=undefined;});
    return this.#starting;
  }

  async #start() {
    const handle=this.subprocess.spawn({argv:[this.node,'--input-type=module','-e',WORKER_SOURCE],cwd:this.cwd,
      stdio:{stdin:'pipe',stdout:'pipe',stderr:{maxBytes:65536}},graceMs:2000,env:{}});
    this.#handle=handle;this.#reader=new FrameReader();
    const ready=Promise.withResolvers();
    handle.stdout.on('data',chunk=>{
      for(const received of this.#reader.push(chunk)) {
        if(received.type===FRAME.READY) ready.resolve();
        else this.#dispatch(received);
      }
    });
    handle.stdout.on('error',()=>{});handle.stdin.on('error',()=>{});
    handle.done.then(()=>this.#lost(handle,new Error('search worker exited')),error=>this.#lost(handle,error));
    const timer=setTimeout(()=>ready.reject(new Error('search worker did not start in time')),this.startTimeoutMs);
    timer.unref?.();
    try {await ready.promise;} catch(error) {handle.terminate();throw error;} finally {clearTimeout(timer);}
    if(this.state==='closed' || this.#handle!==handle) {handle.terminate();throw new Error('search worker was closed while starting');}
    this.state='ready';
    this.onEvent({type:'ready'});
  }

  #dispatch({type,id,payload}) {
    const request=this.#requests.get(id);
    if(!request) return;
    if(type===FRAME.STDOUT) request.data('stdout',payload);
    else if(type===FRAME.STDERR) request.data('stderr',payload);
    else if(type===FRAME.EXIT) {this.#requests.delete(id);request.exit(JSON.parse(payload.toString('utf8')));}
    else if(type===FRAME.ERROR) {
      this.#requests.delete(id);
      const detail=JSON.parse(payload.toString('utf8'));
      request.fail(Object.assign(new Error(detail.message),{code:detail.code}));
    }
  }

  #reset() {
    this.state=this.state==='closed'?'closed':'idle';
    this.#handle=undefined;
  }

  /** The worker is gone (connection lost, killed, exited): fail what it was serving; the next search starts a new one. */
  #lost(handle,error) {
    if(this.#handle!==handle) return;
    const failure=error instanceof Error?error:new Error(String(error));
    const stranded=[...this.#requests.values()];
    this.#requests.clear();
    this.#reset();
    for(const request of stranded) request.fail(failure);
    this.onEvent({type:'lost',message:failure.message});
  }

  /** Send a control frame for one request; a broken connection fails the worker, which fails its requests. */
  control(type,id,payload) {
    try {this.#handle?.stdin.write(encodeFrame(type,id,payload));}
    catch(error) {this.#lost(this.#handle,error);}
  }

  /** The environment's subprocess, with eligible ripgrep runs served by the worker. */
  wrap(subprocess) {
    const client=this;
    return new Proxy(subprocess,{
      get(target,prop) {
        const value=Reflect.get(target,prop,target);
        if(prop!=='spawn') return typeof value==='function'?value.bind(target):value;
        return spec=>{
          if(!client.ready || !eligible(spec) || client.#requests.size>=MAX_CONCURRENT) {
            // Not served here. A worker that is not running starts now, for the next search.
            if(!client.ready && eligible(spec)) void client.warm();
            return value.call(target,spec);
          }
          spec.signal?.throwIfAborted();
          const id=client.#nextId++;
          if(client.#nextId>0xffffffff) client.#nextId=1;
          const request=new WorkerProcess(client,id,spec);
          client.#requests.set(id,request);
          client.control(FRAME.SPAWN,id,Buffer.from(JSON.stringify({argv:spec.argv,cwd:spec.cwd,graceMs:spec.graceMs,...(spec.env&&Object.keys(spec.env).length>0?{env:spec.env}:{})})));
          return request;
        };
      },
    });
  }

  /** End the worker with its environment. */
  close() {
    if(this.state==='closed') return;
    const handle=this.#handle;
    this.state='closed';
    this.#handle=undefined;
    const stranded=[...this.#requests.values()];
    this.#requests.clear();
    for(const request of stranded) request.fail(new Error('search worker closed'));
    try {handle?.stdin.end();handle?.terminate();} catch { /* already gone */ }
  }
}
