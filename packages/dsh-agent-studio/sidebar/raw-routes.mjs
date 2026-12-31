// The Sidebar's raw routes (not its JSON API) for host workspaces: saving a document, uploading files and serving a file's bytes.
//
// The JSON API is one prefix route, which an exact route can shadow (bridge.mjs). These routes the Sidebar registers itself
// (`/sidebar/write` and `/sidebar/upload` as exact routes, `/sidebar/file` and `/sidebar/html` as prefix routes), and dsh refuses
// a second registration of the same path. So they are wrapped instead: the web server's
// own route record keeps its path, and its handler becomes one that answers for a session in a host workspace and passes
// everything else, untouched and unread, to the Sidebar's original handler. Wrapping happens when the Sidebar registers
// (this module takes over `webServer.register` while it is installed) and for routes registered before it, so load order does
// not matter. It relies on `webServer.exact` (the route table) and on route records being plain objects; both are checked at
// install, and a route that cannot be wrapped is left alone and logged.
import {posix} from 'node:path';
import {LIMITS} from '../transfer/file-transfer.mjs';
import {createHtmlPreviewTokens,encodeHtmlLocation} from './html-preview-token.mjs';
import {WireError,clientPath,clientRelative,describe,fail,isTrustedSidebarOrigin,pathUnderAnchors,readBody,send} from './wire.mjs';
import {acceptWebSocket} from './ws.mjs';

export const WRITE_BODY_MAX=8*1024*1024;
const WINDOW=512*1024;

const UPLOAD_BODY_MAX=100*1024*1024;
const UPLOAD_MAX_DEPTH=32;
const MEDIA_TYPES=Object.freeze(Object.assign(Object.create(null),{
  txt:'text/plain; charset=utf-8',md:'text/markdown; charset=utf-8',json:'application/json; charset=utf-8',js:'text/javascript; charset=utf-8',mjs:'text/javascript; charset=utf-8',
  css:'text/css; charset=utf-8',html:'text/html; charset=utf-8',htm:'text/html; charset=utf-8',csv:'text/csv; charset=utf-8',svg:'image/svg+xml',
  png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',avif:'image/avif',ico:'image/x-icon',bmp:'image/bmp',
  pdf:'application/pdf',zip:'application/zip',gz:'application/gzip',wasm:'application/wasm',
  mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',mp4:'video/mp4',webm:'video/webm',mov:'video/quicktime',woff:'font/woff',woff2:'font/woff2',ttf:'font/ttf',
}));
export const mediaTypeOf=path=>MEDIA_TYPES[posix.extname(path).slice(1).toLowerCase()] ?? 'application/octet-stream';

/** One `bytes=a-b` range of a file of `size` bytes, `'unsatisfiable'`, or undefined when the header names no usable range. */
export function byteRange(header,size) {
  const match=/^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if(!match || (match[1]==='' && match[2]==='')) return undefined;
  let start,end;
  if(match[1]==='') {
    const suffix=Number(match[2]);
    if(suffix===0) return 'unsatisfiable';
    start=Math.max(0,size-suffix);end=size-1;
  } else {
    start=Number(match[1]);end=match[2]===''?size-1:Math.min(Number(match[2]),size-1);
  }
  if(start>=size || start>end) return 'unsatisfiable';
  return {start,end};
}

/**
 * Wrap the exact and prefix routes in `wrappers` (path → `original => handler`), now and whenever the Sidebar registers them.
 * (A route whose kind is neither is left alone. Paths are not shared between the two kinds in the Sidebar.)
 * @returns a function that puts everything back
 */
export function interceptRoutes(webServer,wrappers,log=()=>{}) {
  const patched=new Map();
  const apply=route=>{
    const make=route?.kind==='exact' || route?.kind==='prefix'?wrappers.get(route.path):undefined;
    if(make===undefined || patched.has(route)) return route;
    const original=route.handler;
    try {
      route.handler=make(original);
      patched.set(route,original);
    } catch(error) {log('wrap-failed',route.path,String(error?.message ?? error));}
    return route;
  };
  const register=webServer.register;
  webServer.register=function(route,...rest) {return register.call(this,apply(route),...rest);};
  for(const table of [webServer.exact,webServer.prefixes]) for(const route of table?.values?.() ?? []) apply(route);
  return ()=>{
    delete webServer.register;
    for(const [route,original] of patched) route.handler=original;
    patched.clear();
  };
}

