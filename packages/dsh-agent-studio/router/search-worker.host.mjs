// Resident search worker: the half of the program that runs ON the host.
//
// One of these lives per open environment. It exists for one reason: the
// official subprocess-ssh gives every process its own forwarded streams and TLS
// handshake (about six round trips), which is most of what a file search costs
// on a distant host. Here a search is one request frame over a connection that
// is already open, and its output streams back over the same connection.
//
// What it will run: ripgrep, and nothing else. A request names an argv; argv[0]
// must be `rg` or an absolute path ending in `/rg`, and the options that make rg
// execute another program are refused. Arguments are an array handed straight to
// the OS, never a shell line. The worker is reachable only through the SSH
// helper's own process spawn, so it never has more authority than the session
// that started it.
//
// Wire format, both directions: [type u8][id u32 BE][length u32 BE][payload].
// This file is also sent as the program text of `node --input-type=module -e`,
// so it must use only node: built-ins and print nothing but frames on stdout.
import {spawn} from 'node:child_process';
import {basename,isAbsolute} from 'node:path';

const FRAME={STDOUT:1,STDERR:2,EXIT:3,ERROR:4,READY:5,SPAWN:10,CANCEL:11,PAUSE:12,RESUME:13};
const HEADER=9;
const MAX_REQUEST_BYTES=1<<20;
const MAX_CHILDREN=16;
const FORBIDDEN=/^--(?:pre|pre-glob|hostname-bin)(?:=|$)/;

const frame=(type,id,payload=Buffer.alloc(0))=>{
  const header=Buffer.alloc(HEADER);
  header[0]=type;header.writeUInt32BE(id,1);header.writeUInt32BE(payload.length,5);
  return Buffer.concat([header,payload]);
};
const json=value=>Buffer.from(JSON.stringify(value));

/** Why a request must be refused, or undefined when it may run. */
function refusal(request) {
  if(request===null || typeof request!=='object') return 'request must be an object';
  const {argv,cwd,graceMs,env}=request;
  if(!Array.isArray(argv) || argv.length===0 || argv.length>4096 || !argv.every(item=>typeof item==='string' && !item.includes('\0'))) return 'argv must be a non-empty array of strings';
  const [program,...args]=argv;
  if(program!=='rg' && !(isAbsolute(program) && basename(program)==='rg')) return 'only rg may run here';
  if(args.some(item=>FORBIDDEN.test(item))) return 'options that run another program are not allowed';
  if(typeof cwd!=='string' || !isAbsolute(cwd)) return 'cwd must be an absolute path';
  if(graceMs!==undefined && !(Number.isFinite(graceMs) && graceMs>=0 && graceMs<=60000)) return 'graceMs must be between 0 and 60000';
  if(env!==undefined) {
    const entries=env!==null && typeof env==='object' && !Array.isArray(env)?Object.entries(env):undefined;
    if(!entries || entries.length>64 || !entries.every(([key,value])=>/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value==='string' && value.length<=8192 && !value.includes('\0'))) return 'env must be at most 64 string variables';
  }
  return undefined;
}

const children=new Map();
let outputBlocked=false,shuttingDown=false;

function send(type,id,payload) {
  if(shuttingDown) return;
  if(!process.stdout.write(frame(type,id,payload)) && !outputBlocked) {
    // The connection is the bottleneck: stop reading from every child until it drains.
    outputBlocked=true;
    for(const entry of children.values()) entry.child.stdout?.pause();
    process.stdout.once('drain',()=>{
      outputBlocked=false;
      for(const entry of children.values()) if(!entry.paused) entry.child.stdout?.resume();
    });
  }
}

function finish(id,payload) {
  const entry=children.get(id);
  if(!entry) return;
  clearTimeout(entry.killTimer);
  children.delete(id);
  send(FRAME.EXIT,id,json(payload));
}

function start(id,request) {
  const problem=refusal(request);
  if(problem) {send(FRAME.ERROR,id,json({code:'refused',message:problem}));return;}
  if(children.has(id)) {send(FRAME.ERROR,id,json({code:'refused',message:'duplicate request id'}));return;}
  if(children.size>=MAX_CHILDREN) {send(FRAME.ERROR,id,json({code:'busy',message:`more than ${MAX_CHILDREN} searches at once`}));return;}
  const [program,...args]=request.argv;
  let child;
  try {child=spawn(program,args,{cwd:request.cwd,stdio:['ignore','pipe','pipe'],env:request.env?{...process.env,...request.env}:process.env});}
  catch(error) {send(FRAME.ERROR,id,json({code:error.code ?? 'spawn-failed',message:String(error.message)}));return;}
  const entry={child,paused:false,killTimer:undefined,graceMs:request.graceMs ?? 3000,spawnFailed:false};
  children.set(id,entry);
  // A missing or unrunnable rg is a provider failure, not an exit code.
  child.on('error',error=>{
    entry.spawnFailed=true;
    if(children.delete(id)) {clearTimeout(entry.killTimer);send(FRAME.ERROR,id,json({code:error.code ?? 'spawn-failed',message:String(error.message)}));}
  });
  child.stdout.on('data',chunk=>send(FRAME.STDOUT,id,chunk));
  child.stderr.on('data',chunk=>send(FRAME.STDERR,id,chunk));
  // `close` fires after both streams ended, so no output frame can follow the exit frame.
  child.on('close',(code,signal)=>{if(!entry.spawnFailed) finish(id,{code,signal});});
  if(outputBlocked) child.stdout.pause();
}

function cancel(id) {
  const entry=children.get(id);
  if(!entry || entry.killTimer!==undefined) return;
  entry.child.kill('SIGTERM');
  entry.killTimer=setTimeout(()=>entry.child.kill('SIGKILL'),entry.graceMs);
  entry.killTimer.unref();
}

function control(type,id,payload) {
  switch(type) {
    case FRAME.SPAWN: {
      let request;
      try {request=JSON.parse(payload.toString('utf8'));} catch {send(FRAME.ERROR,id,json({code:'refused',message:'malformed request'}));return;}
      start(id,request);return;
    }
    case FRAME.CANCEL: cancel(id);return;
    case FRAME.PAUSE: {const entry=children.get(id);if(entry) {entry.paused=true;entry.child.stdout.pause();}return;}
    case FRAME.RESUME: {const entry=children.get(id);if(entry) {entry.paused=false;if(!outputBlocked) entry.child.stdout.resume();}return;}
    default: // Unknown frames from a newer client are ignored rather than fatal.
  }
}

function shutdown() {
  if(shuttingDown) return;
  shuttingDown=true;
  for(const entry of children.values()) {clearTimeout(entry.killTimer);entry.child.kill('SIGKILL');}
  children.clear();
  process.exit(0);
}

let buffer=Buffer.alloc(0);
process.stdin.on('data',chunk=>{
  buffer=Buffer.concat([buffer,chunk]);
  while(buffer.length>=HEADER) {
    const length=buffer.readUInt32BE(5);
    if(length>MAX_REQUEST_BYTES) {shutdown();return;}
    if(buffer.length<HEADER+length) break;
    control(buffer[0],buffer.readUInt32BE(1),buffer.subarray(HEADER,HEADER+length));
    buffer=buffer.subarray(HEADER+length);
  }
});
// The client going away (connection closed, environment disposed) ends the worker and everything it started.
process.stdin.on('end',shutdown);
process.stdin.on('error',shutdown);
process.stdout.on('error',shutdown);
process.on('SIGTERM',shutdown);
process.on('SIGHUP',shutdown);

send(FRAME.READY,0,json({version:1,pid:process.pid}));
