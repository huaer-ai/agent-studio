// A stand-in for the official SSH subprocess provider in unit tests: real child
// processes started on this machine, with the handle shape the router and the
// workers rely on (pipe or bounded-collect streams, `done`, `terminate`).
// Every spec it was asked to start is kept in `spawned`.
import {spawn} from 'node:child_process';

export function localSubprocess() {
  const spawned=[];
  return {spawned,spawn(spec) {
    spawned.push(spec);
    const child=spawn(spec.argv[0],spec.argv.slice(1),{cwd:spec.cwd,stdio:['pipe','pipe','pipe'],env:{...process.env,...spec.env}});
    const collect=mode=>{
      if(mode==='pipe' || mode==='inherit') return undefined;
      const chunks=[];
      return {chunks,reader:{readFrom(from) {const all=Buffer.concat(chunks).subarray(0,mode.maxBytes);return {text:all.subarray(from).toString('utf8'),nextOffset:all.length,lossy:false};}}};
    };
    const out=collect(spec.stdio.stdout),err=collect(spec.stdio.stderr);
    if(out) child.stdout.on('data',chunk=>out.chunks.push(chunk));
    if(err) child.stderr.on('data',chunk=>err.chunks.push(chunk));
    const done=new Promise((resolve,reject)=>{child.on('close',(exitCode,signal)=>resolve({exitCode,signal}));child.on('error',reject);});
    done.catch(()=>{});
    return {pid:child.pid,stdin:child.stdin,stdout:out?undefined:child.stdout,stderr:err?undefined:child.stderr,control:undefined,
      collected:{stdout:out?.reader,stderr:err?.reader},done,terminate:()=>child.kill('SIGTERM'),waitForExit:()=>done.then(()=>true)};
  }};
}
