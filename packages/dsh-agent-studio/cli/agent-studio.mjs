#!/usr/bin/env node
// The `agent-studio` command: the management surface of a running dsh with the Agent Studio
// plugin, from a terminal or a script, and an MCP server for agents (see ./mcp-server.mjs).
import {closeSync,fstatSync,openSync,readFileSync,readSync,writeFileSync} from 'node:fs';
import {stdin,stdout,stderr,exit} from 'node:process';
import {ClientError,connect} from './client.mjs';
import {UsageError} from './args.mjs';
import {USAGE,execute} from './commands.mjs';
import {createServer,serveStdio} from './mcp-server.mjs';

const VERSION='0.5.0';
const UNREACHABLE=new Set(['no-root','not-running','unreachable','login-failed','login-unreadable']);

/** `--state DIR` and the help and version flags may stand anywhere; the rest belongs to the command (`--root` is a workspace's own). */
function extractGlobals(argv) {
  const rest=[];let root=process.env.AGENT_STUDIO_ROOT,help=false,version=false;
  for(let at=0;at<argv.length;at++) {
    const item=argv[at];
    if(item==='--') {rest.push(...argv.slice(at));break;}
    if(item==='--state') {root=argv[++at];if(root===undefined) throw new UsageError('--state needs a value');}
    else if(item.startsWith('--state=')) root=item.slice(8);
    else if(item==='--help' || item==='-h') help=true;
    // `--version` prints the version only when it stands alone; `profile get ID --version 2` is the command's own.
    else if(item==='--version' && argv.length===1) version=true;
    else rest.push(item);
  }
  return {rest,root,help,version};
}

/** A secret from standard input, or typed at a terminal without being shown. */
function readSecret() {
  if(!stdin.isTTY) {
    const value=readFileSync(0,'utf8').replace(/\r?\n$/,'');
    if(value==='') throw new UsageError('no value on standard input');
    return Promise.resolve(value);
  }
  return new Promise((resolve,reject)=>{
    stderr.write('Value (not shown): ');
    stdin.setRawMode(true);stdin.resume();stdin.setEncoding('utf8');
    let value='';
    const finish=(error)=>{
      stdin.setRawMode(false);stdin.pause();stdin.removeListener('data',onData);stderr.write('\n');
      if(error) reject(error);else if(value==='') reject(new UsageError('no value entered'));else resolve(value);
    };
    const onData=chunk=>{
      for(const char of chunk) {
        if(char==='\r' || char==='\n' || char==='\u0004') return finish();
        if(char==='\u0003') return finish(new UsageError('cancelled'));
        if(char==='\u007f' || char==='\b') value=value.slice(0,-1);
        else if(char>=' ') value+=char;
      }
    };
    stdin.on('data',onData);
  });
}

function readFileChunk(path,offset,length) {
  const fd=openSync(path,'r');
  try {
    const buffer=Buffer.alloc(length);
    let filled=0;
    while(filled<length) {const n=readSync(fd,buffer,filled,length-filled,offset+filled);if(n===0) break;filled+=n;}
    return buffer.subarray(0,filled);
  } finally {closeSync(fd);}
}

async function runMcp(argv,root) {
  const flags={allowWrite:false,allowDestructive:false,allowOrchestrator:false,allowApprove:false};
  for(const item of argv) {
    if(item==='--allow-write') flags.allowWrite=true;
    else if(item==='--allow-destructive') flags.allowDestructive=true;
    else if(item==='--allow-orchestrator') flags.allowOrchestrator=true;
    else if(item==='--allow-approve') flags.allowApprove=true;
    else throw new UsageError(`unknown option for mcp: ${item}`);
  }
  // dsh may not be running yet when an agent's client starts this server: connect on the first call, and again when a session lapsed.
  let connection;
  const call=async(method,payload,options)=>{
    for(let attempt=0;;attempt++) {
      try {
        connection??=await connect({root,via:'mcp'});
        return await connection.call(method,payload,options);
      } catch(error) {
        if(error instanceof ClientError && (UNREACHABLE.has(error.code) || error.code==='http-401')) connection=undefined;
        if(attempt===0 && error instanceof ClientError && error.code==='http-401') continue;
        throw error;
      }
    }
  };
  await serveStdio({input:stdin,output:stdout,server:createServer({call,...flags,version:VERSION})});
}

async function main() {
  let globals;
  try {globals=extractGlobals(process.argv.slice(2));}
  catch(error) {stderr.write(`error: ${error.message}\n`);return 2;}
  if(globals.version) {stdout.write(`${VERSION}\n`);return 0;}
  if(globals.help || globals.rest.length===0) {(globals.help?stdout:stderr).write(`${USAGE}\n`);return globals.help?0:2;}
  try {
    if(globals.rest[0]==='mcp') {await runMcp(globals.rest.slice(1),globals.root);return 0;}
    // Connected on the first call, so a wrong command line is reported as such even when dsh is not running.
    let connection;
    const call=async(method,payload,options)=>{connection??=await connect({root:globals.root,via:'cli'});return connection.call(method,payload,options);};
    const io={call,state:globals.root,note:text=>stderr.write(`${text}\n`),
      readText:async path=>path==='-'?readFileSync(0,'utf8'):readFileSync(path,'utf8'),
      readSecret,
      fileSize:path=>fstatSize(path),
      readFileChunk:(path,offset,length)=>readFileChunk(path,offset,length),
      writeFile:(path,bytes)=>writeFileSync(path,bytes,{mode:0o600}),
      writeOut:bytes=>new Promise((resolve,reject)=>stdout.write(bytes,error=>error?reject(error):resolve()))};
    const value=await execute(globals.rest,io);
    if(value!==undefined) stdout.write(`${JSON.stringify(value,null,2)}\n`);
    return 0;
  } catch(error) {
    if(error instanceof UsageError) {stderr.write(`error: ${error.message}\n(agent-studio --help lists the commands)\n`);return 2;}
    if(error instanceof ClientError) {stderr.write(`error: ${error.code}: ${error.message}\n`);return UNREACHABLE.has(error.code)?3:1;}
    stderr.write(`error: ${error?.message ?? error}\n`);
    return 1;
  }
}

function fstatSize(path) {
  const fd=openSync(path,'r');
  try {return fstatSync(fd).size;} finally {closeSync(fd);}
}

exit(await main());