/** Like {@link interceptRoutes}, for the Sidebar's WebSocket (upgrade) routes. */
export function interceptUpgrades(webServer,wrappers,log=()=>{}) {
  const patched=new Map();
  const apply=route=>{
    const make=wrappers.get(route?.path);
    if(make===undefined || patched.has(route)) return route;
    const original=route.handler;
    try {
      route.handler=make(original);
      patched.set(route,original);
    } catch(error) {log('wrap-failed',route.path,String(error?.message ?? error));}
    return route;
  };
  const register=webServer.registerUpgrade;
  webServer.registerUpgrade=function(route,...rest) {return register.call(this,apply(route),...rest);};
  for(const route of webServer.upgrades?.values?.() ?? []) apply(route);
  return ()=>{
    delete webServer.registerUpgrade;
    for(const [route,original] of patched) route.handler=original;
    patched.clear();
  };
}

/**
 * The file tree's change feed for host directories: each watched directory is listed again every `intervalMs`, and a
 * change in what is in it (names, kinds, sizes or supplied file versions) is pushed as `{dir}`; a directory that stops being readable is pushed once.
 * `dir` is the path as the client named it, which is how its tree keys the level.
 */
const PERMANENT_WATCH_ERRORS=new Set(['workspace-removed','container-destroyed-externally','host-identity-changed','workspace-not-found']);

export function createPollingWatcher({list,push,onFatal,intervalMs=2000,max=64,setTimer=setTimeout,clearTimer=clearTimeout}) {
  const watched=new Map();
  let timer,ticking=false,stopped=false;
  const signature=result=>JSON.stringify(result.entries.map(entry=>[entry.name,entry.type,entry.size ?? null,entry.version ?? null]));
  async function check(dir,state) {
    try {
      const now=signature(await list(state.relative));
      if(state.failed) {state.failed=false;state.signature=now;push(dir);}
      else if(state.signature===undefined) state.signature=now;
      else if(now!==state.signature) {state.signature=now;push(dir);}
    } catch(failure) {
      if(PERMANENT_WATCH_ERRORS.has(String(failure?.code ?? ''))) {
        stopped=true;clearTimer(timer);watched.clear();onFatal?.(failure);return;
      }
      if(!state.failed) {state.failed=true;push(dir);}
    }
  }
  async function tick() {
    timer=undefined;ticking=true;
    try {await Promise.all([...watched].map(([dir,state])=>check(dir,state)));}
    finally {ticking=false;}
    if(!stopped && watched.size>0) timer=setTimer(tick,intervalMs);
  }
  const schedule=()=>{if(!stopped && timer===undefined && !ticking) timer=setTimer(tick,0);};
  return {
    add(dir,relative) {
      if(watched.has(dir)) return true;
      if(watched.size>=max) return false;
      watched.set(dir,{relative});schedule();return true;
    },
    remove(dir) {watched.delete(dir);},
    close() {stopped=true;clearTimer(timer);watched.clear();},
    get size() {return watched.size;},
  };
}

const POLL_MS=2000;
const queryOf=req=>new URL(req.url ?? '/','http://dsh.internal').searchParams;

/**
 * Parse `/sidebar/html/<session id>/<segment>…`, extracting `sessionId` BEFORE rejecting empty tail segments
 * so malformed/UNC-form (`//...`) paths for managed sessions never fall through to native Sidebar (#217).
 */
