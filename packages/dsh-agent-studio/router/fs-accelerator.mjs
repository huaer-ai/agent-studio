// Round-trip reduction for remote environments (V-002 finding, NF-02).
//
// Native workspaceFiles methods run `resolve(root) → lstat(root) →
// resolve(path) → operation` sequentially; over SSH each step is one round
// trip, and a text read adds a stream open plus several pulls. This wrapper
// keeps the native call sequence but answers the repeatable parts locally:
//
//  - resolve(): targets are canonical-path identities, so a resolution is
//    reusable; entries expire after `resolveTtlMs` and are dropped on any
//    mutation through this provider (a symlink swapped by another writer is
//    the only staleness window, bounded by the TTL);
//  - stat()/lstat() of DIRECTORIES only (type checks of roots), for
//    `directoryTtlMs`. File metadata is not cached; the one exception is
//    coalescing: native code calls lstat(path) and then stat(target) for the
//    same regular file back to back, so a non-symlink lstat answers that
//    single following stat within `coalesceMs` (used once, then dropped);
//  - streamText() of a file whose fresh stat showed it is small becomes one
//    readText() round trip yielding a single chunk; anything larger, or a
//    provider refusal, falls back to the native stream.
//
// Expired resolve/directory entries younger than `maxStaleMs` are returned
// at once while one background refresh replaces them (stale-while-revalidate),
// so a TTL boundary never adds a round trip to the caller.
//
// The helper remains authoritative: guarded writes still compare versions
// remotely, so a cache can at worst cause a conflict, never a lost update.
const MUTATIONS=new Set(['writeText','editText','patchText','deleteFile','moveFile','writeBytes','mkdir','createDirectory','remove']);
const MAX_CACHE_ENTRIES=2048;
function boundedSet(map,k,v){if(map.has(k))map.delete(k);map.set(k,v);if(map.size>MAX_CACHE_ENTRIES){const old=map.keys().next().value;if(old!==undefined)map.delete(old);}}

