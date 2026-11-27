import {AcpPanel} from '../../packages/dsh-agent-studio/acp-sidebar.mjs';
import {EnvironmentPanel,EnvironmentEntry,ENVIRONMENT_MESSAGES,friendlyEnvironmentError} from '../../packages/dsh-agent-studio/environment-sidebar.mjs';
import {RecoveryPanel,terminalRecoveryIdentity,terminalRecoveryWritable} from '../../packages/dsh-agent-studio/recovery-sidebar.mjs';
import {studioDirectoryWatch} from '../../packages/dsh-agent-studio/tree-watch-sidebar.mjs';
import {studioGitErrorCode} from '../../packages/dsh-agent-studio/git-read-sidebar.mjs';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
const sourceLock=JSON.parse(readFileSync(new URL('../../profiles/agent-studio-preview/sources.lock.json',import.meta.url)));
function verified(file,bytes,lock) {
  if(!lock.files[file]||createHash('sha256').update(bytes).digest('hex')!==lock.files[file])throw new Error('Projection source hash mismatch: '+file);
  return bytes.toString();
}
const terminalPrelude=()=>`const StudioTerminalRecovery = ${RecoveryPanel.toString()};\nconst StudioTerminalIdentity = ${terminalRecoveryIdentity.toString()};\nconst StudioTerminalWritable = ${terminalRecoveryWritable.toString()};\nconst StudioTerminalOwner=(ref,identity,visible,ready)=>{if(!ref.current||ref.current.sessionId!==identity.sessionId||ref.current.terminalId!==identity.terminalId||ref.current.visible!==visible||ref.current.ready!==ready)ref.current={...identity,visible,ready};return ref.current;};\n`;
// Small, uniqueness-checked edits to the hash-locked 0.33.0 client projection.
// The installed upstream package remains untouched. No new UI/server or build tool.
function once(source,oldText,newText) {
  if(source.split(oldText).length!==2) throw new Error('Sidebar projection seam mismatch: '+oldText.slice(0,90));
  return source.replace(oldText,newText);
}
function section(source,start,end,replacement) {
  if(source.split(start).length!==2) throw new Error('Sidebar projection start mismatch');
  const at=source.indexOf(start),finish=source.indexOf(end,at);
  if(finish<0) throw new Error('Sidebar projection end missing');
  return source.slice(0,at)+replacement+source.slice(finish);
}
export function projectSidebar(file,bytes) {
  let source=verified(file,bytes,sourceLock.sidebar);
  if(['lib/client.js','lib/client-registry.js'].includes(file)) {
    source=once(source,'function slotOf$1(scope, worktree) {',`const studioGitErrorCode = ${studioGitErrorCode.toString()};\nfunction slotOf$1(scope, worktree) {`);
    source=once(source,'error: false,\n\t\t\t\tversion: 0,','error: false,\n                errorCode: null,\n\t\t\t\tversion: 0,');
    source=once(source,'if (slot.error) {\n\t\t\t\t\t\tslot.error = false;\n\t\t\t\t\t\tchanged = true;','if (slot.error || slot.errorCode !== null) {\n                        slot.error = false;\n                        slot.errorCode = null;\n\t\t\t\t\t\tchanged = true;');
    source=once(source,'slot.snapshot = snapshot;\n\t\t\t\tslot.error = false;','slot.snapshot = snapshot;\n\t\t\t\tslot.error = false;\n                slot.errorCode = null;');
    source=once(source,'}).catch(() => {\n\t\t\t\tif (generation !== slot.generation) return;\n\t\t\t\tif (!slot.error) {\n\t\t\t\t\tslot.error = true;','}).catch((reason) => {\n\t\t\t\tif (generation !== slot.generation) return;\n                const code = studioGitErrorCode(reason);\n\t\t\t\tif (!slot.error || slot.errorCode !== code) {\n\t\t\t\t\tslot.error = true;\n                    slot.errorCode = code;');
    source=once(source,'error: slot.error,\n\t\t\t\trefresh,','error: slot.error,\n                errorCode: slot.errorCode,\n\t\t\t\trefresh,');
    source=once(source,'const [branchNames, setBranchNames] = (0, react.useState)([]);','const [branchNames, setBranchNames] = (0, react.useState)([]);\n            const [branchError, setBranchError] = (0, react.useState)(null);\n            const [branchLoaded, setBranchLoaded] = (0, react.useState)(false);\n            const branchRequest = (0, react.useRef)(0);');
    source=once(source,'setBranchNames([]);\n\t\t\t\tsetGraphRefresh','branchRequest.current += 1;\n                setBranchNames([]);\n                setBranchError(null);\n                setBranchLoaded(false);\n\t\t\t\tsetGraphRefresh');
    source=once(source,'const branchResult = await api.gitBranch(gitScope, target).catch(() => ({\n\t\t\t\t\tcurrent: "",\n\t\t\t\t\tnames: []\n\t\t\t\t}));\n\t\t\t\tif (generation !== scopeGen.current || target !== chosenPathRef.current) return;\n\t\t\t\tsetBranchNames(branchResult.names);',`const request = ++branchRequest.current;
                try {
                    const branchResult = await api.gitBranch(gitScope, target);
                    if (generation !== scopeGen.current || request !== branchRequest.current || target !== chosenPathRef.current) return;
                    setBranchNames(branchResult.names);
                    setBranchLoaded(true);
                    setBranchError(null);
                } catch (reason) {
                    if (generation !== scopeGen.current || request !== branchRequest.current || target !== chosenPathRef.current) return;
                    setBranchError(studioGitErrorCode(reason));
                }`);
    source=once(source,'const snapshot = status.snapshot ?? lastStatus.current.value;','const snapshot = status.snapshot ?? lastStatus.current.value;\n            const statusUnconfirmed = status.error || status.snapshot === null && snapshot !== null;');
    source=once(source,'const clean = isRepo && entries.length === 0;','const clean = isRepo && !statusUnconfirmed && entries.length === 0;');
    source=once(source,'snapshot === null && !status.loading && status.error && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Notice, {\n\t\t\t\t\t\t\t\tkind: "error",\n\t\t\t\t\t\t\t\ttone: "page",\n\t\t\t\t\t\t\t\tchildren: t("error")\n\t\t\t\t\t\t\t}),',`status.error && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Notice, {
                                 kind: "error", role: "alert",
                                children: "Git status read failed (" + (status.errorCode ?? "read-failed") + "); " + (snapshot === null ? "no confirmed status" : "cached rows may be stale")
                            }),
                            branchError !== null && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Notice, {
                                 kind: "warn", role: "alert",
                                children: "Branch list unavailable (" + branchError + "); retry Git reads"
                            }),
                            (status.error || branchError !== null) && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
                                type: "button", "data-studio-git-retry": true, onClick: () => { status.refresh(); refresh(false); }, children: "Retry Git reads"
                            }),`);
    source=once(source,'snapshot !== null && !isRepo && /* @__PURE__ */','snapshot !== null && !statusUnconfirmed && !isRepo && /* @__PURE__ */');
    source=once(source,'snapshot?.truncated === true && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Notice, {','status.snapshot === null && snapshot !== null && !status.error && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Notice, {kind: "warn", role: "status", children: "Cached Git status; freshness unconfirmed"}),\n                            snapshot?.truncated === true && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Notice, {');
    source=once(source,'items: branchNames.length === 0 ? [{\n\t\t\t\t\t\t\t\t\tid: "none",\n\t\t\t\t\t\t\t\t\tlabel: t("gitBranchesUnavailable"),','items: branchError !== null || !branchLoaded || branchNames.length === 0 ? [{\n\t\t\t\t\t\t\t\tid: "none",\n                                    label: branchError !== null ? "Branch list unavailable (" + branchError + ")" : branchLoaded ? t("gitBranchesUnavailable") : "Branch list not yet confirmed",');
    source=once(source,'function builtinTabs(ctx) {',`const StudioEnvironmentMessages = ${JSON.stringify(ENVIRONMENT_MESSAGES)};\nconst StudioFriendlyEnvironmentError = (ENVIRONMENT_MESSAGES => ${friendlyEnvironmentError.toString()})(StudioEnvironmentMessages);\nconst StudioRecoveryPanel = ${RecoveryPanel.toString()};\nconst StudioAcpPanel = ${AcpPanel.toString()};\nconst StudioEnvironmentPanel = ${EnvironmentPanel.toString()};\nconst StudioEnvironmentEntry = ${EnvironmentEntry.toString()};\nfunction builtinTabs(ctx) {`);
    source=once(source,'...onCreatePlugin === void 0 ? {} : { onCreatePlugin }\n\t\t\t\t\t\t\t\t\t\t};','...onCreatePlugin === void 0 ? {} : { onCreatePlugin },\n\t\t\t\t\t\t\t\t\t\t\tslotHookFactories: {useTabInfo: (_, hookContext) => hookContext}\n\t\t\t\t\t\t\t\t\t\t\t};');
    source=section(source,'function useDirectoryWatch(options) {','\n\t\t}\n\t\t// src/client/use-polling.ts',`function useDirectoryWatch(options) {
      return (${studioDirectoryWatch.toString()})(options, react, hostWebSocketUrl, WebSocket, window);
    `);
     source=once(source,'useDirectoryWatch({\n\t\t\t\tsessionId,', 'const studioTreeWatch = useDirectoryWatch({\n\t\t\t\tsessionId,');
     source=once(source,'visible: visible !== false,\n\t\t\t\tonStale: retryDirs','visible: visible !== false && hidden !== true,\n\t\t\t\tonStale: retryDirs');
     source=once(source,'root === void 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {\n\t\t\t\t\t\tclassName: sidebar_module_css_default.explorerEmpty,',`(0, react_jsx_runtime.jsx)("span", {"data-studio-tree-watch": true, children: (0, react_jsx_runtime.jsx)(Notice, {kind: /disconnected|unavailable/.test(studioTreeWatch) ? "warn" : "hint", tone: "inline", role: "status", children: studioTreeWatch})}),
                    root === void 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
                        className: sidebar_module_css_default.explorerEmpty,`);
    // T5: the paged-preview notice claimed "editable up to 5 MB" while the
    // read cap is 192 KiB — state the real bound and drop the false promise.
    source=once(source,'previewOnlyNotice: "File is too large ({size}) — paged preview only; editable up to {limit}",','previewOnlyNotice: "File is too large to edit ({size}) — read-only paged preview",');
    // T9: the empty-files hint never mentioned the Environments tab, the only
    // first-run path to a bound session.
    source=once(source,'noSession: "选择一个会话以使用侧边栏"','noSession: "选择一个会话以使用侧边栏，或打开 Environments 标签页连接工作区"');
    source=once(source,'noSession: "Select a conversation to use the sidebar"','noSession: "Select a conversation to use the sidebar — or open the Environments tab to connect a workspace"');
    source=once(source,'function Sidebar(props) {',`function Sidebar(props) {
      return (0,react.createElement)(react.Fragment,null,(0,react.createElement)(StudioOriginalSidebar,props),(0,react.createElement)(StudioEnvironmentEntry,{ctx:props.ctx,React:react,routeUrl:path=>hostRouteUrl(path).href,Panel:StudioEnvironmentPanel}));
    }
    function StudioOriginalSidebar(props) {`);
    source=once(source,'for (const tab of builtinTabs(ctx)) disposers.push(service.registerTab(tab));',`for (const tab of [...builtinTabs(ctx), {id:"studio-recovery",title:()=>"Original tasks",description:()=>"Explicit recovery of the same owned task",icon:tasksTabIcon,order:24,single:true,component:props=>(0,react_jsx_runtime.jsx)(StudioRecoveryPanel,{...props,React:react,routeUrl:path=>hostRouteUrl(path).href})}, {id:"studio-acp",title:()=>"ACP tasks",description:()=>"Bound structured CLI tasks; original approvals and questions",icon:tasksTabIcon,order:25,single:true,component:props=>(0,react_jsx_runtime.jsx)(StudioAcpPanel,{...props,React:react,routeUrl:path=>hostRouteUrl(path).href})}, {id:"studio-environments",title:()=>"Environments",description:()=>"Discover approved execution environments and open a bound session",icon:tasksTabIcon,order:26,single:true,component:props=>(0,react_jsx_runtime.jsx)(StudioEnvironmentPanel,{...props,ctx,React:react,routeUrl:path=>hostRouteUrl(path).href})}]) disposers.push(service.registerTab(tab));`);
    source=once(source,'const FileRow =','const studioGitReadOnly = true; // Explicit preview capability policy, not a mutation implementation.\n\t\tconst FileRow =');
    const rowDisable=/disabled: busy,(\s+)label: action,/g;
    if([...source.matchAll(rowDisable)].length!==2) throw new Error('Git row capability seam mismatch');
    source=source.replace(rowDisable,'disabled: studioGitReadOnly || busy,$1label: action,');
    source=once(source,'const canCommit = isRepo &&','const canCommit = !studioGitReadOnly && isRepo &&');
    source=once(source,'const runAction = async (action, failure = errorMessage, onSuccess) => {','const runAction = async (action, failure = errorMessage, onSuccess) => {\n if(studioGitReadOnly) {setActionError("Bound Git is read-only; writes are disabled");return;}');
    source=once(source,'placeholder: busy || suggesting ? "" : messagePlaceholder,','placeholder: "Read-only Git · writes and generation disabled",');
    const commitDisable=/value: commitMsg,(\s+)disabled: busy \|\| suggesting,/g;
    if([...source.matchAll(commitDisable)].length!==1) throw new Error('Git commit capability seam mismatch');
    source=source.replace(commitDisable,'value: commitMsg,$1disabled: studioGitReadOnly || busy || suggesting,');
    const groupDisable=/disabled: busy \|\| suggesting,(\s+)label: staged \? t\("unstageAll"\) : t\("stageAll"\),/g;
    if([...source.matchAll(groupDisable)].length!==1) throw new Error('Git group capability seam mismatch');
    source=source.replace(groupDisable,'disabled: studioGitReadOnly || busy || suggesting,$1label: staged ? t("unstageAll") : t("stageAll"),');
    source=once(source,'disabled: busy || suggesting || entries.length === 0,','disabled: studioGitReadOnly || busy || suggesting || entries.length === 0,');
    source=once(source,'if (result.diff === "") {','if (result.diff === "" && result.identity === undefined) {');
    source=once(source,'setResults(found);','if (!controller.signal.aborted && found.identity?.session_id === sessionId) setResults(found);');
    source=once(source,'const patterns = excludeKey === "" ? void 0 : excludeKey.split("\\0");','setResults(null);\n\t\t\tconst patterns = excludeKey === "" ? void 0 : excludeKey.split("\\0");');
    source=once(source,'placeholder: t("editorSearchPlaceholder"),','placeholder: "Name or content: text (bounded search)",');
    source=section(source,'error === null && results !== null && results.matches.map((rel) => {','\n\t\t\t\t\t\t\terror === null && results?.truncated',`error === null && results?.identity?.session_id === sessionId && results.matches.map((rel) => {
              const isDirHit = dirHits.has(rel);
              const hit = results.hits?.find(item => item.path === rel);
              const label = rel.slice(results.identity.target_root.length + 1) + (hit?.line ? ":" + hit.line + " — " + hit.preview : "");
              return (0, react_jsx_runtime.jsxs)("div", {"data-studio-search-hit": rel, style:{display:"flex",alignItems:"center",minWidth:0}, children: [
                (0, react_jsx_runtime.jsx)("button", {type: "button", className: sidebar_module_css_default.editorSearchResult,style:{flex:1,minWidth:0},
                  title: rel + " — " + results.identity.binding_id + " — " + label, onClick: () => {if(isDirHit) openSearchDir(rel);else onOpenFile(resolveSidebarPath(cwd,rel));}, children: (0,react_jsx_runtime.jsx)("span",{className:sidebar_module_css_default.editorSearchResultLabel,children:label})}),
                !isDirHit && (0, react_jsx_runtime.jsx)("button", {type: "button",className:sidebar_module_css_default.iconButton,title: "Reference bound file snapshot", "aria-label": "Reference bound file snapshot",
                  onClick: () => onReferenceFile(rel,false), children: "@"})
              ]}, rel);
            }),`);
    source=once(source,'children: t("editorSearchTruncated")','children: "Partial search: " + (results.reasons ?? []).map(function (reason) { return ({ "match-limit": "over 200 matches", "entry-limit": "over 5000 entries visited", "symlink-skipped": "symbolic links skipped", "read-deadline": "timed out", "result-limit": "result size cap reached" })[reason] ?? reason; }).join(", ")');
    source=section(source,'function insertWorkspaceReference(ctx, sessionId, path, isDir) {','\n\t\t}\n\t\t// src/client/reference-in-chat.ts',`function insertWorkspaceReference(ctx, sessionId, path, isDir) {
      // Resolve through the original session before inserting. The reference is a
      // self-contained, versioned remote snapshot, never a central @path lookup.
      void call("reference.create", {sessionId,path,isDir}).then(reference => {
        if(reference.identity.session_id !== sessionId) throw new Error("Reference session mismatch");
        if(!insertDraftReference(ctx,sessionId,{label:reference.label,text:reference.text,clipboardText:reference.clipboardText}))
          throw new Error("Conversation refused the bound reference");
      }).catch(error => {console.error("Bound reference refused",error);window.alert("Bound reference refused: " + error.message);});
    `);
  }
  if(file==='lib/client-editor.js') {
    source=once(source,'const savedTextRef = (0, react.useRef)(content ?? null);',`const savedTextRef = (0, react.useRef)(content ?? null);
      const studioDirty = (0, react.useRef)(dirty); studioDirty.current = dirty;
      const [studioWatch,setStudioWatch] = (0, react.useState)("Bound polling: connecting");
      (0, react.useEffect)(() => {
        if(props.visible === false || !path.startsWith("/")) return;
        let closed=false, pending=false, socket, retry, kind="Bound";
        const controller=new AbortController();
        const dir=path.slice(0,path.lastIndexOf("/"));
        const read = () => {
          if(pending || closed || savingRef.current) return;
          pending=true;
          api.fsRead(scope,path,controller.signal).then(result => {
            if(closed || result.kind!=="text" || savingRef.current) return;
            if(result.mtimeMs !== mtimeRef.current || !sameDocument(result.content,savedTextRef.current ?? "")) {
              if(studioDirty.current) setConflict(true);
              else props.onReload?.();
            }
          }).catch(error => {if(!closed) setStudioWatch(kind + " polling read failed: " + error.message);}).finally(()=>{pending=false;});
        };
        const connect=()=>{
          if(closed) return;
          const url=hostRouteUrl("sidebar/ws/fs-watch");url.protocol=url.protocol==="https:"?"wss:":"ws:";url.search=new URLSearchParams({sessionId:scope.sessionId}).toString();
          socket=new WebSocket(url.toString());
          socket.onopen=()=>socket.send(JSON.stringify({op:"watch",path:dir}));
          socket.onmessage=event=>{
            let frame;try{frame=JSON.parse(event.data);}catch(error){setStudioWatch("Invalid bound watch frame");return;}
            if(closed || frame.identity?.session_id!==scope.sessionId) return;
            kind=frame.identity.kind==="local"?"Local":frame.identity.kind==="remote"?"Remote":"Unknown";
            if(frame.ok===false) {setStudioWatch(kind + " polling unavailable: " + frame.code);return;}
            if(frame.dir===dir) {setStudioWatch(kind + " polling: 2.5s · max 1000 entries/directory");read();}
          };
          socket.onclose=()=>{if(!closed){setStudioWatch(kind + " polling disconnected (changes unknown)");retry=setTimeout(connect,5000);}};
        };
        connect();return()=>{closed=true;controller.abort();clearTimeout(retry);socket?.close();};
      },[scope.sessionId,scope.cwd,path,props.visible]);`);
    source=once(source,'editable && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [conflict &&',`(0, react_jsx_runtime.jsx)("div", {className:sidebar_module_css_default.editorStatus,"data-studio-watch":true,children:studioWatch}),
      editable && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [conflict &&`);
    // Keep the earlier D02 wire code compatible while activating the original
    // editor's real conflict banner rather than its generic failure message.
    source=once(source,'error.code === "fs-conflict"','(error.code === "fs-conflict" || error.code === "conflict")');
  }
  if(file==='lib/client-terminal.js') {
    source=once(source,'function TerminalBottomView({ ctx, scope, tab, visible }) {',`${terminalPrelude()}function TerminalBottomView({ ctx, scope, tab, visible }) {\n const [studioRecovery,setStudioRecovery]=(0,react.useState)({writable:false});\n const studioCurrent=(0,react.useRef)();`);
    source=once(source,'const scheme = (0, react.useSyncExternalStore)(subscribeColorScheme, isDarkScheme);','const scheme = (0, react.useSyncExternalStore)(subscribeColorScheme, isDarkScheme);\n const studioIdentity=StudioTerminalIdentity(sessionId,model,state);\n const studioOwner=StudioTerminalOwner(studioCurrent,studioIdentity,visible,state?.writable===true);');
    source=once(source,'children: [\n\t\t\t\tstatus !== void 0',`children: [\n (0,react.createElement)(StudioTerminalRecovery,{key:sessionId+'\\0'+studioIdentity.terminalId,scope,visible,terminalId:studioIdentity.terminalId,generation:studioOwner,React:react,onState:value=>{if(studioCurrent.current===studioOwner)setStudioRecovery({...value,owner:studioOwner});}}),\n\t\t\t\tstatus !== void 0`);
    source=once(source,'state,\n\t\t\t\t\tvisible,\n\t\t\t\t\tscheme,','state:{...state,writable:visible===true&&state.writable===true&&studioRecovery.owner===studioOwner&&StudioTerminalWritable(studioRecovery,studioIdentity)},\n\t\t\t\t\tvisible,\n\t\t\t\t\tscheme,');
    source=once(source,'const xterm = new import_xterm.Terminal({','const xterm = new import_xterm.Terminal({\n disableStdin: true,');
    source=once(source,'model.write(data);','if(current.current.visible===true&&current.current.state.writable===true)model.write(data);');
  }
  return Buffer.from(source);
}

