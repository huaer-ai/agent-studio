import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { EditorHost } from '@fixture-src/EditorHost.tsx'
import { TextEditor } from '@fixture-src/TextEditor.tsx'
import { createSidebarStore } from '@fixture-src/state.ts'
const id = new URLSearchParams(location.search).get('session')!
const scope = {sessionId:new URLSearchParams(location.search).has('same')?'same-session':id,cwd:'/shared-fixture'}
const tab = {id:'editor',type:'editor',title:'shared.txt',path:'/shared-fixture/shared.txt'}
const store = createSidebarStore()
store.setPrefs({...store.getSnapshot().prefs, editorGitGutter:false})
const nop=()=>{}, off=()=>nop
const actions=[]
const service={getTabActions:()=>actions,subscribe:off,matchFileViewer:()=>({id:'code',fetchStrategy:'fsRead',component:TextEditor})}
const ctx={get:(key:string)=>key==='betterSidebar'?service:undefined}
function Fixture(){const [visible,setVisible]=useState(true); return <><header><b>Session {id}</b> <button id="open" onClick={()=>setVisible(true)}>Editor</button> <button id="park" onClick={()=>setVisible(false)}>Other tab</button> <output id="vis">{visible?'editor':'other'}</output></header><div id="pane" hidden={!visible}><EditorHost ctx={ctx} store={store} scope={scope} tab={tab} expanded={[]} revealed={[]} onToggleDir={nop} onReferenceFile={nop} visible={visible}/></div>{!visible && <div>Another tab is active; the editor is kept mounted.</div>}</>}
createRoot(document.getElementById('root')!).render(<Fixture/>)
