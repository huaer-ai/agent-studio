// A small WebSocket server side, for the one socket the bridge answers itself (the file tree's change feed): the handshake,
// text frames both ways, ping and close. No dependency: the Sidebar's own socket library is its own, not ours to load.
//
// Deliberately narrow, and strict about what it does not do: only text frames of bounded size, no extensions, no
// compression; a frame it cannot make sense of closes the socket with the standard code instead of being guessed at.
import {createHash} from 'node:crypto';

const GUID='258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME=64*1024;
const MAX_PENDING_FRAMES=64;
const MAX_PENDING_BYTES=1024*1024;

/** The Sec-WebSocket-Accept value for a client key. */
export const acceptKey=key=>createHash('sha1').update(`${key}${GUID}`).digest('base64');

/** One server frame (never masked). */
export function frame(opcode,payload=Buffer.alloc(0)) {
  const length=payload.length;
  const header=length<126?Buffer.from([0x80|opcode,length])
    :length<65536?Buffer.from([0x80|opcode,126,length>>8,length&0xFF])
    :Buffer.concat([Buffer.from([0x80|opcode,127]),(()=>{const big=Buffer.alloc(8);big.writeBigUInt64BE(BigInt(length));return big;})()]);
  return Buffer.concat([header,payload]);
}

/**
 * Complete the handshake on an upgraded socket and return the connection, or undefined (the socket is then answered and closed).
 * @returns {send(text), close(code?, reason?), onMessage(fn), onClose(fn), closed}
 */
export function acceptWebSocket(req,socket,head) {
  if(socket.destroyed===true || socket.writable===false) return undefined;
  const destroyQuietly=()=>{try {socket.destroy?.();} catch(err) {void err;}};
  const key=req.headers['sec-websocket-key'];
  if(String(req.headers.upgrade ?? '').toLowerCase()!=='websocket' || typeof key!=='string' || key.length<16 || req.headers['sec-websocket-version']!=='13') {
    if(!socket.destroyed && socket.writable!==false) {
      try {socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');} catch(err) {void err;destroyQuietly();}
    }
    return undefined;
  }
  try {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
  } catch(err) {void err;destroyQuietly();return undefined;}
  const messages=[],closes=[],pending=[];
  let buffer=Buffer.alloc(0),closed=false,fragments,pendingBytes=0;
  const finish=()=>{if(closed) return;closed=true;buffer=Buffer.alloc(0);fragments=undefined;pending.length=0;pendingBytes=0;for(const callback of closes) callback();};
  const safeWrite=data=>{
    if(closed || socket.destroyed===true || socket.writable===false) return;
    try {socket.write(data);} catch(err) {void err;destroyQuietly();finish();}
  };
  const safeEnd=cb=>{
    if(socket.destroyed===true || socket.writable===false) {destroyQuietly();return;}
    try {if(cb) socket.end(cb); else socket.end();} catch(err) {void err;destroyQuietly();}
  };
  const close=(code=1000,reason='')=>{
    if(closed) return;
    closed=true;
    buffer=Buffer.alloc(0);
    fragments=undefined;
    pending.length=0;
    pendingBytes=0;
    const text=Buffer.from(reason).subarray(0,100);
    if(socket.destroyed!==true && socket.writable!==false) {
      try {socket.write(frame(0x8,Buffer.concat([Buffer.from([code>>8,code&0xFF]),text])));} catch(err) {void err;destroyQuietly();}
    }
    safeEnd(code!==1000?destroyQuietly:undefined);
    for(const callback of closes) callback();
  };
  const deliver=payload=>{
    const text=payload.toString('utf8');
    if(messages.length===0) {
      if(pending.length>=MAX_PENDING_FRAMES || pendingBytes+payload.length>MAX_PENDING_BYTES) return close(1009,'too big');
      pending.push(text);
      pendingBytes+=payload.length;
      return;
    }
    for(const callback of [...messages]) {
      if(closed) return;
      callback(text);
    }
  };
  const consume=()=>{
    for(;;) {
      if(closed || buffer.length<2) return;
      const first=buffer[0],second=buffer[1];
      const fin=(first&0x80)!==0,opcode=first&0x0F,masked=(second&0x80)!==0;
      let length=second&0x7F,offset=2;
      if((first&0x70)!==0 || !masked) return close(1002,'protocol error');
      if(length===126) {if(buffer.length<4) return;length=buffer.readUInt16BE(2);offset=4;}
      else if(length===127) {if(buffer.length<10) return;const big=buffer.readBigUInt64BE(2);if(big>BigInt(MAX_FRAME)) return close(1009,'too big');length=Number(big);offset=10;}
      if(length>MAX_FRAME) return close(1009,'too big');
      if(buffer.length<offset+4+length) return;
      const mask=buffer.subarray(offset,offset+4);
      const payload=Buffer.from(buffer.subarray(offset+4,offset+4+length));
      for(let at=0;at<payload.length;at++) payload[at]^=mask[at%4];
      buffer=buffer.subarray(offset+4+length);
      if(opcode>=0x8) {
        if(!fin || length>125) return close(1002,'protocol error');
        if(opcode===0x8) return close(1000);
        if(opcode===0x9) safeWrite(frame(0xA,payload));
        continue; // pong and anything else
      }
      if(opcode===0x1 || opcode===0x0) {
        if(opcode===0x1) {if(fragments) return close(1002,'protocol error');fragments=[payload];}
        else {if(!fragments) return close(1002,'protocol error');fragments.push(payload);}
        if(fragments.reduce((sum,piece)=>sum+piece.length,0)>MAX_FRAME) return close(1009,'too big');
        if(fin) {const whole=Buffer.concat(fragments);fragments=undefined;deliver(whole);}
        continue;
      }
      return close(1003,'text only');
    }
  };
  socket.on('data',chunk=>{if(closed) return;buffer=Buffer.concat([buffer,chunk]);consume();});
  socket.on('close',finish);
  socket.once('end',()=>{destroyQuietly();finish();});
  socket.on('error',()=>{destroyQuietly();finish();});
  if(head?.length) {buffer=Buffer.from(head);consume();}
  return {
    send:text=>safeWrite(frame(0x1,Buffer.from(String(text),'utf8'))),
    close,
    onMessage:callback=>{
      messages.push(callback);
      if(pending.length>0 && !closed) {
        const queued=pending.splice(0);
        pendingBytes=0;
        for(const text of queued) {
          if(closed) break;
          callback(text);
        }
      }
    },
    onClose:callback=>{if(closed) callback(); else closes.push(callback);},
    get closed() {return closed;},
  };
}
