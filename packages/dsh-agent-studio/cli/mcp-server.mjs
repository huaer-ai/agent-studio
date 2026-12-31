// An MCP server (stdio) over the same RPC the panel and the command line use.
//
// An agent that calls these tools acts with the owner's authority, so what is offered is
// deliberately tiered by what could go wrong if a model were talked into misusing it (I5/K6):
//
//   read          always available: status, hosts, workspaces, profiles (never credential
//                 values), a workspace's Git state and file listing;
//   write         with --allow-write: open or reconnect a workspace, refresh a host, set tags;
//   destructive   with --allow-destructive (implies write): remove a workspace or a host;
//                 every destructive call must also carry `confirm: true`;
//   orchestrator  with --allow-orchestrator (implies write): orchestrator read/dispatch tools
//                 (agent_dispatch, agent_list, agent_get, egress_status, workspace_reconcile,
//                 session_switch_model, agent_control interrupt with confirm: true). Owner-only
//                 governance mutations (profile_apply, host_assign_profile, host_bootstrap,
//                 project writes, credentials) are NEVER exposed via MCP (I5/K6/Q16).
//   approve       with --allow-approve (requires --allow-orchestrator): permits `agent_control`
//                 with `command: "approve"` (also requires `confirm: true`) so an external agent
//                 cannot rubber-stamp approvals for runs it dispatched without explicit opt-in.
//
// Never offered here, whatever the flags: SSH host registration (`host.register`), reading or
// writing credential secret values (`credential.set`/`unset`), file uploads/downloads, and Git
// writes. Tools that are not allowed are not even listed. Every write made through here is
// audited by the server with its origin (`mcp`).
import {createInterface} from 'node:readline';

export const PROTOCOL_VERSIONS=Object.freeze(['2025-06-18','2025-03-26','2024-11-05']);
export const MAX_TEXT=256*1024;

const id={type:'string',minLength:1,maxLength:200};
const object=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});

