// One file upload, the half of the program that runs ON the host.
//
// The official SSH file system can write text but not bytes, so an upload is a
// short-lived program: central starts it with `node --input-type=module -e <this
// text> <spec>`, streams the file to its stdin, and reads back one JSON line per
// event on stdout: {"event":"ready"} once the destination checked out,
// then {"event":"done","size":N} or {"event":"error","code":...,"message":...}.
// Nothing is written to the destination until every byte has arrived and the
// size matches what was announced, so an interrupted upload leaves nothing.
//
// What it guarantees on the host, whatever the workspace contains:
//  - the destination directory, once symbolic links are resolved, lies inside
//    the workspace root (a link in the workspace cannot lead an upload out of it);
//  - the destination is a regular file or absent: never a directory, link or device;
//  - without `overwrite` an existing file is never replaced (an atomic link, not
//    check-then-write); with it the file is replaced atomically by rename;
//  - the destination directory is checked again just before the file is published, so a directory
//    swapped for a link while the data was in flight cannot redirect the result;
//  - the data goes to a hidden temporary file in the same directory, created
//    exclusively, and is removed on every failure, on cancellation and when the
//    connection goes away.
// It uses only node: built-ins and prints nothing but event lines on stdout.
import {closeSync,copyFileSync,constants,fchmodSync,fstatSync,fsyncSync,linkSync,lstatSync,openSync,realpathSync,renameSync,statSync,unlinkSync,writeSync} from 'node:fs';
import {dirname,join,sep} from 'node:path';
import {randomBytes} from 'node:crypto';

let spec;
try {spec=JSON.parse(process.argv[1]);} catch {spec=undefined;}

let fd,temporary,written=0,ended=false,finished=false;

function emit(event,code=0) {
  finished=true;
  process.stdout.write(`${JSON.stringify(event)}\n`,()=>process.exit(code));
}
function cleanup() {
  if(fd!==undefined) {try {closeSync(fd);} catch { /* already closed */ } fd=undefined;}
  if(temporary!==undefined) {try {unlinkSync(temporary);} catch { /* never created or already gone */ } temporary=undefined;}
}
function fail(code,message) {
  if(finished) return;
  cleanup();
  emit({event:'error',code,message},1);
}

const FAILURES={ENOENT:'directory-not-found',ENOTDIR:'not-a-directory',EISDIR:'not-a-file',EACCES:'permission-denied',EPERM:'permission-denied',ENOSPC:'no-space',EROFS:'read-only',EDQUOT:'no-space'};
const codeOf=error=>FAILURES[error?.code] ?? 'write-failed';

function begin() {
  if(spec===null || typeof spec!=='object' || typeof spec.root!=='string' || typeof spec.dir!=='string' || typeof spec.name!=='string'
    || !Number.isSafeInteger(spec.max) || !Number.isSafeInteger(spec.size) || spec.size<0 || typeof spec.overwrite!=='boolean') return fail('bad-request','malformed upload request');
  if(spec.size>spec.max) return fail('file-too-large',`larger than the ${spec.max} byte limit`);
  if(!/^[^/\0]{1,200}$/.test(spec.name) || spec.name==='.' || spec.name==='..') return fail('invalid-name','the file name is not usable');
  let rootReal,parentReal;
  try {
    rootReal=realpathSync(spec.root);
    parentReal=realpathSync(join(rootReal,spec.dir));
    if(!statSync(parentReal).isDirectory()) return fail('not-a-directory','the destination is not a directory');
  } catch(error) {return fail(codeOf(error),`cannot reach the destination directory (${error.code ?? error.message})`);}
  if(parentReal!==rootReal && !parentReal.startsWith(rootReal.endsWith(sep)?rootReal:rootReal+sep)) return fail('outside-workspace','the destination directory resolves outside the workspace');
  const destination=join(parentReal,spec.name);
  let existing;
  try {existing=lstatSync(destination);} catch(error) {if(error.code!=='ENOENT') return fail(codeOf(error),`cannot inspect the destination (${error.code})`);}
  if(existing!==undefined) {
    if(!existing.isFile()) return fail('not-a-file','the destination exists and is not a regular file');
    if(!spec.overwrite) return fail('file-exists','a file with this name already exists');
  }
  try {
    temporary=join(parentReal,`.${spec.name.slice(0,100)}.${randomBytes(6).toString('hex')}.upload`);
    fd=openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);
  } catch(error) {temporary=undefined;return fail(codeOf(error),`cannot create the temporary file (${error.code})`);}
  spec.destination=destination;spec.rootReal=rootReal;spec.parentReal=parentReal;spec.replace=existing!==undefined;spec.mode=existing!==undefined?(existing.mode & 0o777):0o644;
  process.stdout.write('{"event":"ready"}\n');
  process.stdin.on('data',receive);
  process.stdin.on('end',complete);
  process.stdin.on('close',()=>{if(!ended) {cleanup();process.exit(1);}});
  process.stdin.on('error',()=>{cleanup();process.exit(1);});
}

function receive(chunk) {
  if(finished) return;
  written+=chunk.length;
  if(written>spec.max || written>spec.size) {fail(written>spec.max?'file-too-large':'size-mismatch',written>spec.max?`larger than the ${spec.max} byte limit`:'more data arrived than was announced');return;}
  try {
    for(let at=0;at<chunk.length;) at+=writeSync(fd,chunk,at,chunk.length-at);
  } catch(error) {fail(codeOf(error),`cannot write the file (${error.code})`);}
}

function complete() {
  ended=true;
  if(finished) return;
  if(written!==spec.size) return fail('size-mismatch',`${written} bytes arrived, ${spec.size} were announced`);
  try {
    fchmodSync(fd,spec.mode);
    fsyncSync(fd);
    const size=fstatSync(fd).size;
    closeSync(fd);fd=undefined;
    if(size!==spec.size) return fail('size-mismatch','the file on the host has an unexpected size');
    // Not atomic with the publishing below (node has no openat), but it closes the realistic window: whatever was
    // swapped in while the data was being sent is found here.
    if(realpathSync(dirname(spec.destination))!==spec.parentReal || realpathSync(join(spec.rootReal,spec.dir))!==spec.parentReal) return fail('outside-workspace','the destination directory changed while the file was being sent');
    if(spec.replace || spec.overwrite) {
      let cur;
      try {cur=lstatSync(spec.destination);} catch(error) {if(error.code!=='ENOENT') throw error;}
      if(cur!==undefined && !cur.isFile()) return fail('not-a-file','the destination exists and is not a regular file');
      renameSync(temporary,spec.destination);temporary=undefined;
    } else {
      try {
        linkSync(temporary,spec.destination); // fails if anything appeared at the destination meanwhile
        unlinkSync(temporary);temporary=undefined;
      } catch(error) {
        if(error.code==='EEXIST') return fail('file-exists','a file with this name already exists');
        // A file system without hard links: copy exclusively instead (still never replaces anything).
        try {copyFileSync(temporary,spec.destination,constants.COPYFILE_EXCL);} catch(copyError) {return fail(copyError.code==='EEXIST'?'file-exists':codeOf(copyError),`cannot place the file (${copyError.code})`);}
        unlinkSync(temporary);temporary=undefined;
      }
    }
  } catch(error) {return fail(codeOf(error),`cannot place the file (${error.code})`);}
  emit({event:'done',size:written});
}

process.on('SIGTERM',()=>{cleanup();process.exit(1);});
process.on('SIGHUP',()=>{cleanup();process.exit(1);});
begin();