// Actual DSH native right-sidebar terminal, not better-sidebar's bottom view.
// All other native package bytes (including its client factory) stay unchanged.
export function projectNativeTerminal(file,bytes) {
  let source=verified(file,bytes,sourceLock.native_terminal);
  if(file==='lib/client.terminal.js') {
    // 0.2.2-rc.3 ships minified: anchors match the minified forms exactly.
    source=once(source,'function TerminalBody({useTabInfo,useTerminal,useTheme,view,t}){',`${terminalPrelude()}function TerminalBody({useTabInfo,useTerminal,useTheme,view,t}){const[studioRecovery,setStudioRecovery]=(0,react.useState)({writable:false});const studioCurrent=(0,react.useRef)();`);
    source=once(source,'const state=useTerminal(tab.id);','const nativeState=useTerminal(tab.id);const studioIdentity=StudioTerminalIdentity(model.sessionId,model,nativeState);const studioOwner=StudioTerminalOwner(studioCurrent,studioIdentity,tab.visible,nativeState?.writable===true);const state=nativeState===undefined?undefined:{...nativeState,writable:tab.visible===true&&nativeState.writable===true&&studioRecovery.owner===studioOwner&&StudioTerminalWritable(studioRecovery,studioIdentity)};const studioPanel=(0,react.createElement)(StudioTerminalRecovery,{key:studioIdentity.sessionId+"\\0"+studioIdentity.terminalId,scope:{sessionId:studioIdentity.sessionId},visible:tab.visible,terminalId:studioIdentity.terminalId,generation:studioOwner,React:react,onState:value=>{if(studioCurrent.current===studioOwner)setStudioRecovery({...value,owner:studioOwner});}});');
    source=once(source,'TerminalScreen,{state,model,visible:tab.visible,','TerminalScreen,{state:{...state,writable:tab.visible===true&&state.writable===true&&studioRecovery.owner===studioOwner&&StudioTerminalWritable(studioRecovery,studioIdentity)},model,visible:tab.visible,');
    source=once(source,'children:[(status!==void 0||retry||readOnly)&&','children:[studioPanel,(status!==void 0||retry||readOnly)&&');
    source=once(source,'children:[(0,react_jsx_runtime.jsxs)(`svg`,{width:`36`,height:`36`,viewBox:`0 0 28 28`,fill:`none`,"aria-hidden":`true`,','children:[studioPanel,(0,react_jsx_runtime.jsxs)(`svg`,{width:`36`,height:`36`,viewBox:`0 0 28 28`,fill:`none`,"aria-hidden":`true`,');
    source=once(source,'const xterm=new import_xterm.Terminal({','const xterm=new import_xterm.Terminal({disableStdin:true,');
    source=once(source,'xterm.onData(data=>{model.write(data,','xterm.onData(data=>{if(current.current.visible===true&&current.current.state.writable===true)model.write(data,');
  }
  return Buffer.from(source);
}
