// The commands of the `agent-studio` program. Every one is one call (or a short loop of calls)
// of the plugin's RPC, the same methods the management panel uses: nothing here has a power the
// panel lacks. `io` supplies the outside world so the commands can be tested without a process:
//   call(method, payload)    the RPC
//   readText(path)           text of a file, or of stdin for '-'
//   readSecret()             a secret value (stdin, or a prompt that does not echo)
//   fileSize(path), readFileChunk(path, offset, length)    for uploads
//   writeFile(path, bytes), writeOut(bytes)               for downloads
//   note(text)               a line for the person at the terminal (standard error); optional
//   state                    the Agent Studio state directory (for the `state` commands, which work on files and need no dsh)
import {basename} from 'node:path';
import {randomUUID} from 'node:crypto';
import {isLoopbackHost} from '../hosts/bootstrap-script.mjs';
import {UsageError,commandKey,parseArgs} from './args.mjs';
import {ClientError} from './client.mjs';
import {StateError,backupState,restoreState,verifyBackup} from './state.mjs';
import {PHASE_B_COMMANDS} from './phase-b-commands.mjs';
import {THREE_LAYER_COMMANDS} from './three-layer-commands.mjs';

export const CHUNK=512*1024;
const need=(args,count,usage)=>{if(args.positional.length<count) throw new UsageError(`usage: agent-studio ${usage}`);};
const exact=(args,count,usage)=>{if(args.positional.length!==count) throw new UsageError(`usage: agent-studio ${usage}`);};
const destructive=(args,what)=>{if(args.options.yes!==true) throw new UsageError(`${what} cannot be undone: repeat the command with --yes`);};
const present=object=>Object.fromEntries(Object.entries(object).filter(([,value])=>value!==undefined));

async function readJson(io,file,what) {
  let text;
  try {text=await io.readText(file);} catch(error) {throw new UsageError(`cannot read ${file}: ${error.message}`);}
  try {return JSON.parse(text);} catch(error) {throw new UsageError(`${what} is not valid JSON: ${error.message}`);}
}

const requireState=io=>{if(!io.state) throw new UsageError('the state directory is needed: --state DIR or AGENT_STUDIO_ROOT');return io.state;};
/** Errors from the state files are reported the way the server's are: a code and a message. */
async function stateOf(io,work) {
  try {return await work();}
  catch(error) {throw error instanceof StateError?new ClientError(error.code,error.message):error;}
}

async function download(io,workspace_id,path,out) {
  const parts=[];let offset=0,version,size=0;
  for(;;) {
    const window=await io.call('file.download',{workspace_id,path,offset,length:CHUNK,...(version===undefined?{}:{version})});
    version=window.version;size=window.size;
    parts.push(Buffer.from(window.data,'base64'));offset+=window.length;
    if(window.eof) break;
  }
  const bytes=Buffer.concat(parts);
  if(out===undefined) {await io.writeOut(bytes);return undefined;}
  await io.writeFile(out,bytes);
  return {path,saved_to:out,size};
}

async function upload(io,workspace_id,file,{to,name,overwrite}) {
  const size=await io.fileSize(file);
  const begun=await io.call('file.upload.begin',{workspace_id,path:to ?? '',name:name ?? basename(file),size,overwrite:overwrite===true});
  try {
    for(let offset=0;offset<size;offset+=begun.chunk_bytes) {
      const bytes=await io.readFileChunk(file,offset,Math.min(begun.chunk_bytes,size-offset));
      await io.call('file.upload.chunk',{upload_id:begun.upload_id,offset,data:Buffer.from(bytes).toString('base64')});
    }
    const done=await io.call('file.upload.commit',{upload_id:begun.upload_id});
    return {name:name ?? basename(file),path:to ?? '',size:done.size};
  } catch(error) {
    await io.call('file.upload.abort',{upload_id:begun.upload_id}).catch(abortErr=>{io.note?.(`upload abort warning: ${abortErr?.message ?? abortErr}`);});
    throw error;
  }
}

function parseLastSeqArg(raw) {
  if(raw===undefined) return undefined;
  if(typeof raw!=='string' || !/^[0-9]+$/.test(raw)) {
    throw new UsageError('--last-seq must be a non-negative integer (0..9007199254740991)');
  }
  const n=Number(raw);
  if(!Number.isSafeInteger(n) || n<0) {
    throw new UsageError('--last-seq must be a non-negative integer (0..9007199254740991)');
  }
  return n;
}

