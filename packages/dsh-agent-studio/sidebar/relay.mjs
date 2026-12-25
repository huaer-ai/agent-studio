// Answers the Sidebar gives itself for a session in a host workspace, handed on with the session's directory written the way the
// rest of the page writes it.
//
// The Sidebar's `changes.ops` reads the session's own log of tool calls; it touches no file, so nothing about it needs the host.
// What differs is how a path in that log is spelled. A model running inside dsh sees the session's directory (the anchor behind the
// workspace) and writes its paths under it, while the page — through this bridge — shows and compares the host's own paths. An open
// file reloads when the model changes it only if the two spellings meet, so the log's anchor paths are rewritten to host paths.

/** `text` with every place under `from` named under `to` instead. Only whole path segments count: `/a/notes` is not `/a/notes2`. */
export function rebaseText(text,from,to) {
  if(typeof from!=='string' || typeof to!=='string') return text;
  const root=from.replace(/\/+$/,''),target=to.replace(/\/+$/,'');
  if(root==='' || !text.includes(root)) return text;
  let out='',at=0;
  for(let hit=text.indexOf(root);hit!==-1;hit=text.indexOf(root,at)) {
    const before=hit===0?'':text[hit-1],after=text[hit+root.length] ?? '';
    const startsAPath=before==='' || !/[A-Za-z0-9_.\-/]/.test(before);   // not the tail of a longer path
    const endsAPath=after==='' || after==='/' || !/[A-Za-z0-9_.\-]/.test(after);
    out+=text.slice(at,hit)+(startsAPath && endsAPath?target:root);
    at=hit+root.length;
  }
  return out+text.slice(at);
}

/** A copy of `value` (JSON data) with every string rebased. Keys are left alone. */
export function rebase(value,from,to,depth=0) {
  if(typeof value==='string') return rebaseText(value,from,to);
  if(value===null || typeof value!=='object' || depth>64) return value;
  if(Array.isArray(value)) return value.map(item=>rebase(item,from,to,depth+1));
  const copy={};
  for(const [key,item] of Object.entries(value)) copy[key]=rebase(item,from,to,depth+1);
  return copy;
}

/** A response that keeps what the Sidebar's handler writes, so it can be changed before it goes out. `real` still hears the close. */
export function captureResponse(real) {
  const out={status:200,headers:{},chunks:[],ended:false,headersSent:false,
    writeHead(status,headers){out.status=status;out.headers={...headers};out.headersSent=true;},
    setHeader(name,value){out.headers[name]=value;},
    write(bytes){out.chunks.push(Buffer.from(bytes));return true;},
    end(bytes){if(bytes!==undefined) out.chunks.push(Buffer.from(bytes));out.ended=true;},
    // The Sidebar's handler listens for the client going away (it parks a request for up to 25 seconds); that is the real response's.
    once:(...args)=>real.once?.(...args),on:(...args)=>real.on?.(...args),off:(...args)=>real.off?.(...args),
    destroy:()=>real.destroy?.(),
    get body(){return Buffer.concat(out.chunks);}};
  return out;
}

/**
 * Let the Sidebar's own handler answer, then give the answer on with the events' paths in the host's terms.
 * @param target the Sidebar's `/sidebar/api` handler
 * @param req    the request, readable again
 * @param session `{anchor, workspace:{remote_root}}`
 */
export async function relayWithHostPaths(target,req,res,session) {
  const captured=captureResponse(res);
  await target(req,captured);
  if(!captured.ended) return;                         // the client went away first
  let body=captured.body;
  if(captured.status===200) {
    try {
      const parsed=JSON.parse(body.toString('utf8'));
      if(parsed?.ok===true && parsed.value && typeof parsed.value==='object') {
        if(Array.isArray(parsed.value.events)) {
          body=Buffer.from(JSON.stringify({...parsed,value:{...parsed.value,events:rebase(parsed.value.events,session.anchor,session.workspace.remote_root)}}));
        } else if(Array.isArray(parsed.value.rows)) {
          body=Buffer.from(JSON.stringify({...parsed,value:{...parsed.value,rows:rebase(parsed.value.rows,session.anchor,session.workspace.remote_root)}}));
        }
      }
    } catch { /* not an answer this knows how to read: it goes on as it was */ }
  }
  res.writeHead(captured.status,captured.headers);
  res.end(body);
}
