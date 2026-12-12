import test from 'node:test';
import assert from 'node:assert/strict';
import {installSidebarBridge} from './bridge.mjs';

// Exercise the actual route boundary, not just the serializer. No sockets or host operations.
async function call(method,{value,admit=true,local=false,error}={}) {
  const routes=new Map(),heads=[],ends=[];
  const original=async(_req,res)=>{res.writeHead(202,{'x-original':'true'});res.end('original');};
  installSidebarBridge({webServer:{register:r=>{routes.set(r.path,r.handler);return ()=>{};}},admit:()=>admit,
    session:()=>local?undefined:{anchor:'/anchor'},files:()=>({}),git:()=>({}),original:()=>original,
    handlers:{[method]:()=>{if(error) throw error;return value;}},rawRoutes:false});
  const req={method:'POST',async *[Symbol.asyncIterator](){yield '{"sessionId":"s"}';}};
  await routes.get('/sidebar/api/'+method)(req,{writeHead:(s,h)=>heads.push([s,h]),end:b=>ends.push(b)});
  assert.equal(heads.length,1);assert.equal(ends.length,1);return [...heads[0],ends[0]];
}

test('tree and batch: one serialization, UTF-8 Content-Length, unchanged envelope and order',async()=>{
  for(const m of ['fs.tree','fs.trees']) {
    let calls=0;const obj={entries:['ä','目录','🙂','\ud800','"\\'],truncated:false};
    const [status,headers,text]=await call(m,{value:{toJSON(){calls++;return obj;}}});
    assert.equal(calls,1);assert.equal(status,200);assert.equal(text,JSON.stringify({ok:true,value:obj}));
    assert.ok(Buffer.byteLength(text)>text.length);
    assert.deepEqual(headers,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','content-length':Buffer.byteLength(text)});
  }
});

test('non-listings and errors carry UTF-8 Content-Length while local delegation passes through untouched',async()=>{
  for(const [method,options,status] of [['fs.read',{value:'x'},200],['fs.tree',{admit:false},403],['fs.tree',{error:Object.assign(Error('missing'),{code:'not-found'})},404],['fs.trees',{value:{toJSON(){throw Error('bad listing');}}},400]]) {
    const [s,h,text]=await call(method,options);assert.equal(s,status);assert.equal(h['content-length'],Buffer.byteLength(text));
    assert.equal(JSON.parse(text).ok,s===200);if(method==='fs.trees')assert.deepEqual(JSON.parse(text).error,{code:'fs-error',message:'bad listing'});
  }
  assert.deepEqual(await call('fs.tree',{local:true}),[202,{'x-original':'true'},'original']);
});