export function accelerateFs(fs,{resolveTtlMs=3000,directoryTtlMs=1000,maxStaleMs=10000,coalesceMs=200,smallFileBytes=512*1024,clock=Date.now}={}) {
  const resolved=new Map(),settled=new Map(),directories=new Map(),sizes=new Map(),seeds=new Map();
  const stats={resolveHits:0,directoryHits:0,staleServed:0,coalescedStats:0,smallReads:0};
  const fresh=(entry,ttl)=>entry!==undefined && clock()-entry.at<=ttl;
  const usable=entry=>entry!==undefined && clock()-entry.at<=maxStaleMs;
  let generation=0; // bumps on invalidation so late background refreshes cannot resurrect entries
  // Serve a cached entry; when past its TTL, refresh once in the background.
  const serve=(map,cacheKey,entry,ttl,refresh,accept)=>{
    if(!fresh(entry,ttl) && !entry.refreshing) {
      entry.refreshing=true;stats.staleServed++;
      const at=generation;
      refresh().then(value=>{
        if(at!==generation || map.get(cacheKey)!==entry) return;
        if(accept && !accept(value)) {map.delete(cacheKey);return;}
        boundedSet(map,cacheKey,{at:clock(),value,settled:true,promise:Promise.resolve(value)});
      },()=>{if(map.get(cacheKey)===entry) map.delete(cacheKey);});
    }
    return entry.value;
  };
  const invalidate=()=>{generation++;resolved.clear();settled.clear();directories.clear();sizes.clear();seeds.clear();};
  const isDir=value=>value?.type==='directory';
  const noteFile=(targetKey,value)=>{if(targetKey!==undefined && Number.isSafeInteger(value?.size)) boundedSet(sizes,targetKey,{at:clock(),size:value.size});};
  const key=target=>target?.targetKey;
  const handlersStat=async(target,...rest)=>{
    const targetKey=key(target),cacheKey=`stat\0${targetKey}`;
    const cached=directories.get(cacheKey);
    if(targetKey!==undefined && usable(cached)) {stats.directoryHits++;return serve(directories,cacheKey,cached,directoryTtlMs,()=>fs.stat(target,...rest),isDir);}
    const seed=seeds.get(targetKey);
    if(seed!==undefined) {seeds.delete(targetKey);if(fresh(seed,coalesceMs)) {stats.coalescedStats++;return seed.value;}}
    const value=await fs.stat(target,...rest);
    if(targetKey!==undefined) {if(value?.type==='directory') boundedSet(directories,cacheKey,{at:clock(),value});else if(value?.type==='file') noteFile(targetKey,value);}
    return value;
  };
  // lstat is path-based: lstat(path, {cwd, ...}, signal).
  const handlersLstat=async(path,options={},...rest)=>{
    const pathKey=`${options?.cwd ?? ''}\0${path}`,cacheKey=`lstat\0${pathKey}`;
    const cached=directories.get(cacheKey);
    if(usable(cached)) {stats.directoryHits++;return serve(directories,cacheKey,cached,directoryTtlMs,()=>fs.lstat(path,options,...rest),isDir);}
    const value=await fs.lstat(path,options,...rest);
    if(value?.type==='directory') boundedSet(directories,cacheKey,{at:clock(),value});
    else if(value?.type==='file') {
      const targetKey=settled.get(pathKey);
      if(targetKey!==undefined) {boundedSet(seeds,targetKey,{at:clock(),value});noteFile(targetKey,value);}
    }
    return value;
  };
  const handlers={
    async resolve(path,options={}) {
      options.signal?.throwIfAborted();
      const cacheKey=`${options.cwd ?? ''}\0${path}`;
      const cached=resolved.get(cacheKey);
      const {signal,...rest}=options;
      if(usable(cached) && cached.settled) {
        stats.resolveHits++;
        return Promise.resolve(serve(resolved,cacheKey,cached,resolveTtlMs,()=>fs.resolve(path,rest).then(target=>{boundedSet(settled,cacheKey,key(target));return target;})));
      }
      if(cached!==undefined && !cached.settled && fresh(cached,resolveTtlMs)) {stats.resolveHits++;return cached.promise;}
      const promise=fs.resolve(path,rest);
      const entry={at:clock(),promise};
      boundedSet(resolved,cacheKey,entry);
      promise.then(target=>{if(resolved.get(cacheKey)===entry) {entry.value=target;entry.settled=true;}},()=>{});
      promise.then(target=>{if(resolved.get(cacheKey)?.promise===promise && key(target)!==undefined) boundedSet(settled,cacheKey,key(target));},()=>{});
      promise.catch(()=>{if(resolved.get(cacheKey)?.promise===promise) resolved.delete(cacheKey);});
      return promise;
    },
    stat:handlersStat,
    lstat:handlersLstat,
    async streamText(target,signal) {
      const hint=sizes.get(key(target));
      if(fresh(hint,directoryTtlMs) && hint.size<=smallFileBytes && typeof fs.readText==='function') {
        let text;
        try {text=await fs.readText(target,signal);}
        catch(error) {if(error?.code==='FS_TOO_LARGE') return fs.streamText(target,signal);throw error;}
        stats.smallReads++;
        return (async function*() {yield text;})();
      }
      return fs.streamText(target,signal);
    },
  };
  return new Proxy(fs,{
    get(target,prop) {
      if(prop==='accelerationStats') return {...stats};
      if(prop==='invalidate') return invalidate;
      if(Object.hasOwn(handlers,prop)) return handlers[prop];
      const value=Reflect.get(target,prop,target);
      if(typeof value!=='function') return value;
      if(MUTATIONS.has(prop)) return (...args)=>{invalidate();return Promise.resolve(value.apply(target,args)).finally(invalidate);};
      return value.bind(target);
    },
  });
}