/** name → what it does, how risky it is, and how its arguments become an RPC call. */
export const TOOLS=Object.freeze([
  {name:'status',mode:'read',method:'status',description:'Agent Studio version and how many hosts and workspaces exist.',schema:object({})},
  {name:'host_list',mode:'read',method:'host.list',description:'The registered hosts, optionally only those carrying every given tag: state, platform, tools found, profile, open environments.',
    schema:object({tags:{type:'array',items:{type:'string'},maxItems:20}}),map:a=>a.tags?{tags:a.tags}:{}},
  {name:'host_select',mode:'read',method:'host.select',description:'Which ready hosts carrying every given tag have the most room to spare right now (idle cores and available memory, asked of each host over SSH), ranked, with the numbers and the one chosen; says why when none qualifies.',
    schema:object({tags:{type:'array',items:{type:'string'},maxItems:20},require_docker:{type:'boolean'}}),map:a=>({...(a.tags?{tags:a.tags}:{}),...(a.require_docker===true?{require_docker:true}:{})})},
  {name:'host_get',mode:'read',method:'host.get',description:'One host.',schema:object({host_id:id},['host_id'])},
  {name:'workspace_list',mode:'read',method:'workspace.list',description:'The workspaces (directories on hosts) and whether each is connected, connecting or suspended and why.',
    schema:object({host_id:id}),map:a=>a.host_id?{host_id:a.host_id}:{}},
  {name:'workspace_get',mode:'read',method:'workspace.get',description:'One workspace.',schema:object({workspace_id:id},['workspace_id'])},
  {name:'profile_list',mode:'read',method:'profile.list',description:'The environment profiles: which variables and which credential references (never their values) each gives the Claude Code and Codex processes on a host, and which hosts use it.',schema:object({})},
  {name:'profile_get',mode:'read',method:'profile.get',description:'One environment profile.',schema:object({profile_id:id},['profile_id'])},
  {name:'profile_check',mode:'read',method:'profile.check',description:'Whether every credential a profile references is set (true or false per reference; values are never shown).',schema:object({profile_id:id},['profile_id'])},
  {name:'git_status',mode:'read',method:'git.status',description:'Branch, upstream and changed files of the Git repository of a workspace, read on its host.',schema:object({workspace_id:id},['workspace_id'])},
  {name:'git_log',mode:'read',method:'git.log',description:'Recent commits of the workspace\'s repository.',schema:object({workspace_id:id,limit:{type:'integer',minimum:1,maximum:200}},['workspace_id']),
    map:a=>({workspace_id:a.workspace_id,...(a.limit===undefined?{}:{limit:a.limit})})},
  {name:'files_list',mode:'read',method:'file.list',description:'The entries of a directory of a workspace (path relative to the workspace root; the root when omitted).',schema:object({workspace_id:id,path:{type:'string',maxLength:4096}},['workspace_id']),
    map:a=>({workspace_id:a.workspace_id,...(a.path===undefined?{}:{path:a.path})})},

  {name:'workspace_create',mode:'write',method:'workspace.create',description:'Open an existing directory on a ready host as a workspace (host directory or Docker --network none sandbox, optionally bound to project_id).',schema:object({host_id:id,root:{type:'string',minLength:1,maxLength:4096},name:{type:'string',minLength:1,maxLength:100},kind:{type:'string',enum:['host','sandbox']},image:{type:'string',minLength:1,maxLength:500},project_id:id},['host_id','root','name'])},
  {name:'workspace_reconnect',mode:'write',method:'workspace.reconnect',description:'Reconnect a workspace whose connection was lost.',schema:object({workspace_id:id},['workspace_id'])},
  {name:'host_refresh',mode:'write',method:'host.refresh',description:'Re-verify a host (identity, helper, tools).',schema:object({host_id:id},['host_id'])},
  {name:'host_set_tags',mode:'write',method:'host.tags',description:'Set exactly these tags on a host (an empty list clears them).',schema:object({host_id:id,tags:{type:'array',items:{type:'string'},maxItems:20}},['host_id','tags'])},

  {name:'workspace_remove',mode:'destructive',method:'workspace.remove',description:'Remove a workspace (its sessions stop working; files on the host are untouched). Requires confirm: true.',schema:object({workspace_id:id,confirm:{type:'boolean'}},['workspace_id','confirm']),map:a=>({workspace_id:a.workspace_id})},
  {name:'host_remove',mode:'destructive',method:'host.remove',description:'Remove a host that has no workspaces. Requires confirm: true.',schema:object({host_id:id,confirm:{type:'boolean'}},['host_id','confirm']),map:a=>({host_id:a.host_id})},
]);

const stripConfirm=args=>{const out={...args};delete out.confirm;return out;};
const HARNESS_BACKEND_PATTERN='^harness:[a-z][a-z0-9-]{0,30}[a-z0-9]$';
const DISPATCH_BACKEND_SCHEMA={oneOf:[{type:'string',enum:['claude-code','codex','agy','opencode']},{type:'string',pattern:HARNESS_BACKEND_PATTERN,minLength:10,maxLength:40}]};
const SWITCH_BACKEND_SCHEMA={oneOf:[{type:'string',enum:['dsh','claude-code','codex','agy','opencode']},{type:'string',pattern:HARNESS_BACKEND_PATTERN,minLength:10,maxLength:40}]};