function parsePositiveIntArg(raw,flag) {
  if(raw===undefined) return undefined;
  if(typeof raw!=='string' || !/^[1-9][0-9]*$/.test(raw)) {
    throw new UsageError(`${flag} must be a positive integer`);
  }
  const n=Number(raw);
  if(!Number.isSafeInteger(n) || n<1) {
    throw new UsageError(`${flag} must be a positive integer`);
  }
  return n;
}

/** command name → {usage, spec for the parser, run(args, io)} */
export const COMMANDS={
  'status':{usage:'status',run:(args,io)=>io.call('status',{})},

  'host list':{usage:'host list [--tag TAG]...',spec:{lists:['tag']},run:(args,io)=>io.call('host.list',args.options.tag?{tags:args.options.tag}:{})},
  'host select':{usage:'host select [--tag TAG]... [--require-docker]   (ready hosts carrying every tag, ranked by room to spare, with the numbers and the one chosen)',spec:{lists:['tag'],flags:['require-docker']},
    run:(args,io)=>io.call('host.select',present({tags:args.options.tag,require_docker:args.options['require-docker']===true?true:undefined}))},
  'host get':{usage:'host get HOST_ID',run:(args,io)=>{exact(args,1,'host get HOST_ID');return io.call('host.get',{host_id:args.positional[0]});}},
  'host register':{usage:'host register --name NAME --alias SSH_ALIAS [--tag TAG]... [--profile PROFILE_ID] [--node PATH] [--install-root PATH] [--claude PATH] [--codex PATH] [--agy PATH] [--opencode PATH]',
    spec:{values:['name','alias','profile','node','install-root','claude','codex','agy','opencode','source'],lists:['tag']},
    run:(args,io)=>{
      const o=args.options;
      if(!o.name || !o.alias) throw new UsageError('usage: agent-studio host register --name NAME --alias SSH_ALIAS [options]');
      const executables=present({claude:o.claude,codex:o.codex,agy:o.agy,opencode:o.opencode});
      return io.call('host.register',present({name:o.name,alias:o.alias,tags:o.tag,profile_id:o.profile,node:o.node,install_root:o['install-root'],source:o.source,executables:Object.keys(executables).length?executables:undefined}));
    }},
  'host bootstrap':{usage:'host bootstrap --name NAME [--alias SSH_ALIAS] [--tag TAG]... [--profile PROFILE_ID] [--origin URL [--allow-insecure]] [--replace-host]   (use reachable HTTPS; plaintext HTTP exposes tokens and profile secrets, trusted private networks only)',
    spec:{values:['name','alias','profile','origin'],lists:['tag'],flags:['allow-insecure','replace-host']},
    run:async(args,io)=>{
      const o=args.options;
      if(!o.name || args.positional.length) throw new UsageError(`usage: agent-studio ${COMMANDS['host bootstrap'].usage}`);
      const allow=o['allow-insecure']===true;
      const replaceHost=o['replace-host']===true;
      if((allow || o.origin!==undefined) && !o.origin?.trim()) throw new UsageError(allow?'supply an explicit --origin URL for --allow-insecure':'--origin needs a URL');
      if(allow) io.note?.('WARNING: --allow-insecure permits plaintext HTTP/WS. Host tokens and profile secrets can be intercepted. Only use a trusted private network.');
      const result=await io.call('host.bootstrap_token',present({name:o.name,alias:o.alias,tags:o.tag,profile_id:o.profile,origin:o.origin,allow_insecure:allow || undefined,replace_host:replaceHost || undefined}));
      const origin=result?.origin ?? o.origin;
      if(origin && URL.canParse(origin) && isLoopbackHost(new URL(origin).hostname)) {
        io.note?.('WARNING: loopback address. A remote host would connect to itself. Use --origin with a reachable HTTPS address of the central dsh.');
      }
      return result;
    }},
  'host refresh':{usage:'host refresh HOST_ID [--node PATH] [--install-root PATH]',spec:{values:['node','install-root']},
    run:(args,io)=>{exact(args,1,'host refresh HOST_ID');return io.call('host.refresh',present({host_id:args.positional[0],node:args.options.node,install_root:args.options['install-root']}));}},
  'host tags':{usage:'host tags HOST_ID [TAG]...   (sets exactly these tags; none clears them)',
    run:(args,io)=>{need(args,1,'host tags HOST_ID [TAG]...');return io.call('host.tags',{host_id:args.positional[0],tags:args.positional.slice(1)});}},
  'host remove':{usage:'host remove HOST_ID --yes',spec:{flags:['yes']},run:(args,io)=>{exact(args,1,'host remove HOST_ID --yes');destructive(args,'Removing a host');return io.call('host.remove',{host_id:args.positional[0]});}},
  'host browse':{usage:'host browse HOST_ID [PATH] [--hidden]',spec:{flags:['hidden']},
    run:(args,io)=>{need(args,1,'host browse HOST_ID [PATH] [--hidden]');return io.call('host.browse',present({host_id:args.positional[0],path:args.positional[1],hidden:args.options.hidden===true?true:undefined}));}},
  'host profile':{usage:'host profile HOST_ID PROFILE_ID|none',
    run:(args,io)=>{exact(args,2,'host profile HOST_ID PROFILE_ID|none');return io.call('host.profile',{host_id:args.positional[0],profile_id:args.positional[1]==='none'?null:args.positional[1]});}},

  'workspace list':{usage:'workspace list [--host HOST_ID] [--include-failed]',spec:{values:['host'],flags:['include-failed']},run:(args,io)=>io.call('workspace.list',present({host_id:args.options.host,include_failed:args.options['include-failed']}))},
  'workspace get':{usage:'workspace get WORKSPACE_ID',run:(args,io)=>{exact(args,1,'workspace get WORKSPACE_ID');return io.call('workspace.get',{workspace_id:args.positional[0]});}},
  'workspace create':{usage:'workspace create (--host HOST_ID | --tag TAG...) --root ABSOLUTE_PATH --name NAME [--kind host|sandbox] [--image IMAGE]   (with --tag, the ready host carrying every tag with the most room to spare is used, and said so)',
    spec:{values:['host','root','name','kind','image'],lists:['tag']},
    run:async(args,io)=>{
      const o=args.options;
      if((!o.host && !o.tag) || (o.host && o.tag) || !o.root || !o.name) throw new UsageError('usage: agent-studio workspace create (--host HOST_ID | --tag TAG...) --root ABSOLUTE_PATH --name NAME [--kind host|sandbox] [--image IMAGE]');
      let host_id=o.host;
      if(o.tag) {
        const selection=await io.call('host.select',present({tags:o.tag,require_docker:o.kind==='sandbox'?true:undefined}));
        if(selection.chosen===null) throw new ClientError('no-matching-host',`no host can take it: ${selection.reason}${selection.excluded.length?` (${selection.excluded.map(entry=>`${entry.name}: ${entry.reason}`).join(', ')})`:''}`);
        const chosen=selection.candidates[0];
        io.note?.(`selected host ${chosen.name} (room to spare ${chosen.score}, ${chosen.workspaces} workspace(s)) out of ${selection.candidates.length} candidate(s)`);
        host_id=chosen.host_id;
      }
      return io.call('workspace.create',present({host_id,root:o.root,name:o.name,kind:o.kind,image:o.image}));
    }},
  'workspace reconcile':{usage:'workspace reconcile [--host HOST_ID]',spec:{values:['host']},run:(args,io)=>{exact(args,0,'workspace reconcile [--host HOST_ID]');return io.call('workspace.reconcile',present({host_id:args.options.host}));}},
  'workspace reconnect':{usage:'workspace reconnect WORKSPACE_ID',run:(args,io)=>{exact(args,1,'workspace reconnect WORKSPACE_ID');return io.call('workspace.reconnect',{workspace_id:args.positional[0]});}},
  'workspace remove':{usage:'workspace remove WORKSPACE_ID --yes',spec:{flags:['yes']},run:(args,io)=>{exact(args,1,'workspace remove WORKSPACE_ID --yes');destructive(args,'Removing a workspace');return io.call('workspace.remove',{workspace_id:args.positional[0]});}},

  'profile list':{usage:'profile list',run:(args,io)=>io.call('profile.list',{})},
  'profile get':{usage:'profile get PROFILE_ID',
    run:(args,io)=>{
      exact(args,1,'profile get PROFILE_ID');
      return io.call('profile.get',{profile_id:args.positional[0]});
    }},
  'profile check':{usage:'profile check PROFILE_ID',run:(args,io)=>{exact(args,1,'profile check PROFILE_ID');return io.call('profile.check',{profile_id:args.positional[0]});}},
  'profile apply':{usage:'profile apply NAME --file FILE|-   (creates the profile or updates it in place when the content changed)',spec:{values:['file']},
    run:async(args,io)=>{exact(args,1,'profile apply NAME --file FILE|-');if(!args.options.file) throw new UsageError('--file is required');
      return io.call('profile.apply',{name:args.positional[0],content:await readJson(io,args.options.file,'the profile content')});}},
  'profile create':{usage:'profile create NAME --file FILE|-',spec:{values:['file']},
    run:async(args,io)=>{exact(args,1,'profile create NAME --file FILE|-');if(!args.options.file) throw new UsageError('--file is required');
      return io.call('profile.create',{name:args.positional[0],content:await readJson(io,args.options.file,'the profile content')});}},
  'profile update':{usage:'profile update PROFILE_ID --file FILE|-',spec:{values:['file']},
    run:async(args,io)=>{exact(args,1,'profile update PROFILE_ID --file FILE|-');if(!args.options.file) throw new UsageError('--file is required');
      return io.call('profile.update',{profile_id:args.positional[0],content:await readJson(io,args.options.file,'the profile content')});}},
  // A declarative document of profiles: names and contents (references to credentials, never values), applicable anywhere.
  'profile export':{usage:'profile export [PROFILE_ID]... [--out FILE]   (all profiles, or those named; to standard output without --out)',spec:{values:['out']},
    run:async(args,io)=>{
      const document=await io.call('profile.export',args.positional.length?{profile_ids:args.positional}:{});
      if(args.options.out===undefined) return document;
      await io.writeFile(args.options.out,`${JSON.stringify(document,null,2)}\n`);
      return {saved_to:args.options.out,profiles:document.profiles.length};
    }},
  'profile import':{usage:'profile import --file FILE|- [--dry-run]   (creates, updates or leaves each profile by name; all or nothing; --dry-run only says what it would do)',spec:{values:['file'],flags:['dry-run']},
    run:async(args,io)=>{
      exact(args,0,'profile import --file FILE|- [--dry-run]');
      if(!args.options.file) throw new UsageError('--file is required');
      return io.call('profile.import',{document:await readJson(io,args.options.file,'the profile document'),dry_run:args.options['dry-run']===true});
    }},
  'profile remove':{usage:'profile remove PROFILE_ID --yes',spec:{flags:['yes']},run:(args,io)=>{exact(args,1,'profile remove PROFILE_ID --yes');destructive(args,'Removing a profile');return io.call('profile.remove',{profile_id:args.positional[0]});}},

  'credential describe':{usage:'credential describe REF...',run:(args,io)=>{need(args,1,'credential describe REF...');return io.call('credential.describe',{refs:args.positional});}},
  // The value comes from stdin (or a prompt that does not echo), never from the command line, where `ps` and shell history would keep it.
  'credential set':{usage:'credential set REF   (the value is read from standard input, or asked for without echo)',
    run:async(args,io)=>{exact(args,1,'credential set REF');return io.call('credential.set',{ref:args.positional[0],value:await io.readSecret()});}},
  'credential unset':{usage:'credential unset REF --yes',spec:{flags:['yes']},run:(args,io)=>{exact(args,1,'credential unset REF --yes');destructive(args,'Clearing a credential');return io.call('credential.unset',{ref:args.positional[0]});}},

  // Agent Studio's own state, as files: no dsh needs to run (and a restore refuses while one does).
  'state backup':{usage:'state backup --out DIRECTORY   (a consistent snapshot of the database with a manifest; safe while dsh runs)',spec:{values:['out']},
    run:(args,io)=>{exact(args,0,'state backup --out DIRECTORY');if(!args.options.out) throw new UsageError('--out DIRECTORY is required');return stateOf(io,()=>backupState({state:requireState(io),out:args.options.out}));}},
  'state verify':{usage:'state verify DIRECTORY   (checks a backup: manifest, checksum, integrity, schema version; changes nothing)',
    run:(args,io)=>{exact(args,1,'state verify DIRECTORY');return stateOf(io,()=>{const {manifest,rows,incompatible_profiles}=verifyBackup(args.positional[0]);return {ok:true,schema_version:manifest.schema_version,created_at:manifest.created_at,plugin_version:manifest.plugin_version,rows,...(incompatible_profiles?.length?{incompatible_profiles}:{})};});}},
  'state restore':{usage:'state restore --from DIRECTORY --yes   (replaces the state; the old one is moved aside, never deleted; dsh must be stopped)',spec:{values:['from'],flags:['yes']},
    run:(args,io)=>{exact(args,0,'state restore --from DIRECTORY --yes');if(!args.options.from) throw new UsageError('--from DIRECTORY is required');if(args.options.yes!==true) throw new UsageError('restoring replaces the current state (it is moved aside, not deleted): repeat the command with --yes');return stateOf(io,()=>restoreState({from:args.options.from,state:requireState(io)}));}},

  'git status':{usage:'git status WORKSPACE_ID',run:(args,io)=>{exact(args,1,'git status WORKSPACE_ID');return io.call('git.status',{workspace_id:args.positional[0]});}},
  'git log':{usage:'git log WORKSPACE_ID [--limit N]',spec:{values:['limit']},
    run:(args,io)=>{exact(args,1,'git log WORKSPACE_ID [--limit N]');return io.call('git.log',present({workspace_id:args.positional[0],limit:parsePositiveIntArg(args.options.limit,'--limit')}));}},
  'git branches':{usage:'git branches WORKSPACE_ID',run:(args,io)=>{exact(args,1,'git branches WORKSPACE_ID');return io.call('git.branches',{workspace_id:args.positional[0]});}},
  'git diff':{usage:'git diff WORKSPACE_ID PATH [--staged] [--untracked]',spec:{flags:['staged','untracked']},
    run:(args,io)=>{exact(args,2,'git diff WORKSPACE_ID PATH [--staged] [--untracked]');return io.call('git.diff',{workspace_id:args.positional[0],path:args.positional[1],staged:args.options.staged===true,untracked:args.options.untracked===true});}},

  'files list':{usage:'files list WORKSPACE_ID [PATH]',run:(args,io)=>{need(args,1,'files list WORKSPACE_ID [PATH]');return io.call('file.list',present({workspace_id:args.positional[0],path:args.positional[1]}));}},
  'files download':{usage:'files download WORKSPACE_ID PATH [--out FILE]   (without --out the bytes go to standard output)',spec:{values:['out']},
    run:(args,io)=>{exact(args,2,'files download WORKSPACE_ID PATH [--out FILE]');return download(io,args.positional[0],args.positional[1],args.options.out);}},
  'files upload':{usage:'files upload WORKSPACE_ID FILE [--to DIRECTORY] [--name NAME] [--overwrite]',spec:{values:['to','name'],flags:['overwrite']},
    run:(args,io)=>{exact(args,2,'files upload WORKSPACE_ID FILE [--to DIRECTORY] [--name NAME] [--overwrite]');return upload(io,args.positional[0],args.positional[1],args.options);}},

  'daemon info':{usage:'daemon info HOST_ID',run:(args,io)=>{exact(args,1,'daemon info HOST_ID');return io.call('daemon.info',{host_id:args.positional[0]});}},
  'daemon sync':{usage:'daemon sync HOST_ID',run:(args,io)=>{exact(args,1,'daemon sync HOST_ID');return io.call('daemon.sync_profile',{host_id:args.positional[0]});}},
  'egress status':{usage:'egress status HOST_ID',run:(args,io)=>{exact(args,1,'egress status HOST_ID');return io.call('egress.status',{host_id:args.positional[0]});}},
  'sandbox list':{usage:'sandbox list HOST_ID',run:(args,io)=>{exact(args,1,'sandbox list HOST_ID');return io.call('sandbox.list',{host_id:args.positional[0]});}},
  'sandbox inspect':{usage:'sandbox inspect HOST_ID CONTAINER_ID',run:(args,io)=>{exact(args,2,'sandbox inspect HOST_ID CONTAINER_ID');return io.call('sandbox.inspect',{host_id:args.positional[0],container_id:args.positional[1]});}},

  'agent list':{usage:'agent list [--env ENVIRONMENT_ID] [--session SESSION_ID]',spec:{values:['env','session']},
    run:(args,io)=>io.call('agent.list',present({environment_id:args.options.env,session_id:args.options.session}))},
  'agent get':{usage:'agent get RUN_ID',run:(args,io)=>{exact(args,1,'agent get RUN_ID');return io.call('agent.get',{run_id:args.positional[0]});}},
  'agent dispatch':{usage:'agent dispatch --env ENVIRONMENT_ID --session SESSION_ID --backend BACKEND [--model MODEL] [--effort EFFORT] [--prompt TEXT] [--op-id ID]',
    spec:{values:['env','session','backend','model','effort','prompt','op-id','native-session']},
    run:(args,io)=>{
      const o=args.options;
      if(!o.env || !o.session || !o.backend || args.positional.length) throw new UsageError(`usage: agent-studio ${COMMANDS['agent dispatch'].usage}`);
      return io.call('agent.dispatch',present({
        op_id:o['op-id'] ?? `cli-${randomUUID()}`,environment_id:o.env,session_id:o.session,backend:o.backend,
        model:o.model,reasoning_effort:o.effort,prompt:o.prompt,native_session_id:o['native-session'],
      }));
    }},
  'agent control':{usage:'agent control RUN_ID --command attach|input|approve|interrupt [--last-seq N] [--text TEXT] [--approval-id ID] [--decision allow|deny] [--reason TEXT] [--force]',
    spec:{values:['command','last-seq','text','approval-id','decision','reason','op-id'],flags:['eof','force']},
    run:(args,io)=>{
      exact(args,1,'agent control RUN_ID --command attach|input|approve|interrupt [options]');
      const o=args.options;
      if(!o.command) throw new UsageError('--command is required');
      return io.call('agent.control',present({
        op_id:o['op-id'] ?? `cli-${randomUUID()}`,run_id:args.positional[0],command:o.command,
        last_seq:parseLastSeqArg(o['last-seq']),
        text:o.text,eof:o.eof===true?true:undefined,approval_id:o['approval-id'],decision:o.decision,reason:o.reason,force:o.force===true?true:undefined,
      }));
    }},
  'session switch-model':{usage:'session switch-model SESSION_ID --backend BACKEND --model MODEL [--effort EFFORT] [--expected-run-id RUN_ID]',
    spec:{values:['backend','model','effort','expected-run-id']},
    run:(args,io)=>{
      exact(args,1,'session switch-model SESSION_ID --backend BACKEND --model MODEL [--effort EFFORT] [--expected-run-id RUN_ID]');
      const o=args.options;
      if(!o.backend || !o.model) throw new UsageError('--backend and --model are required');
      return io.call('session.switch_model',present({session_id:args.positional[0],backend:o.backend,model:o.model,reasoning_effort:o.effort,expected_run_id:o['expected-run-id']}));
    }},

  ...PHASE_B_COMMANDS,
  ...THREE_LAYER_COMMANDS,

  // Any method of the RPC, for what has no command of its own.
  'rpc':{usage:'rpc METHOD [JSON|-]',
    run:async(args,io)=>{
      need(args,1,'rpc METHOD [JSON|-]');
      const raw=args.positional[1];
      let payload={};
      if(raw!==undefined) {
        const text=raw==='-'?await io.readText('-'):raw;
        try {payload=JSON.parse(text);} catch(error) {throw new UsageError(`the payload is not valid JSON: ${error.message}`);}
      }
      return io.call(args.positional[0],payload);
    }},
};

