// SC-15. A registry change redraws the mounted Better Sidebar header, not the file or CodeMirror.
// We deliberately don't request a reload, read the draft, or take over Save/Ctrl+S.
export function watchEditorGeneration({sidebar, seat, call, isZh, page=globalThis, intervalMs=3000}) {
  if (!sidebar?.registerTabAction || !seat?.mounted?.getSnapshot) return () => {};
  const label=()=>isZh()?'环境已变更 · 请复制草稿':'Environment changed · Copy draft';
  const scopes=new Map();
  let remove, disposed=false;
  function active() {
    const mounted=seat.mounted.getSnapshot(), ids=new Set();
    if (!mounted) return ids;
    // Inventory sessionId is the seat; a file resource can belong to another session.
    // Match Better Sidebar's content scope, which its action and its Save both receive.
    const tabs=seat.openTabs?.getSnapshot();
    if (!tabs) return ids.add(mounted);
    for(const tab of tabs) {
      if (tab.sessionId!==mounted || !['editor','files'].includes(tab.kind)) continue;
      const scoped=tab.kind==='editor' && /^dsh-resource:\/\/file\/session\/([^/]+)\//.exec(tab.contentId);
      try {ids.add(scoped?decodeURIComponent(scoped[1]):mounted);} catch { /* invalid resource address */ }
    }
    return ids;
  }
  function redraw() {
    remove?.();remove=undefined;
    const stale=new Map([...scopes].filter(([,scope])=>scope.pair).map(([id,scope])=>[id,scope.pair]));
    if (!stale.size) return;
    remove=sidebar.registerTabAction({id:'agent-studio:stale-editor',label,order:-50,
      when:tab=>stale.has(tab.sessionId) && tab.tabType==='editor' && !tab.isDir && !!tab.path,
      run:tab=>{
        const pair=stale.get(tab.sessionId);
        if (!pair) return;
        tab.fail(isZh()
          ? `世代 ${pair}。旧会话不能保存到此沙箱。请先在编辑器中选中并复制草稿，不要刷新。然后在「主机 → 工作区」打开可用沙箱，在新会话中粘贴。`
          : `Generation ${pair}. This session can no longer save to this sandbox. Select and copy the draft in the editor before refreshing. Open a ready sandbox in Hosts → Workspaces and paste into a new session.`);
      },
    });
  }
  async function poll(id,scope) {
    if (scope.request) return;
    const ctrl=new AbortController(); scope.request=ctrl;
    try {
      const state=await call('editor.status',{session_id:id},{signal:ctrl.signal,timeoutMs:5000});
      if (ctrl.signal.aborted || disposed || scopes.get(id)!==scope) return;
      const pair=!state.changed?undefined:state.bound_generation===null?String(state.generation):`${state.bound_generation} → ${state.generation}`;
      if (scope.pair!==pair) {scope.pair=pair;redraw();}
    } catch (error) {
      // A timeout isn't evidence of a generation change (nor that a previously stale buffer is now safe).
      if (!ctrl.signal.aborted && !['timeout','network','aborted'].includes(error?.code)) console.warn('agent-studio: editor status unavailable',error);
    } finally {scope.request=undefined;}
  }
  function check() {
    if (disposed) return;
    const ids=active();let changed=false;
    for (const [id,scope] of scopes) if (!ids.has(id)) {
      scope.request?.abort();scopes.delete(id);if (scope.pair) changed=true;
    }
    if (changed) redraw();
    if (page.document?.hidden) return;
    return Promise.all([...ids].map(id=>{
      if (!scopes.has(id)) scopes.set(id,{});
      return poll(id,scopes.get(id));
    }));
  }
  const subs=[seat.mounted.subscribe(check),seat.openTabs?.subscribe(check)];
  const timer=page.setInterval(check,intervalMs);
  page.addEventListener('focus',check);page.document?.addEventListener('visibilitychange',check);
  void check();
  return ()=>{
    disposed=true;for(const scope of scopes.values()) scope.request?.abort();scopes.clear();
    page.clearInterval(timer);subs.forEach(off=>off?.());remove?.();
    page.removeEventListener('focus',check);page.document?.removeEventListener('visibilitychange',check);
  };
}
