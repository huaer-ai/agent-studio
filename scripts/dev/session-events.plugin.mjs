// Test-only plugin: lets a test append events to a real session's log — what a model's file tools leave there — because no
// offline model can run here. It does not run tools and writes nothing but the events it is given.
// POST /agent-studio-test/session-events  {sessionId, events:[{type, data, surfaceOp?}]}  (a `tool/result` needs surfaceOp:'append')
export const name='agent-studio-test-session-events';
export const inject=['webServer','sessions'];

export function apply(ctx) {
  ctx.effect(()=>ctx.webServer.register({kind:'exact',path:'/agent-studio-test/session-events',handler:async(req,res)=>{
    const reply=(status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
    try {
      if(req.method!=='POST') return reply(405,{ok:false});
      const chunks=[];for await(const chunk of req) chunks.push(chunk);
      const {sessionId,events}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const session=ctx.sessions.get(sessionId);
      if(session===undefined) return reply(404,{ok:false,error:'no such session'});
      for(const event of events) session.append(event.type,event.data,event.surfaceOp===undefined?undefined:{surfaceOp:event.surfaceOp});
      reply(200,{ok:true,appended:events.length});
    } catch(error) {reply(500,{ok:false,error:String(error?.message ?? error)});}
  }}),'agent-studio test: append session events');
}
