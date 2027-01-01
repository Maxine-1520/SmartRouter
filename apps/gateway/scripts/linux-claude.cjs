'use strict';
// Local Messages fixture inside the offline Linux guest. Only the final tool request
// has high input usage. The real CLI decides if it should generate a summary.
const assert = require('node:assert/strict');
const http = require('node:http');
const {randomUUID} = require('node:crypto');
const model = 'claude-sonnet-4-6';

function reply(req, res, test) {
  const data = [];
  req.on('data', d => data.push(d));
  req.on('end', async () => {
    const raw = Buffer.concat(data).toString('utf8');
    const path = req.url.split('?')[0];
    if (path === '/v1/messages/count_tokens') {
      res.writeHead(200, {'content-type':'application/json'});
      return res.end('{"input_tokens":200}');
    }
    if (path !== '/v1/messages') { res.writeHead(404); return res.end('{}'); }
    const body = JSON.parse(raw);
    const main = body.model === model && raw.includes('SR_CLAUDE_');
    const tool = main && body.stream && test.read && raw.includes(test.read);
    const count = tool ? 112000 : 600;
    if (main) test.requests++;
    if (tool) test.read = null;
    if (main && raw.includes('SR_USER_58001')) test.content = true;
    const message = {id:'msg_'+randomUUID(),type:'message',role:'assistant',model:body.model,content:[],
      stop_reason:null,stop_sequence:null,usage:{input_tokens:count,output_tokens:1,
        cache_creation_input_tokens:0,cache_read_input_tokens:0}};
    const answer = body.messages.length > 7 ? '<summary>SR_CLAUDE_OK</summary>' : 'SR_CLAUDE_OK';
    if (!body.stream) {
      res.writeHead(200,{'content-type':'application/json'});
      return res.end(JSON.stringify({...message,content:[{type:'text',text:answer}],stop_reason:'end_turn'}));
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send = (type, fields) => res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n');
    send('message_start',{message});
    if (tool) {
      const name = body.tools.find(t => /^read$/i.test(t.name))?.name;
      assert(name);
      send('content_block_start',{index:0,content_block:{type:'tool_use',name,id:'toolu_sr',input:{}}});
      send('content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify({
        file_path:test.path+'/uid-check.txt'})}});
    } else {
      send('content_block_start',{index:0,content_block:{type:'text',text:''}});
      for(const text of [answer.slice(0,5),answer.slice(5)]) {
        send('content_block_delta',{index:0,delta:{type:'text_delta',text}});
        if (main && test.streamGate) await test.streamGate;
      }
    }
    send('content_block_stop',{index:0});
    send('message_delta',{delta:{stop_reason:tool?'tool_use':'end_turn',stop_sequence:null},
      usage:tool?{input_tokens:count,output_tokens:29}:{output_tokens:6}});
    send('message_stop',{});
    res.end();
  });
}

module.exports = async function verifyClaude({a1,a2,pa,pa2,api,admin,ready,connect,wait,edit}) {
  const test = {requests:0};
  const server = http.createServer((req,res) => reply(req,res,test));
  await new Promise((ok,reject) => server.once('error',reject).listen(28891,'127.0.0.1',ok));
  try {
    const original = await admin({op:'context.get'});
    const rule = {engine:'claude',model};
    for (const key of [a1,a2]) await edit(key,{providers:['codex','claude'],policy:{
      ...key.policy,nativeOnly:false,native:true,codexWorkspaceOnly:true,host:false}});
    assert.equal((await ready(a1.userId)).execution.claudeCompact,true);
    const {revision} = await admin({op:'context.update',policy:{
      ...original,server:[...original.server,{...rule,defaultCompact:180000}],
      keys:{...original.keys,[a2.id]:[...original.keys[a2.id],{...rule,allowCompact:true}]}
    }});
    await ready(a1.userId);
    for (const [key,project,canCompact] of [[a1,pa,false],[a2,pa2,true]]) {
      const caps = await api(key,'context?engine=claude&model='+model);
      assert.equal(caps.revision,revision);
      assert.equal(caps.defaultCompact,180000);
      assert(caps.compactSupported && !caps.windowSupported && caps.canCompact === canCompact);
      const {sessionId} = await api(key,'sessions',{projectId:project.projectId,provider:'claude'});
      const peer = await connect(key);
      const before = test.requests;
      for (const invalid of [{modelContextWindow:120000},{modelAutoCompactTokenLimit:canCompact ? 99999 : 100000},
          {contextRevision:revision-1},{model:'claude-other'}]) {
        peer.run(sessionId,{model,...invalid},'SR_CLAUDE_DENIED');
        await peer.next(f=>f.code==='INVALID_OPTIONS');
      }
      assert.equal(test.requests,before);
      const selected = canCompact ? 100000 : 180000;
      test.content = false;
      test.path = project.path;
      for (let turn=0; turn<4; turn++) {
        const content = 'SR_CLAUDE_'+selected+'_TURN_'+turn;
        const change = turn===3 && canCompact;
        const options = {model,contextRevision:revision,...(change && {modelAutoCompactTokenLimit:selected}),
          srContext:{window:null,compact:change?180000:100000,model}};
        if (turn===3) test.read=content;
        const prior=test.requests;
        let release;
        if (!turn) test.streamGate = new Promise(resolve => { release = resolve; });
        peer.frames.length=0;
        peer.send({type:'chat.send',sessionId,clientMessageId:'lab-'+randomUUID(),content,options});
        const run = await peer.next(f=>f.kind==='cf_run_context');
        assert.equal(run.modelAutoCompactTokenLimit,change?100000:180000);
        assert.equal(run.modelContextWindow,undefined);
        if (!turn) {
          await peer.next(f=>f.kind==='stream_delta' && f.content==='SR_CL');
          assert(!peer.frames.some(f=>f.kind==='complete'));
          release();
          test.streamGate = undefined;
        }
        await peer.next(f=>f.kind==='complete');
        assert(test.requests>prior,JSON.stringify(peer.frames.slice(-6)).slice(-1200));
        await wait(async()=>!(await admin({op:'status'})).active);
        const history = await api(key,'sessions/'+sessionId+'/messages');
        assert(JSON.stringify(history.messages).includes('SR_CLAUDE_OK'), 'missing history at turn '+turn);
        console.log('Claude turn',selected,turn,'local main requests',test.requests-prior,'history',history.total);
      }
      peer.ws.close();
      assert.equal(test.read,null);
      assert(test.content);
      assert(JSON.stringify(await api(key,'sessions/'+sessionId+'/messages')).includes('SR_CLAUDE_OK'));
    }
    await admin({op:'context.update',policy:{...original,revision}});
    await ready(a1.userId);
    console.log('PASS Claude inherited and overridden compaction window on resume, model and permission checks');
  } finally {
    server.closeAllConnections();
    server.close();
  }
};
