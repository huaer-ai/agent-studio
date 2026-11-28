// User-space latency injection for benchmarks: a TCP proxy that delays every
// chunk by a fixed one-way time in each direction, preserving order. Works
// without kernel netem, root or sudo, so CI and sandboxes measure the same way.
import net from 'node:net';

/** Delay each chunk by `delayMs` while keeping arrival order (single timer queue per direction). */
function delayedPipe(source,target,delayMs) {
  const queue=[];let timer;
  const drain=()=>{
    timer=undefined;
    const now=Date.now();
    while(queue.length && queue[0].at<=now) {
      const item=queue.shift();
      if(item.end) {target.end();return;}
      target.write(item.chunk);
    }
    if(queue.length) timer=setTimeout(drain,Math.max(0,queue[0].at-now));
  };
  const push=item=>{queue.push(item);if(timer===undefined) timer=setTimeout(drain,Math.max(0,item.at-Date.now()));};
  source.on('data',chunk=>{
    if(delayMs===0 && !queue.length) target.write(chunk);
    else push({at:Date.now()+delayMs,chunk});
  });
  source.on('end',()=>{if(delayMs===0 && !queue.length) target.end();else push({at:Date.now()+delayMs,end:true});});
  return ()=>clearTimeout(timer);
}

/**
 * @param options.targetPort local port to forward to (e.g. a fixture sshd)
 * @param options.delayMs one-way delay; round-trip time is twice this
 * @returns {{port:number, close():Promise<void>}}
 */
export async function startDelayProxy({targetPort,targetHost='127.0.0.1',delayMs=0}) {
  if(!Number.isInteger(delayMs) || delayMs<0) throw new Error('delayMs must be a non-negative integer');
  const sockets=new Set();
  const server=net.createServer(client=>{
    const upstream=net.connect(targetPort,targetHost);
    sockets.add(client);sockets.add(upstream);
    client.setNoDelay(true);upstream.setNoDelay(true);
    const stops=[delayedPipe(client,upstream,delayMs),delayedPipe(upstream,client,delayMs)];
    const close=()=>{for(const stop of stops) stop();client.destroy();upstream.destroy();sockets.delete(client);sockets.delete(upstream);};
    client.on('error',close);upstream.on('error',close);client.on('close',close);upstream.on('close',close);
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return {port:server.address().port,close:()=>new Promise(resolve=>{for(const socket of sockets) socket.destroy();server.close(()=>resolve());})};
}
