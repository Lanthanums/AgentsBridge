import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { testFilteredMcp } from './mcp-env-client.mjs';
const mode=process.env.FAKE_MODE||'normal';let session=process.env.FAKE_SESSION||'fake-session-001';
const loadSession = process.argv.includes('--fake-load-session');
const models = {currentModelId:'default', availableModels:[{modelId:'default',name:'Default'},{modelId:'alternate',name:'Alternate'}]};
const emit=m=>process.stdout.write(JSON.stringify(m)+'\n');
const reply=(id,result)=>emit({jsonrpc:'2.0',id,result});
const update=update=>emit({jsonrpc:'2.0',method:'session/update',params:{sessionId:mode==='mismatch'?'wrong-session':session,update}});
if (mode === "catalog") {
  const configOptions = [
    {
      id: "model",
      currentValue: "fixture-primary",
      options: [
        { value: "fixture-primary", name: "Fixture primary" },
        { value: "fixture-alternate", name: "Fixture alternate" },
        ...(process.cwd() === process.env.FAKE_CATALOG_ALTERNATE_WORKSPACE
          ? [{ value: "fixture-workspace-specific", name: "Fixture workspace specific" }]
          : []),
      ],
    },
    {
      id: "thinking",
      currentValue: "high",
      options: [
        ...(process.cwd() === process.env.FAKE_CATALOG_HIGH_ONLY_WORKSPACE
          ? []
          : [{ value: "low", name: "Low" }]),
        { value: "high", name: "High" },
      ],
    },
  ];
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    switch (method) {
      case "initialize":
        reply(id, { protocolVersion: 1 });
        break;
      case "session/new":
        reply(id, { sessionId: session, configOptions });
        break;
      case "session/set_config_option": {
        const option = configOptions.find(({ id }) => id === params.configId);
        option.currentValue = params.value;
        reply(id, { configOptions });
        break;
      }
      default:
        throw new Error(`Unexpected catalog fixture method: ${method}`);
    }
  }
} else if(mode==='tree'){
  const c=spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{detached:true,stdio:'ignore'});writeFileSync(process.env.FAKE_PID_FILE,String(c.pid));setInterval(()=>{},10000);
} else if (mode === "codex_tools") {
  let nextTurn = 0;
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (method === "initialize") reply(id, {});
    if (method === "thread/start") reply(id, { thread: { id: session } });
    if (method !== "turn/start") continue;
    const turnId = `turn-${++nextTurn}`;
    reply(id, { turn: { id: turnId } });
    const notify = (method, params) => emit({
      jsonrpc: "2.0",
      method,
      params: { threadId: session, turnId, ...params },
    });
    const item = (stage, id, values = {}) => notify(`item/${stage}`, {
      item: { type: "commandExecution", id, command: `Report ${id}`, ...values },
    });
    const delta = (itemId, delta, params) =>
      notify("item/commandExecution/outputDelta", { itemId, delta, ...params });
    if (nextTurn === 1) {
      for (const id of ["streamed", "omitted", "explicit-empty", "aggregate", "unfinished"]) item("started", id);
      delta("streamed", "alpha ");
      delta("omitted", "only this");
      delta("streamed", "β", { turnId: "foreign-turn" });
      delta("streamed", "omega");
      delta("explicit-empty", "superseded");
      delta("aggregate", "prefix");
      delta("unfinished", "separate turn");
      item("completed", "streamed", { aggregatedOutput: null, exitCode: 0 });
      item("completed", "omitted");
      item("completed", "explicit-empty", { aggregatedOutput: "" });
      item("completed", "aggregate", { aggregatedOutput: "full snapshot" });
      delta("aggregate", "late diagnostic");
      item("completed", "aggregate");
    } else if (nextTurn === 2) {
      item("started", "unfinished");
      item("completed", "unfinished", { aggregatedOutput: null });
    } else {
      delta("unobserved", "z".repeat(1024 * 1024));
      item("started", "buffered");
      delta("buffered", "x".repeat(1024 * 1024));
      item("completed", "buffered");
      item("completed", "buffered", { aggregatedOutput: "final" });
      item("started", "oversized");
      delta("oversized", "a".repeat(1024 * 1024 - 1) + "🔧suffix");
      delta("oversized", "later");
      item("completed", "oversized");
    }
    notify("item/agentMessage/delta", { delta: "fixture reply" });
    notify("turn/completed", { turn: { id: turnId, status: "completed", items: [] } });
  }
}else{
  const rl=readline.createInterface({input:process.stdin});rl.on('line',line=>{const m=JSON.parse(line);
    if(m.method==='initialize')reply(m.id,{protocolVersion:1,agentCapabilities:loadSession?{loadSession:true}:{sessionCapabilities:{resume:{},list:{}}}});
    else if(m.method==='initialized'){}
    else if(m.method==='thread/start')reply(m.id,{thread:{id:session}});
    else if(m.method==='thread/resume')reply(m.id,{thread:{id:mode==='mismatch'?'wrong-session':m.params.threadId}});
    else if(m.method==='session/new')reply(m.id,loadSession?{sessionId:session,models}:{sessionId:session,configOptions:[{id:'thinking',currentValue:'high'}]});
    else if(m.method==='session/list')reply(m.id,{sessions:[{sessionId:session}]});
    else if(m.method==='session/resume'){
      if(mode==="resume_exit"){
        process.stderr.write("fixture exited after resume\n");
        process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{}})+"\n",()=>process.exit(17));
      }else if(mode==="resume_delayed"||mode==="resume_no_ack"){
        reply(m.id,{});
        if(mode==="resume_delayed")
          setTimeout(()=>update({sessionUpdate:"config_option_update",configOptions:[]}),50);
      }else reply(m.id,{configOptions:[{id:'thinking',currentValue:'high'}]});
    }
    else if(m.method==='session/load'){
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Prior transcript'}});
      reply(m.id,{models});
    }
    else if(m.method==='session/set_model'){models.currentModelId=m.params.modelId;reply(m.id,{});}
    else if(m.method==='session/set_config_option'){update({sessionUpdate:'config_option_update',configOptions:[]});reply(m.id,{});}
    else if(m.method==='session/set_mode')reply(m.id,{});
    else if(m.method==='session/prompt'){
      if(mode==='mcp_bind'){void testFilteredMcp().then(()=>{update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'BINDING_OK'}});reply(m.id,{stopReason:'end_turn'});}).catch(error=>emit({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:error.message}}));return;}
      if(mode==='exit')process.exit(9);
      if(['silent','freeze','freeze_tree','approval_block'].includes(mode)){if(mode==='freeze_tree'){const c=spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{detached:true,stdio:'ignore'});writeFileSync(process.env.FAKE_PID_FILE,String(c.pid));}if(mode==='approval_block')emit({id:900,method:'session/request_permission',params:{sessionId:session,options:[{kind:'allow_once',optionId:'yes'}]}});if(mode.startsWith('freeze'))update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'partial'}});return;}
      if (mode === "sparse_tools") {
        const content = [{ type: "content", content: { type: "text", text: "structured output" } }];
        for (const [toolCallId, completion] of [
          ["sparse", {}],
          ["null-output", { rawOutput: null, content: null }],
          ["empty", { rawOutput: "", content }],
          ["zero", { rawOutput: 0, content }],
          ["false", { rawOutput: false, content }],
          ["structured", { content }],
        ]) {
          update({ sessionUpdate: "tool_call", toolCallId, title: "Report version", status: "in_progress" });
          update({ sessionUpdate: "tool_call_update", toolCallId, rawOutput: "v24.0.0" });
          update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", ...completion });
          if (toolCallId === "null-output")
            update({ sessionUpdate: "tool_call_update", toolCallId, status: null });
        }
      } else {
        update({sessionUpdate:'tool_call',toolCallId:'tool-1',title:'node --version',status:'in_progress',rawInput:{command:'node --version'}});
        update({sessionUpdate:'tool_call_update',toolCallId:'tool-1',status:'completed',rawOutput:'v24.0.0'});
      }
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:process.env.FAKE_RESULT_TEXT || 'FAKE_RESULT'}});reply(m.id,{stopReason:'end_turn',...(loadSession?{usage:{totalTokens:11}}:{})});
    }else if(m.method==='session/cancel')reply(m.id,{});
  });
}