export const ORCHESTRATOR_TOOLS=Object.freeze([
  {name:'workspace_reconcile',mode:'orchestrator',method:'workspace.reconcile',description:'Reconcile unknown/failed environments against live Docker container labels and reconnect ready workspaces.',
    schema:object({host_id:id})},
  {name:'egress_status',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'egress.status',description:'Inspect live container-external Egress Gateway UDS listener state and routing counters.',
    schema:object({host_id:id},['host_id'])},
  {name:'agent_dispatch',mode:'orchestrator',method:'agent.dispatch',description:'Dispatch a managed Code Agent (claude-code/codex/agy/opencode or M8 harness:<id>) on a host or sandbox with monotonic seq streaming and op_id idempotency.',
    schema:object({op_id:id,environment_id:id,session_id:id,backend:DISPATCH_BACKEND_SCHEMA,model:{type:'string',minLength:1,maxLength:200},reasoning_effort:{type:'string',minLength:1,maxLength:64},prompt:{type:'string',maxLength:65536},native_session_id:id,task_id:id},['op_id','environment_id','session_id','backend'])},
  {name:'agent_control',mode:'orchestrator',annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:false},method:'agent.control',description:'Control a managed AgentRun: attach (replay from last_seq), send input, interrupt (requires confirm: true), or approve/deny (requires --allow-approve and confirm: true).',
    schema:object({op_id:id,run_id:id,command:{type:'string',enum:['attach','input','approve','interrupt']},last_seq:{type:'integer',minimum:0},text:{type:'string',maxLength:65536},eof:{type:'boolean'},approval_id:id,decision:{type:'string',enum:['allow','deny']},reason:{type:'string',maxLength:500},force:{type:'boolean'},confirm:{type:'boolean'}},['op_id','run_id','command']),map:stripConfirm},
  {name:'agent_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'agent.list',description:'List active and completed AgentRuns across hosts/sandboxes.',
    schema:object({environment_id:id,session_id:id})},
  {name:'agent_get',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'agent.get',description:'Get one managed AgentRun summary.',
    schema:object({run_id:id},['run_id'])},
  {name:'agent_wait',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'agent.wait',description:'Wait until one or more managed AgentRuns exit or request approval (level-triggered long-poll without busy-spinning).',
    schema:object({run_ids:{type:'array',items:{type:'string',minLength:1,maxLength:200},minItems:1,maxItems:64},events:{type:'array',items:{type:'string',enum:['approval_request','exited']},minItems:1,maxItems:4},since:{type:'object',additionalProperties:{type:'integer',minimum:0}},timeout_ms:{type:'integer',minimum:50,maximum:300000}},['run_ids'])},
  {name:'session_switch_model',mode:'orchestrator',method:'session.switch_model',description:'Switch model or reasoning effort within the same backend live, or report fork_required for cross-backend switch.',
    schema:object({session_id:id,backend:SWITCH_BACKEND_SCHEMA,model:{type:'string',minLength:1,maxLength:200},reasoning_effort:{type:'string',minLength:1,maxLength:64},expected_run_id:id},['session_id','backend','model'])},
  {name:'harness_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'harness.list',description:'List configured M8 declarative ACP/CLI harnesses and their installation status on a host or profile.',
    schema:object({host_id:id,profile_id:id})},
  {name:'pr_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'pr.list',description:'List watched Pull Requests / Merge Requests and their CI/review reaction state.',
    schema:object({environment_id:id,include_closed:{type:'boolean'}})},
  {name:'preview_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'preview.list',description:'List active zero-hole port preview sessions.',
    schema:object({workspace_id:id})},
  {name:'autopilot_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'autopilot.list',description:'List configured Autopilot schedules/webhooks and their health state.',
    schema:object({})},
  {name:'project_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'project.list',description:'List Studio Projects with workspace bindings, host tag/playbook policies, and USD caps.',
    schema:object({include_archived:{type:'boolean'}})},
  {name:'budget_status',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'budget.ledger.status',description:'Inspect full-stack BudgetLedger USD spend (central LLM + triage + :ro Verifier + remote runs).',
    schema:object({project_id:id,workspace_id:id})},
  {name:'memory_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'memory.list',description:'List durable Layer 1 long-term memories (global or project-scoped, zero secrets).',
    schema:object({project_id:id,scope:{type:'string',enum:['global','project']},category:{type:'string',enum:['preference','decision','fact','contact','workflow_note']},query:{type:'string',maxLength:200},include_archived:{type:'boolean'},limit:{type:'integer',minimum:1,maximum:200}})},
  {name:'memory_put',mode:'orchestrator',annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},method:'memory.put',description:'Save or update a non-secret preference, decision, or workflow note in Layer 1 long-term memory.',
    schema:object({scope:{type:'string',enum:['global','project']},project_id:id,category:{type:'string',enum:['preference','decision','fact','contact','workflow_note']},key:{type:'string',minLength:1,maxLength:120},value:{type:'string',minLength:1,maxLength:4000}},['key','value'])},
  {name:'memory_archive',mode:'orchestrator',annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},method:'memory.archive',description:'Archive an outdated Layer 1 memory entry.',
    schema:object({memory_id:id},['memory_id'])},
  {name:'memory_propose',mode:'orchestrator',annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},method:'memory.propose',description:'Propose non-secret preference/decision/workflow_note drafts (via structured { key, value, category } or raw { text }) awaiting owner confirmation (Q16).',
    schema:object({text:{type:'string',maxLength:16000},key:{type:'string',minLength:1,maxLength:120},value:{type:'string',minLength:1,maxLength:4000},category:{type:'string',enum:['preference','decision','fact','contact','workflow_note']},scope:{type:'string',enum:['global','project']},project_id:id,max_drafts:{type:'integer',minimum:1,maximum:12}})},
  {name:'task_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'task.list',description:'List cross-workspace personal goals/tasks enriched with live workspace, run, workflow, and PR status.',
    schema:object({status:{type:'string',enum:['todo','in_progress','waiting_human','blocked','done','cancelled','all']},project_id:id,environment_id:id,include_closed:{type:'boolean'},limit:{type:'integer',minimum:1,maximum:200}})},
  {name:'task_get',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'task.get',description:'Inspect one tracked cross-workspace goal/task with live status.',
    schema:object({task_id:id},['task_id'])},
  {name:'task_create',mode:'orchestrator',annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},method:'task.create',description:'Create a persistent cross-workspace personal goal/task on the Resident Assistant Goal Board (zero secrets).',
    schema:object({title:{type:'string',minLength:1,maxLength:200},notes:{type:'string',maxLength:2000},status:{type:'string',enum:['todo','in_progress','waiting_human','blocked','done','cancelled']},priority:{type:'string',enum:['high','normal','low']},project_id:id,environment_id:id,session_id:id,workflow_run_id:id,run_id:id,pr_binding_id:id,next_step:{type:'string',maxLength:400},progress_note:{type:'string',maxLength:1200},due_at:{type:'string',maxLength:64}},['title'])},
  {name:'task_update',mode:'orchestrator',annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},method:'task.update',description:'Update status, progress_note, next_step, priority, or linked workspace/session/workflow/PR on a tracked goal/task.',
    schema:object({task_id:id,title:{type:'string',minLength:1,maxLength:200},notes:{type:'string',maxLength:2000},status:{type:'string',enum:['todo','in_progress','waiting_human','blocked','done','cancelled']},priority:{type:'string',enum:['high','normal','low']},project_id:id,environment_id:id,session_id:id,workflow_run_id:id,run_id:id,pr_binding_id:id,next_step:{type:'string',maxLength:400},progress_note:{type:'string',maxLength:1200},due_at:{type:'string',maxLength:64}},['task_id'])},
  {name:'assistant_briefing',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'assistant.briefing.get',description:'Read the unified Layer 1 Personal Assistant briefing (open goals, open triage items, sleeping checkpoints, pending memory drafts, and counts).',
    schema:object({project_id:id,task_limit:{type:'integer',minimum:1,maximum:30},triage_limit:{type:'integer',minimum:1,maximum:25}})},
  {name:'triage_status',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'triage.status',description:'Inspect Layer 1 studio-triage auxiliary model routing health and fallback status.',
    schema:object({})},
  {name:'triage_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'triage.list',description:'List read-only triaged external events (PR/CI/Webhook/Run summaries).',
    schema:object({project_id:id,state:{type:'string',enum:['open','dismissed','promoted','all']},priority:{type:'string',enum:['urgent','action','info','noise']},limit:{type:'integer',minimum:1,maximum:200}})},
  {name:'triage_resolve',mode:'orchestrator',annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},method:'triage.resolve',description:'Mark a triaged external event item as dismissed or promoted.',
    schema:object({triage_id:id,state:{type:'string',enum:['dismissed','promoted']}},['triage_id'])},
  {name:'triage_digest',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'triage.digest',description:'Read I17-redacted Morning & Attention Digest compressing open triage items and sleeping checkpoints.',
    schema:object({project_id:id,max_items:{type:'integer',minimum:1,maximum:25}})},
  {name:'checkpoint_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'checkpoint.list',description:'List zero-process overnight human checkpoints awaiting review.',
    schema:object({project_id:id,state:{type:'string',enum:['sleeping_awaiting_human','resumed','cancelled','expired','all']},limit:{type:'integer',minimum:1,maximum:200}})},
  {name:'checkpoint_park',mode:'orchestrator',annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},method:'checkpoint.park',description:'Park a zero-process overnight human checkpoint (sleeping_awaiting_human) releasing live processes and concurrency slots.',
    schema:object({project_id:id,environment_id:id,source_run_id:id,git_ref:{type:'string',maxLength:200},expected_head_sha:{type:'string',maxLength:64},native_session_id:id,title:{type:'string',minLength:1,maxLength:200},summary:{type:'string',minLength:1,maxLength:1000},resume_prompt:{type:'string',maxLength:4000},ttl_hours:{type:'integer',minimum:1,maximum:168}},['title','summary'])},
  {name:'playbook_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'playbook.list',description:'List declarative zero-eval Layer 2 Playbook packs (including built-in default-general).',
    schema:object({})},
  {name:'playbook_get',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'playbook.get',description:'Read one declarative Layer 2 Playbook specification (roles, stages, constraints).',
    schema:object({playbook_id:id},['playbook_id'])},
  {name:'workflow_list',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'workflow.list',description:'List detached async Layer 2 WorkflowRuns and their stage states.',
    schema:object({project_id:id,status:{type:'string',enum:['queued','running','sleeping_awaiting_human','completed','failed','cancelled','all']},limit:{type:'integer',minimum:1,maximum:200}})},
  {name:'workflow_get',mode:'orchestrator',annotations:{readOnlyHint:true,openWorldHint:false},method:'workflow.get',description:'Inspect one detached Layer 2 WorkflowRun with all stage executions and verdicts.',
    schema:object({workflow_run_id:id},['workflow_run_id'])},
  {name:'workflow_start',mode:'orchestrator',annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},method:'workflow.start',description:'Start a detached async persistent Layer 2 WorkflowRun from a declarative Playbook; returns workflow_run_id immediately.',
    schema:object({op_id:id,playbook_id:id,project_id:id,environment_id:id,task_id:id,goal:{type:'string',minLength:1,maxLength:4000},inputs:{type:'object'}},['goal'])},
  {name:'workflow_cancel',mode:'orchestrator',confirmRequired:true,annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:false},method:'workflow.cancel',description:'Cancel a running or sleeping Layer 2 WorkflowRun and interrupt active child runs. Requires confirm: true.',
    schema:object({workflow_run_id:id,confirm:{type:'boolean'}},['workflow_run_id','confirm']),map:stripConfirm},
]);

