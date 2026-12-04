// An MCP server (stdio) over the same RPC the panel and the command line use.
//
// An agent that calls these tools acts with the owner's authority, so what is offered is
// deliberately a small part of the whole, chosen by what could go wrong if a model were
// talked into misusing it:
//
//   read          always available: status, hosts, workspaces, profiles (never credential
//                 values), a workspace's Git state and file listing;
//   write         with --allow-write: open or reconnect a workspace, refresh a host, set tags;
//   destructive   with --allow-destructive: remove a workspace or a host, and each such call
//                 must also carry `confirm: true`.
//
// Never offered here, whatever the flags: registering a host (it reaches any machine the SSH
// configuration can), anything about credentials or profile contents, uploads and downloads,
// and Git writes. The command line has the full surface; it needs a person at a terminal.
// Tools that are not allowed are not even listed. Every write made through here is audited
// by the server with its origin (`mcp`).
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

  {name:'workspace_create',mode:'write',method:'workspace.create',description:'Open an existing directory on a ready host as a workspace (host directory or Docker --network none sandbox).',schema:object({host_id:id,root:{type:'string',minLength:1,maxLength:4096},name:{type:'string',minLength:1,maxLength:100},kind:{type:'string',enum:['host','sandbox']},image:{type:'string',minLength:1,maxLength:500}},['host_id','root','name'])},
  {name:'workspace_reconnect',mode:'write',method:'workspace.reconnect',description:'Reconnect a workspace whose connection was lost.',schema:object({workspace_id:id},['workspace_id'])},
  {name:'host_refresh',mode:'write',method:'host.refresh',description:'Re-verify a host (identity, helper, tools).',schema:object({host_id:id},['host_id'])},
  {name:'host_set_tags',mode:'write',method:'host.tags',description:'Set exactly these tags on a host (an empty list clears them).',schema:object({host_id:id,tags:{type:'array',items:{type:'string'},maxItems:20}},['host_id','tags'])},

  {name:'workspace_remove',mode:'destructive',method:'workspace.remove',description:'Remove a workspace (its sessions stop working; files on the host are untouched). Requires confirm: true.',schema:object({workspace_id:id,confirm:{type:'boolean'}},['workspace_id','confirm']),map:a=>({workspace_id:a.workspace_id})},
  {name:'host_remove',mode:'destructive',method:'host.remove',description:'Remove a host that has no workspaces. Requires confirm: true.',schema:object({host_id:id,confirm:{type:'boolean'}},['host_id','confirm']),map:a=>({host_id:a.host_id})},
]);

const ANNOTATIONS={read:{readOnlyHint:true,openWorldHint:false},write:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},destructive:{readOnlyHint:false,destructiveHint:true,openWorldHint:false}};

function validate(schema,args) {
  if(args===null || typeof args!=='object' || Array.isArray(args)) return 'the arguments must be an object';
  for(const key of Object.keys(args)) if(!Object.hasOwn(schema.properties,key)) return `unknown argument: ${key.slice(0,60)}`;
  for(const key of schema.required) if(!Object.hasOwn(args,key)) return `missing argument: ${key}`;
  for(const [key,value] of Object.entries(args)) {
    const rule=schema.properties[key];
    const ok=rule.type==='string'?typeof value==='string' && value.length>=(rule.minLength ?? 0) && value.length<=(rule.maxLength ?? Infinity) && !/[\u0000-\u001f]/.test(value)
      :rule.type==='boolean'?typeof value==='boolean'
      :rule.type==='integer'?Number.isInteger(value) && value>=(rule.minimum ?? -Infinity) && value<=(rule.maximum ?? Infinity)
      :rule.type==='array'?Array.isArray(value) && value.length<=(rule.maxItems ?? Infinity) && value.every(item=>typeof item==='string' && item.length<=200 && !/[\u0000-\u001f]/.test(item))
      :false;
    if(!ok) return `invalid argument: ${key}`;
  }
  return undefined;
}

/** Whether a tool is offered under the given permissions. */
export const offered=(tool,{allowWrite,allowDestructive})=>tool.mode==='read' || (tool.mode==='write' && (allowWrite || allowDestructive)) || (tool.mode==='destructive' && allowDestructive);

/**
 * @param options.call (method, payload, {signal}) => value, the RPC
 * @param options.allowWrite/allowDestructive which tools are offered
 */
export function createServer({call,allowWrite=false,allowDestructive=false,version='0.5.0'}) {
  const permissions={allowWrite,allowDestructive};
  const tools=TOOLS.filter(tool=>offered(tool,permissions));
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
    if(problem) return textResult(`invalid-arguments: ${problem}`,true);
    if(tool.mode==='destructive' && args.confirm!==true) return textResult(`confirmation-required: ${tool.name} cannot be undone; call it again with confirm: true once the person asking has agreed`,true);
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
          instructions:'Manage hosts and workspaces of Agent Studio. Credentials are never readable here. Removing things needs confirm: true and the person\'s agreement.'});
      }
      case 'ping': return reply(id,{});
      case 'tools/list':
        if(!initialized) return failure(id,-32002,'initialize first');
        return reply(id,{tools:tools.map(tool=>({name:tool.name,description:tool.description,inputSchema:tool.schema,annotations:ANNOTATIONS[tool.mode]}))});
      case 'tools/call': {
        if(!initialized) return failure(id,-32002,'initialize first');
        if(params===null || typeof params!=='object' || typeof params.name!=='string') return failure(id,-32602,'a tool name is required');
        const controller=new AbortController();
        inflight.set(id,controller);
        try {return reply(id,await callTool(params,controller.signal));}
        finally {inflight.delete(id);}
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