export const USAGE=`agent-studio — manage hosts, workspaces and environment profiles of a running dsh with the Agent Studio plugin.

usage: agent-studio [--state DIR] [--format table|json] <command> [arguments]

  --state DIR           default: $AGENT_STUDIO_ROOT, otherwise an existing private ~/.agent-studio/state
  --format table|json   tables for terminal summaries; JSON for pipes and detailed results
  --json                shorthand for --format json; rpc and profile export always use JSON

HOST_ID and PROFILE_ID also accept exact names. WORKSPACE_ID and ENVIRONMENT_ID
accept a unique workspace name or HOST:/absolute/path. Full IDs take precedence.
In host profile, none clears the binding; use an ID for a profile named none.
Examples:
  agent-studio host profile lab claude
  agent-studio workspace get lab:/srv/app
  agent-studio host list --json

commands (destructive commands need --yes):
${Object.values(COMMANDS).map(command=>`  ${command.usage}`).join('\n')}
  mcp [--allow-write] [--allow-destructive] [--allow-orchestrator] [--allow-approve]   run an MCP server on standard input and output

exit status: 0 done, 1 refused or failed (the reason goes to standard error), 2 wrong usage, 3 dsh could not be reached.`;

/** Run one command line (without the program name and global options). */
export async function execute(argv,io) {
  const first=argv[0],second=argv[1];
  const key=commandKey(argv,COMMANDS);
  if(key===undefined) throw new UsageError(first===undefined?'a command is required':`unknown command: ${[first,second].filter(item=>item!==undefined && !item.startsWith('--')).join(' ')}`);
  const command=COMMANDS[key];
  const args=parseArgs(argv.slice(key.includes(' ')?2:1),command.spec);
  return command.run(args,io);
}