const ANNOTATIONS={
  read:{readOnlyHint:true,openWorldHint:false},
  write:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},
  destructive:{readOnlyHint:false,destructiveHint:true,openWorldHint:false},
  orchestrator:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},
};

const MULTILINE_FIELDS=new Set(['goal','prompt','initial_prompt','text','value','message','summary','resume_prompt','notes','next_step','progress_note']);

function matchesRule(rule,value,fieldName='') {
  if(Array.isArray(rule.oneOf)) return rule.oneOf.some(sub=>matchesRule(sub,value,fieldName));
  if(rule.type==='null') return value===null;
  if(rule.type==='string') {
    if(typeof value!=='string' || value.length<(rule.minLength ?? 0) || value.length>(rule.maxLength ?? Infinity)) return false;
    if(value.includes('\0')) return false;
    if(MULTILINE_FIELDS.has(fieldName)) {
      if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) return false;
    } else if((rule.maxLength ?? 0)<=4096 && /[\u0000-\u001f]/.test(value)) return false;
    if(Array.isArray(rule.enum) && !rule.enum.includes(value)) return false;
    if(typeof rule.pattern==='string' && !new RegExp(rule.pattern).test(value)) return false;
    return true;
  }
  if(rule.type==='boolean') return typeof value==='boolean';
  if(rule.type==='integer') return Number.isSafeInteger(value) && value>=(rule.minimum ?? -Infinity) && value<=(rule.maximum ?? Infinity);
  if(rule.type==='array') {
    if(!Array.isArray(value) || value.length<(rule.minItems ?? 0) || value.length>(rule.maxItems ?? Infinity)) return false;
    const itemRule=rule.items && typeof rule.items==='object' ? rule.items : {type:'string',maxLength:200};
    return value.every(item=>matchesRule({maxLength:200,...itemRule},item));
  }
  if(rule.type==='object') {
    if(value===null || typeof value!=='object' || Array.isArray(value)) return false;
    if(rule.additionalProperties && typeof rule.additionalProperties==='object') {
      return Object.entries(value).every(([k,v])=>k.length<=200 && !/[\u0000-\u001f]/.test(k) && matchesRule(rule.additionalProperties,v));
    }
    return true;
  }
  return false;
}

