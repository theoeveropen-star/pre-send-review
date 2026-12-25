import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createReview} from '../index.mjs';
import {textOnly} from '../examples/ways.mjs';
import {claudeCode} from '../examples/claude-code/index.mjs';
import {codex} from '../examples/codex/index.mjs';
import {agy} from '../examples/agy/index.mjs';

// A local CLI stand-in emits native events. Nothing here starts a provider, opens a session or needs a key.
function fixture(which) {
  const p=spawnSync(process.execPath,['-e',`
    const draft='灯塔是蓝色。', name='lamp', value='receipt-123', id='r1';
    const update = u => ({method:'session/update',params:{sessionId:'turn',update:u}});
    const chunk = text => update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
    const data = {
      claudeCode:{sessionId:'turn',events:[
        {type:'result',session_id:'somewhere',result:'wrong window'},
        {type:'assistant',session_id:'turn',message:{content:[{type:'tool_use',id,name,input:{}}]}},
        {type:'user',session_id:'turn',message:{content:[{type:'tool_result',tool_use_id:id,content:value}]}},
        {type:'result',session_id:'turn',subtype:'success',result:draft}]},
      codex:{threadId:'turn',turnId:'t',data:[{id:'other',status:'completed',items:[]},
        {id:'t',status:'completed',items:[
          {type:'mcpToolCall',id,status:'completed',tool:name,arguments:{},result:value},
          {type:'agentMessage',phase:'commentary',text:'intermediate'},
          {type:'agentMessage',phase:'final_answer',text:draft}]}]},
      agy:{sessionId:'turn',result:{stopReason:'end_turn'},updates:[
        update({sessionUpdate:'tool_call',toolCallId:id,title:name,rawInput:{}}),
        update({sessionUpdate:'tool_call_update',toolCallId:id,status:'completed',rawOutput:value}),
        update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'ignored'}}),
        chunk(draft.slice(0,2)),chunk(draft.slice(2))]}
    };
    console.log(JSON.stringify(data[process.argv[1]]));
  `,which],{timeout:3000,encoding:'utf8'});
  assert.equal(p.status,0);
  const input=JSON.parse(p.stdout);
  if (which==='codex') input.rpc=async (method,query) => {
    assert.equal(method,'thread/turns/list');
    assert.equal(query.threadId,'turn');
    assert.equal(query.itemsView,'full');
    return {data:input.data};
  };
  return input;
}

for (const [name, run] of Object.entries({claudeCode,codex,agy})) {
  const source=fixture(name);
  for (const scenario of ['fine','change','bad_revision','timeout','broken','cancel']) {
    test(name+' '+scenario, async () => {
      const stop=new AbortController(), notes=[], requests=[], inputs=[];
      const engine=createReview({askModel:async () => JSON.stringify({v:2,scope:'life',
        issues:scenario==='fine'?[]:[{s:'s0',k:'current_conflict',e:['u0'],q:''}]}),lookUp:async()=>[]});
      const review={check(turn){
        inputs.push(turn);
        if (scenario==='broken') throw Error('private failure');
        return engine.check(turn);
      }};
      const revise=textOnly(async (body, options) => {
        requests.push({body,options});
        if (scenario==='timeout') return new Promise(()=>{});
        if (scenario==='cancel') stop.abort();
        const message={content:'灯塔是绿色的。'};
        if (scenario==='bad_revision') message.tool_calls=[{id:'run-now'}];
        return {choices:[{message,finish_reason:'stop'}]};
      },'writer');
      const result=await run({...source,userMessage:'灯塔是绿色的',recent:[{role:'assistant',content:'上次看过。'}],
        review,revise,signal:stop.signal,receiptsComplete:true,note:r=>notes.push(r),timeoutMs:scenario==='timeout'?80:3000});
      assert.equal(inputs.length,1);
      assert.equal(inputs[0].reply,'灯塔是蓝色。');
      assert.deepEqual(inputs[0].tools,[{name:'lamp',arguments:{},result:'receipt-123',ok:true}]);
      assert.equal(inputs[0].receiptsComplete,true);
      assert.equal(requests.length,['fine','broken'].includes(scenario)?0:1);
      for (const {body,options} of requests) {
        assert.deepEqual(body.tools,[]);
        assert.equal(body.tool_choice,'none');
        assert.equal(body.store,false);
        assert.equal(options.maxRetries,0);
        assert.equal(body.messages.at(-2).content,'灯塔是蓝色。');
        if (['timeout','cancel'].includes(scenario)) assert.equal(options.signal.aborted,true);
      }
      assert.equal(notes.length,1);
      assert.doesNotMatch(JSON.stringify(notes),/灯塔|private|receipt-123/);
      const how={fine:'as_written',change:'revised',bad_revision:'revision_failed',timeout:'timeout',broken:'not_checked',cancel:'cancelled'};
      assert.equal(result.how,how[scenario]);
      if (scenario==='cancel') {
        assert.equal(result.next,null);
        assert.equal(result.text,null);
      } else {
        assert.equal(result.text,scenario==='change'?'灯塔是绿色的。':'灯塔是蓝色。');
        assert.equal(result.next.length,3);
        assert.deepEqual(result.next.at(-1),{role:'assistant',content:result.text});
        assert.doesNotMatch(JSON.stringify(result.next),/intermediate|ignored|private|wrong window|receipt-123/);
        if (scenario==='change') assert.doesNotMatch(JSON.stringify(result),/蓝色/);
      }
    });
  }
}