function parseHtmlRoute(pathname) {
  if(!pathname.startsWith('/sidebar/html/')) return undefined;
  const rawSegments=pathname.slice('/sidebar/html/'.length).split('/');
  let previewToken,sessionIdx=0;
  if(rawSegments[0]?.startsWith('~')) {
    previewToken=rawSegments[0].slice(1);
    if(!previewToken || rawSegments.length<3) return {previewToken:previewToken || undefined,sessionId:undefined,path:undefined,candidatePath:''};
    sessionIdx=1;
  } else if(rawSegments.length<2) return undefined;
  const rawTail=rawSegments.slice(sessionIdx+1);
  if(rawSegments[sessionIdx]==='') return {previewToken,sessionId:undefined,path:undefined,candidatePath:`/${rawTail.join('/')}`};
  let sessionId;
  try {sessionId=decodeURIComponent(rawSegments[sessionIdx]);} catch {return undefined;}
  if(sessionId==='') return {previewToken,sessionId:undefined,path:undefined,candidatePath:`/${rawTail.join('/')}`};
  let tail;
  try {tail=rawTail.map(segment=>decodeURIComponent(segment));}
  catch {return {previewToken,sessionId,path:undefined,candidatePath:`/${rawTail.join('/')}`};}
  const rawPath=`/${tail.join('/')}`;
  const hasEmpty=tail.some(segment=>segment==='');
  return {previewToken,sessionId,path:hasEmpty?undefined:rawPath,candidatePath:rawPath};
}

export function decodeHtmlPath(pathname) {
  const parsed=parseHtmlRoute(pathname);
  if(!parsed || parsed.sessionId===undefined || parsed.path===undefined) return undefined;
  return {sessionId:parsed.sessionId,path:parsed.path};
}

