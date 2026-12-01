import assert from 'node:assert/strict';import {capabilities,launchBinding,nextRefreshAt,probeEnvironment,probeFamily} from './native-acp-catalog.mjs';
assert.deepEqual(capabilities({configOptions:[{category:'model',options:[{value:'k',name:'Kimi'}]},{category:'thought_level',options:[{value:'high',name:'High'}]}]}),[{id:'k',name:'Kimi',efforts:[{id:'high',name:'High'}]}]);
assert.deepEqual(capabilities({models:{availableModels:[{modelId:'codex',name:'Codex'}]},configOptions:[]}),[{id:'codex',name:'Codex',efforts:[]}]);
assert.notEqual(launchBinding([{id:'kimi',program:'one',args:[]}]),launchBinding([{id:'kimi',program:'two',args:[]}]));
assert.notEqual(launchBinding([{id:'kimi',program:'one',args:[]}]),launchBinding([{id:'zai',program:'one',args:[]}]));
assert.deepEqual(capabilities({}),[]);
console.log('Direct ACP capability normalization and launch binding: PASS');

const cwd='/project';
const binding=launchBinding([{id:'codex',program:'codex-acp'}]);
const snapshot={v:2,directory:cwd,binding,observed_at:1000,expires_at:241000,families:[]};
const params={cwd,binding,now:2000};
assert.equal(nextRefreshAt(snapshot,params),181000);
assert.equal(nextRefreshAt(snapshot,{...params,now:181000}),181000);
assert.equal(nextRefreshAt(snapshot,{...params,now:241000}),241000);
assert.equal(nextRefreshAt(snapshot,{...params,now:900}),900);
assert.equal(nextRefreshAt(snapshot,{...params,cwd:'/other'}),params.now);
assert.equal(nextRefreshAt(snapshot,{...params,binding:'changed'}),params.now);
assert.equal(nextRefreshAt({...snapshot,expires_at:3000},params),3000);
assert.equal(nextRefreshAt(undefined,params),params.now);
console.log('Native ACP catalog refresh schedule: PASS');

assert.deepEqual(probeEnvironment({Path:'host', LANG:'C'}, {PATH:'agent'}, true), {PATH:'agent', LANG:'C'});
assert.deepEqual(probeEnvironment({Path:'host'}, {PATH:'agent'}, false), {Path:'host', PATH:'agent'});

const { randomUUID } = await import("node:crypto");
assert.deepEqual(probeEnvironment({Canopus_Thread_Token: randomUUID()}, {CANOPUS_CLI_OWNER:'1', LOG_LEVEL:'info'}), {LOG_LEVEL:'info'});

const provider = `
  const forbidden = ["CANOPUS_THREAD_TOKEN", "CANOPUS_CLI_OWNER"];
  if (Object.keys(process.env).some(name => forbidden.includes(name.toUpperCase()))) process.exit(5);
  const input = require("node:readline").createInterface({ input: process.stdin });
  input.on("line", line => {
    const { id, method } = JSON.parse(line);
    const result = method === "initialize" ? { protocolVersion: 1 } : {
      models: { availableModels: [{ modelId: "test-model", name: "Test model" }] },
    };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  });
`;
process.env.Canopus_Thread_Token = randomUUID();
process.env.CANOPUS_CLI_OWNER = "1";
const probe = await probeFamily({ id: "fixture", program: process.execPath, args: ["-e", provider] },
                                { cwd: process.cwd(), configRoot: process.cwd(), timeout: 5000 });
assert.equal(probe.status, "ready");
console.log("Native ACP catalog did not inherit the reserved CLI environment: PASS");
