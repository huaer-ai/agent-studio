// Change observation for remote environments (V-103).
//
// dsh's native file tree, preview and editors observe files through
// `ctx.fs.watch(target, changed, signal)`. The official SSH file system does
// not implement it and its helper has no inotify, so a remote workspace's tree
// would never update by itself. This wrapper gives any environment fs a
// watch built from what it does have, one `stat` per watched target:
//
//  - a file is changed when its version token or size changes;
//  - a directory (its direct entries) is changed when its own version token
//    changes, which is what adding, removing or renaming an entry does: one
//    cheap round trip, however many entries it holds;
//  - an absent path is watched for its creation.
//
// Two things keep it prompt without polling hard. Targets are checked every
// `intervalMs`, one chained timer per target so a slow host never stacks
// requests; and a mutation made THROUGH this fs (an agent's write or edit)
// re-checks every watched target at once, so what the agent just did shows up
// immediately instead of at the next tick. Changes made on the host by anything
// else (a shell, git, an editor over SSH) are seen within one interval: this is
// polling, not a push, and the docs say so.
//
// A failing check is reported once through `changed(error)` and ends that
// watch: the native feed turns it into a visible error, and a lost connection
// is already handled by reconnecting the whole workspace.
const MUTATIONS=new Set(['writeText','editText','patchText','deleteFile','moveFile','writeBytes','mkdir','createDirectory','remove']);

const signatureOf=info=>info===undefined?'absent':JSON.stringify([info.type,info.version??null,info.type==='file'?info.size??null:null]);

/**
 * @param fs an environment file system with stat(target, signal)
 * @param options.intervalMs how often each watched target is checked (default 2000)
 * @param options.statFs file system the checks read through (default `fs`); pass the raw environment
 *   fs so a metadata cache in `fs` can never make a poll stale
 * @param options.setTimer/clearTimer injectable timers (tests)
 */
export function withPollingWatch(fs,{intervalMs=2000,statFs=fs,setTimer=setTimeout,clearTimer=clearTimeout}={}) {
  const watchers=new Set();
  let disposed=false;
  const kick=()=>{if(!disposed) for(const watcher of watchers) watcher.check();};
  const dispose=()=>{
    disposed=true;
    for(const watcher of [...watchers]) watcher.stopNow();
    watchers.clear();
  };

  async function watch(target,changed,signal) {
    signal?.throwIfAborted();
    if(disposed) return async()=>{};
    let stopped=false,timer,checking,last;
    const stopNow=()=>{stopped=true;clearTimer(timer);timer=undefined;watchers.delete(watcher);};
    const watcher={
      check() {
        // Never two checks of one target at once; a mutation during a check asks for one more.
        if(stopped || disposed) return;
        if(checking!==undefined) {watcher.again=true;return;}
        clearTimer(timer);
        checking=(async()=>{
          try {
            const next=signatureOf(await statFs.stat(target,signal));
            if(stopped || disposed) return;
            if(next!==last) {last=next;changed();}
          } catch(error) {
            if(stopped || disposed || signal?.aborted) return;
            stopNow();changed(error instanceof Error?error:new Error(String(error)));
          }
        })().finally(()=>{
          checking=undefined;
          if(stopped || disposed) return;
          if(watcher.again) {watcher.again=false;watcher.check();return;}
          timer=setTimer(()=>watcher.check(),intervalMs);
          timer?.unref?.();
        });
      },
      stopNow,
      again:false,
    };
    // The first reading is the baseline, taken before the watch is reported active.
    last=signatureOf(await statFs.stat(target,signal));
    signal?.throwIfAborted();
    if(disposed) return async()=>{};
    watchers.add(watcher);
    timer=setTimer(()=>watcher.check(),intervalMs);
    timer?.unref?.();
    const stop=async()=>{
      stopNow();
      await checking?.catch(err=>{void err;});
    };
    signal?.addEventListener('abort',()=>{void stop();},{once:true});
    return stop;
  }

  return new Proxy(fs,{
    get(target,prop) {
      if(prop==='watch') return watch;
      if(prop==='dispose') return dispose;
      const value=Reflect.get(target,prop,target);
      if(typeof value!=='function') return value;
      if(!MUTATIONS.has(prop)) return value.bind(target);
      return async(...args)=>{
        try {return await value.apply(target,args);}
        finally {kick();}
      };
    },
  });
}