function validate(schema,args) {
  if(args===null || typeof args!=='object' || Array.isArray(args)) return 'the arguments must be an object';
  for(const key of Object.keys(args)) if(!Object.hasOwn(schema.properties,key)) return `unknown argument: ${key.slice(0,60)}`;
  for(const key of schema.required) if(!Object.hasOwn(args,key)) return `missing argument: ${key}`;
  for(const [key,value] of Object.entries(args)) {
    if(!matchesRule(schema.properties[key],value,key)) return `invalid argument: ${key}`;
  }
  return undefined;
}

/** Whether a tool is offered under the given permissions (#74: --allow-orchestrator implies --allow-write). */
export const offered=(tool,{allowWrite,allowDestructive,allowOrchestrator=false})=>tool.mode==='read'
  || (tool.mode==='write' && (allowWrite || allowDestructive || allowOrchestrator))
  || (tool.mode==='destructive' && allowDestructive)
  || (tool.mode==='orchestrator' && allowOrchestrator);

/**
 * @param options.call (method, payload, {signal}) => value, the RPC
 * @param options.allowWrite/allowDestructive/allowOrchestrator/allowApprove which tools & commands are offered
 */
export function createServer({call,allowWrite=false,allowDestructive=false,allowOrchestrator=false,allowApprove=false,version='0.5.0'}) {
  const permissions={allowWrite,allowDestructive,allowOrchestrator};
  const catalog=allowOrchestrator?[...TOOLS,...ORCHESTRATOR_TOOLS]:TOOLS;
  const tools=catalog.filter(tool=>offered(tool,permissions));
  const byName=new Map(tools.map(tool=>[tool.name,tool]));
  const inflight=new Map();
  let initialized=false;
  const reply=(id,result)=>({jsonrpc:'2.0',id,result});
  const failure=(id,code,message)=>({jsonrpc:'2.0',id:id ?? null,error:{code,message}});
  const textResult=(text,isError)=>({content:[{type:'text',text:text.length>MAX_TEXT?`${text.slice(0,MAX_TEXT)}\n[truncated: the answer was longer than ${MAX_TEXT} characters]`:text}],isError});

  async function callTool(params,signal) {
    const tool=byName.get(params?.name);
    if(!tool) return textResult(`tool-not-available: ${String(params?.name).slice(0,80)} is not offered by this server`,true);
    const args=params.arguments ?? {};
    const problem=validate(tool.schema,args);
    if(problem) {
      return textResult(`invalid-arguments: ${problem}`,true);
    }
    // #74 (I5/K6): gate approval decisions behind dedicated --allow-approve and require confirm: true on high-impact orchestrator operations.
    if(tool.name==='agent_control' && args.command==='approve' && !allowApprove) {
      return textResult('approval-not-allowed: agent_control approve requires starting the MCP server with --allow-approve',true);
    }
    const needsConfirm=tool.mode==='destructive' || tool.confirmRequired===true || (tool.name==='agent_control' && (args.command==='approve' || args.command==='interrupt'));
    if(needsConfirm && args.confirm!==true) {
      return textResult(`confirmation-required: ${tool.name}${tool.name==='agent_control'?` (${args.command})`:''} has high impact or cannot be undone; call it again with confirm: true once the person asking has agreed`,true);
    }
    const payload=tool.map?tool.map(args):args;
    try {
      return textResult(JSON.stringify(await call(tool.method,payload,{signal}),null,2),false);
    } catch(error) {
      return textResult(`${error?.code ?? 'error'}: ${error?.message ?? error}`,true);
    }
  }

  /** One JSON-RPC message in, its response (or undefined for a notification) out. */
  async function handle(message) {
    if(message===null || typeof message!=='object' || Array.isArray(message) || message.jsonrpc!=='2.0' || typeof message.method!=='string') return failure(message?.id,-32600,'invalid request');
    const {id,method,params}=message,notification=!Object.hasOwn(message,'id');
    if(notification) {
      if(method==='notifications/cancelled') inflight.get(params?.requestId)?.abort();
      return undefined;
    }
    switch(method) {
      case 'initialize': {
        initialized=true;
        const asked=params?.protocolVersion;
        return reply(id,{protocolVersion:PROTOCOL_VERSIONS.includes(asked)?asked:PROTOCOL_VERSIONS[0],capabilities:{tools:{listChanged:false}},serverInfo:{name:'agent-studio',version},
          instructions:'Manage hosts and workspaces of Agent Studio. Credentials are never readable here. Removing things and high-impact orchestrator actions need confirm: true and the person\'s agreement.'});
      }
      case 'ping': return reply(id,{});
      case 'tools/list':
        if(!initialized) return failure(id,-32002,'initialize first');
        return reply(id,{tools:tools.map(tool=>({name:tool.name,description:tool.description,inputSchema:tool.schema,annotations:tool.annotations ?? ANNOTATIONS[tool.mode]}))});
      case 'tools/call': {
        if(!initialized) return failure(id,-32002,'initialize first');
        if(params===null || typeof params!=='object' || typeof params.name!=='string') return failure(id,-32602,'a tool name is required');
        if(inflight.has(id)) return failure(id,-32600,`duplicate active request id: ${String(id).slice(0,60)}`);
        const controller=new AbortController();
        inflight.set(id,controller);
        try {return reply(id,await callTool(params,controller.signal));}
        finally {if(inflight.get(id)===controller) inflight.delete(id);}
      }
      default: return failure(id,-32601,`method not found: ${method.slice(0,60)}`);
    }
  }
  return {handle,tools};
}

/** Serve newline-delimited JSON-RPC on streams until the input ends and every call is answered. */
export async function serveStdio({input,output,server}) {
  const pending=new Set();
  const send=value=>{if(value!==undefined) output.write(`${JSON.stringify(value)}\n`);};
  const reader=createInterface({input,crlfDelay:Infinity});
  reader.on('line',line=>{
    if(line.trim()==='') return;
    const work=(async()=>{
      let message;
      try {message=JSON.parse(line);} catch {send({jsonrpc:'2.0',id:null,error:{code:-32700,message:'parse error'}});return;}
      if(Array.isArray(message)) {
        const answers=(await Promise.all(message.map(item=>server.handle(item)))).filter(answer=>answer!==undefined);
        if(answers.length>0) send(answers);
      } else send(await server.handle(message));
    })().finally(()=>pending.delete(work));
    pending.add(work);
  });
  await new Promise(resolve=>reader.once('close',resolve));
  await Promise.all(pending);
}