export function installRawRoutes({webServer,admit,session,files,editorGuard,uploads,anchorsRoot,principal='owner',log=()=>{}}) {
  /** For a request whose query names a session in a host workspace: the session; otherwise undefined and the original answers. */
  const hostSession=req=>{
    const id=queryOf(req).get('sessionId');
    return id===null?undefined:session(id);
  };
  const queryTouchesAnchor=req=>{
    const params=queryOf(req);
    return pathUnderAnchors(anchorsRoot,params.get('path'))
      || pathUnderAnchors(anchorsRoot,params.get('dir'))
      || pathUnderAnchors(anchorsRoot,params.get('cwd'));
  };
  const requireTransfer=current=>{
    const transfer=files(current.anchor);
    if(current.workspace?.tombstone===true || current.workspace?.state==='removed') {
      throw new WireError('workspace-removed','The workspace has been removed.',410);
    }
    return transfer;
  };
  /** Require the method, then run `work`; whatever fails becomes the Sidebar's error envelope. */
  const guarded=(method,work)=>async(req,res)=>{
    const controller=new AbortController();
    res.once?.('close',()=>controller.abort());
    try {
      if(req.method!==method) return fail(res,405,'method-error','method not allowed');
      await work(req,res,controller.signal);
    } catch(failure) {
      if(controller.signal.aborted) return;
      const {status,code,message}=describe(failure);
      log(req.url,code);
      if(res.headersSent) {res.destroy?.();return;}
      fail(res,status,code,message);
    }
  };
  const wrap=(method,work)=>original=>async(req,res)=>{
    if(!admit(req)) return fail(res,403,'forbidden','forbidden');
    if(method==='POST' && !isTrustedSidebarOrigin(req)) return fail(res,403,'forbidden','untrusted origin');
    const current=await hostSession(req);
    if(current===undefined) {
      if(queryTouchesAnchor(req)) return fail(res,503,'unavailable','The host workspace is not connected (workspace-not-found). Reconnect it in Hosts.');
      return original(req,res);
    }
    return guarded(method,(request,response,signal)=>work(request,response,signal,current))(req,res);
  };
  const required=(params,name)=>{
    const value=params.get(name);
    if(value===null || value==='') throw new WireError('bad-request',`${name} is required`);
    return value;
  };

  // The editor's save: the document is the body.
  const write=wrap('POST',async(req,res,signal,current)=>{
    editorGuard?.checkWrite(current,current);
    const transfer=requireTransfer(current);
    const params=queryOf(req);
    const path=clientRelative(current,required(params,'path'));
    const raw=params.get('expectedMtimeMs'),parsed=raw===null?Number.NaN:Number(raw);
    const explicitVersion=params.get('expectedVersion');
    // #45: native Better Sidebar sends only expectedMtimeMs; pair with this session's read-time content version.
    const expectedVersion=explicitVersion || (Number.isFinite(parsed)?editorGuard?.lookupVersion?.(current,path,parsed):undefined);
    const body=await readBody(req,WRITE_BODY_MAX);
    // Reconcile may have advanced the generation while the request streamed in.
    if(current.workspace.kind==='sandbox') editorGuard?.checkWrite(current,await session(current.sessionId));
    const result=await transfer.operate({op:'write',path,maxBytes:WRITE_BODY_MAX,...(Number.isFinite(parsed)?{expectedMtimeMs:parsed}:{}),...(expectedVersion?{expectedVersion}:{})},{input:body,signal});
    editorGuard?.rememberVersion?.(current,path,result.mtimeMs,result.version);
    send(res,200,{ok:true,value:{ok:true,mtimeMs:result.mtimeMs,...(result.version?{version:result.version}:{})}});
  });

  // Dropped or chosen files: streamed through WorkspaceTransfers (N2) so caps, timeouts, and suspension gates apply.
  const upload=wrap('POST',async(req,res,signal,current)=>{
    const params=queryOf(req),transfer=requireTransfer(current);
    const directory=clientRelative(current,required(params,'dir'));
    const parts=required(params,'relativePath').split('/').filter(part=>part!=='' && part!=='.');
    if(parts.length===0 || parts.includes('..') || parts.length>UPLOAD_MAX_DEPTH) throw new WireError('bad-request','relativePath is not usable');
    const size=Number(req.headers['content-length']);
    if(!Number.isSafeInteger(size) || size<0) throw new WireError('bad-request','a content-length is required');
    if(size>UPLOAD_BODY_MAX) throw new WireError('too-large','upload exceeds size limit',413);
    const name=parts.pop();
    // Folders the file sits in are made as needed (an existing one is fine).
    let at=directory;
    for(const part of parts) {
      try {await transfer.operate({op:'mkdir',path:at,name:part},{signal});}
      catch(failure) {if(failure.code!=='fs-conflict') throw failure;}
      at=at===''?part:`${at}/${part}`;
    }
    const overwriteFlag=params.get('overwrite');
    const overwrite=overwriteFlag==='1' || overwriteFlag==='true';
    if(uploads && current.workspace?.workspace_id) {
      const uploadPrincipal=current.workspace.principal_id ?? principal;
      const begun=await uploads.begin(uploadPrincipal,current.workspace.workspace_id,current.anchor,{path:at,name,size,overwrite},signal);
      try {
        let offset=0;
        for await (const chunk of req) {
          const bytes=typeof chunk==='string'?Buffer.from(chunk):chunk;
          for(let from=0;from<bytes.length;from+=WINDOW) {
            const piece=bytes.subarray(from,from+WINDOW);
            await uploads.chunk(uploadPrincipal,begun.upload_id,{offset,data:piece.toString('base64')});
            offset+=piece.length;
          }
        }
        const done=await uploads.commit(uploadPrincipal,begun.upload_id);
        send(res,200,{ok:true,value:{path:clientPath(current,posix.join(at,name)),size:done.size}});
      } catch(failure) {
        uploads.abort(uploadPrincipal,begun.upload_id);
        throw failure;
      }
      return;
    }
    const target=await transfer.openUpload({path:at,name,size,overwrite},signal);
    try {
      let offset=0;
      for await (const chunk of req) {
        const bytes=typeof chunk==='string'?Buffer.from(chunk):chunk;
        for(let from=0;from<bytes.length;from+=WINDOW) {
          const piece=bytes.subarray(from,from+WINDOW);
          await target.write(offset,piece);
          offset+=piece.length;
        }
      }
      const done=await target.finish();
      send(res,200,{ok:true,value:{path:clientPath(current,posix.join(at,name)),size:done.size}});
    } catch(failure) {
      target.abort();
      throw failure;
    }
  });

  /** The host file `rel` (which is `info`), or the bytes `range` asks for, read from the host a window at a time. */
  async function streamFile(res,signal,transfer,rel,info,headers,range) {
    if(info.size>LIMITS.file) throw new WireError('too-large',`larger than the ${LIMITS.file} byte limit`,413);
    const start=range?.start ?? 0,end=range?.end ?? info.size-1,length=info.size===0?0:end-start+1;
    res.writeHead(range?206:200,{...headers,'content-length':String(length),...(range?{'content-range':`bytes ${start}-${end}/${info.size}`}:{})});
    let offset=start,version;
    while(length>0 && offset<=end) {
      if(signal?.aborted || res.destroyed || res.writableEnded) return;
      const window=await transfer.download({path:rel,offset,length:Math.min(WINDOW,end-offset+1),version},signal);
      version=window.version;
      const bytes=Buffer.from(window.data,'base64');
      if(bytes.length===0) {
        if(offset<=end) {res.destroy?.();return;}
        break;
      }
      if(!res.write(bytes)) {
        if(res.destroyed || res.writableEnded || signal?.aborted) return;
        await new Promise(resolve=>{
          const done=()=>{const off=res.off ?? res.removeListener;off?.call(res,'drain',done);off?.call(res,'close',done);resolve();};
          res.once('drain',done);res.once('close',done);
        });
        if(res.destroyed || res.writableEnded || signal?.aborted) return;
      }
      offset+=bytes.length;
    }
    if(!res.destroyed && !res.writableEnded) res.end();
  }
  const SANDBOX="sandbox allow-scripts allow-popups allow-downloads allow-modals; object-src 'none'";
  const STRICT_SANDBOX="sandbox; object-src 'none'";

  // A file's bytes, with ranges, for images, media and downloads.
  const file=wrap('GET',async(req,res,signal,current)=>{
    const params=queryOf(req),transfer=requireTransfer(current);
    const rel=clientRelative(current,required(params,'path'));
    const info=await transfer.operate({op:'stat',path:rel},{signal});
    if(!info.isFile) throw new WireError('fs-error','not a file');
    if(info.size>LIMITS.file) throw new WireError('too-large',`larger than the ${LIMITS.file} byte limit`,413);
    const type=mediaTypeOf(rel);
    const headers={
      'content-type':type,'cache-control':'no-cache','accept-ranges':'bytes',
      'x-content-type-options':'nosniff','referrer-policy':'no-referrer',
      // #69: every /sidebar/file response carries sandbox CSP so XML/XHTML/SVG/HTML can never execute in dsh's origin.
      'content-security-policy':type==='text/html; charset=utf-8'?SANDBOX:STRICT_SANDBOX,
    };
    if(params.get('download')==='1') headers['content-disposition']=`attachment; filename*=UTF-8''${encodeURIComponent(posix.basename(rel))}`;
    const range=byteRange(req.headers.range,info.size);
    if(range==='unsatisfiable') {res.writeHead(416,{...headers,'content-range':`bytes */${info.size}`});res.end();return;}
    await streamFile(res,signal,transfer,rel,info,headers,range);
  });

  // The page the HTML viewer shows, and what that page loads next to it (`/sidebar/html/<session>/<absolute path>`): the same bytes
  // under the Sidebar's own headers, which keep a page from a host away from the application's origin.
  const previewTokens=createHtmlPreviewTokens();
  const html=async(req,res,signal,{session:current,path,previewToken,search=''})=>{
    const transfer=requireTransfer(current);
    if(path===undefined) throw new WireError('bad-request','invalid html path');
    const rel=clientRelative(current,path);
    const info=await transfer.operate({op:'stat',path:rel},{signal});
    if(!info.isFile) throw new WireError('fs-error','not a file');
    const type=mediaTypeOf(rel);
    if(!previewToken && type==='text/html; charset=utf-8' && String(req.headers?.accept ?? '').toLowerCase().includes('text/html')) {
      const tok=previewTokens.mint(current.sessionId,path);
      if(tok) {
        res.writeHead(302,{location:encodeHtmlLocation(tok,current.sessionId,path,search),'cache-control':'no-store','referrer-policy':'no-referrer','content-security-policy':SANDBOX});
        res.end();return;
      }
    }
    await streamFile(res,signal,transfer,rel,info,{'content-type':type,'cache-control':previewToken?'no-store':'no-cache',...(previewToken?{'access-control-allow-origin':'*'}:{}),'x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':SANDBOX});
  };
  const wrapHtml=original=>async(req,res)=>{
    const reqUrl=new URL(req.url ?? '/','http://dsh.internal'),target=parseHtmlRoute(reqUrl.pathname);
    const tokenOk=Boolean(req.method==='GET' && target?.previewToken && target.sessionId && target.path && previewTokens.verify(target.previewToken,target.sessionId,target.path));
    const canRemint=Boolean(req.method==='GET' && target?.previewToken && !tokenOk && target.sessionId && target.path && mediaTypeOf(target.path)==='text/html; charset=utf-8' && String(req.headers?.accept ?? '').toLowerCase().includes('text/html') && admit(req));
    if(target?.previewToken?!tokenOk && !canRemint:!admit(req)) return fail(res,403,'forbidden','forbidden');
    const current=target?.sessionId===undefined?undefined:await session(target.sessionId);
    if(current===undefined) {
      if(target?.previewToken) return fail(res,403,'forbidden','forbidden');
      if(target && pathUnderAnchors(anchorsRoot,target.candidatePath)) {
        return fail(res,503,'unavailable','The host workspace is not connected (workspace-not-found). Reconnect it in Hosts.');
      }
      return original(req,res);
    }
    return guarded('GET',(request,response,signal)=>html(request,response,signal,{session:current,path:target.path,previewToken:canRemint?undefined:target.previewToken,search:reqUrl.search}))(req,res);
  };

  // The tree's live refresh: a WebSocket the client opens per session and tells which folders it has expanded.
  const activeWatches=new Set();
  const startWatch=(current,original,req,socket,head,preError)=>{
    if(preError) socket.removeListener?.('error',preError);
    if(socket.destroyed===true || socket.writable===false) {try {socket.destroy?.();} catch(err) {void err;} return;}
    if(current===undefined) {
      if(queryTouchesAnchor(req)) {
        socket.end('HTTP/1.1 503 Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      return original(req,socket,head);
    }
    try {requireTransfer(current);} catch(failure) {
      const {status}=describe(failure);
      socket.end(`HTTP/1.1 ${status} Unavailable\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    const connection=acceptWebSocket(req,socket,head);
    if(connection===undefined || connection.closed) return;
    let entry;
    const watcher=createPollingWatcher({
      list:relative=>files(current.anchor).list(relative),
      push:dir=>connection.send(JSON.stringify({dir})),
      onFatal:()=>connection.close(1011,'workspace unavailable'),
      intervalMs:POLL_MS,
    });
    entry={connection,watcher};
    activeWatches.add(entry);
    connection.onClose(()=>{watcher.close();activeWatches.delete(entry);});
    connection.onMessage(text=>{
      let message;
      try {message=JSON.parse(text);} catch {return;}
      const path=typeof message?.path==='string' && message.path!==''?message.path:undefined;
      if(path===undefined) return;
      try {
        const relative=clientRelative(current,path);
        if(message.op==='unwatch') {watcher.remove(path);return;}
        if(message.op!=='watch') return;
        connection.send(JSON.stringify({dir:path,ok:watcher.add(path,relative)}));
      } catch(failure) {
        connection.send(JSON.stringify({dir:path,ok:false,reason:String(failure?.message ?? failure)}));
      }
    });
  };
  const watch=original=>(req,socket,head)=>{
    if(!admit(req)) {socket.destroy();return;}
    const onPreError=()=>{try {socket.destroy?.();} catch(err) {void err;}};
    socket.on?.('error',onPreError);
    const maybe=hostSession(req);
    if(maybe && typeof maybe.then==='function') {
      maybe.then(
        current=>startWatch(current,original,req,socket,head,onPreError),
        ()=>{socket.removeListener?.('error',onPreError);try {socket.destroy?.();} catch(err) {void err;}},
      );
      return;
    }
    return startWatch(maybe,original,req,socket,head,onPreError);
  };

  const releaseRoutes=interceptRoutes(webServer,new Map([
    ['/sidebar/write',write],
    ['/sidebar/upload',upload],
    ['/sidebar/file',file],
    ['/sidebar/html',wrapHtml],
  ]),log);
  const releaseUpgrades=interceptUpgrades(webServer,new Map([['/sidebar/ws/fs-watch',watch]]),log);
  return ()=>{
    for(const {connection,watcher} of [...activeWatches]) {watcher.close();connection.close(1001,'shutdown');}
    activeWatches.clear();previewTokens.clear();
    releaseUpgrades();releaseRoutes();
  };
}
