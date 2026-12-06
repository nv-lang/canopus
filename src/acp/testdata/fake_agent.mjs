// A fake ACP agent for the tests of src/acp (task 095): JSON-RPC 2.0 over stdio, one message per line.
//   node fake_agent.mjs [--no-initialize] [--no-session] [--auth-error] [--live] [--ask] [--steer]
// `--ask`: the agent says in its capabilities that it takes an HTTP MCP server (mcpCapabilities.http) and keeps the servers of session/new.
// `--user-echo`: default echo strips leading crew reminders; without it raw prompt echo is preserved.
// Answers `initialize` and `session/new`; what a `session/prompt` does depends on the first word of the prompt text:
//   (anything else)  an echo in three chunks, then end_turn
//   pwd              a chunk with the working folder of the process (the folder the agent was started in)
//   tools            unknown update, tool_call, tool_call_update, plan, usage_update, thought, a chunk, end_turn
//   permission       a tool_call, then session/request_permission; the chunk tells what the client decided
//   fs               asks the client for fs/read_text_file and terminal/create; the chunk tells the error codes
//   after stop       echoes a fresh prompt after cancellation in a single chunk
//   slow             a chunk, then waits for session/cancel and answers stopReason cancelled (a late chunk first)
//   crash            a chunk, then exits with code 3
//   silent           says nothing at all for this prompt (the process stays alive)
//   dup              a chunk twice, the final answer twice, a chunk after the answer
//   refuse | maxtokens | maxrequests   the stop reason refusal | max_tokens | max_turn_requests
//   error            a JSON-RPC error instead of the answer
//   fragment         Cyrillic and an emoji; one line is written in two pieces cut inside a letter, two lines in one write
//   noeol            a chunk, then the final answer WITHOUT a line break, then the process exits
//   (pictures)       a prompt with `image` blocks is echoed with a tail "[blocks:text,image; image/png:<length of data>:<first 8 characters>]"
//   caps             a chunk with the clientCapabilities that came with initialize
//   env NAME...      a chunk with the values of the named environment variables of the agent process (`env FOO=[bar baz]; X=<unset>`, `<unset>` when none)
//   cwd              a chunk with the working folder of the agent process
//   mode             a chunk with the choices this agent process holds now: "mode: <id> model: <id> effort: <id>" (task 192t: the owner's choices
//                    arrive by session/set_mode and session/set_config_option; a new process starts with the defaults again)
//   cancelcount      a chunk with the number of session/cancel notifications received so far
//   ask              asks the client a question by `elicitation/create` (a form, as claude-agent-acp writes it) when the client said at initialize
//                    that it shows forms; the chunk tells the answer ("ask: no-form" when it did not). Two questions with `ask2`.
//   askmcp           (with `--ask`) calls the tool ask_user_question of the MCP server that came in session/new: initialize, tools/list, tools/call;
//                    the chunk tells the result ("askmcp: no-server" when the client gave no server)
//   burst            256 chunks over a marked 512ms stream, then end_turn (server pump fairness probe)
// The process writes `fake-agent: ready` to stderr when it starts.
import { createInterface } from "node:readline";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

// A guard for the tests: a test that fails before it closes its client would leave this process alive, and the test
// binary (which waits for the pipes of the process) with it; the process ends by itself after 25 seconds (a test takes
// a few seconds at most, and `nova test` stops a binary that runs for a minute).
// (`--live`, for the session server: no guard, the server closes the agent itself.)
const args = process.argv.slice(2);
if (!args.includes("--live")) setTimeout(() => process.exit(0), 25000);

const noInitialize = args.includes("--no-initialize");
// `--images`: the agent says at `initialize` that it takes pictures in a prompt (promptCapabilities.image)
const takesImages = args.includes("--images");
// `--steer`: the agent advertises the cross-adapter steering extension (`_meta.steering` at initialize, task 381);
// `--steer-queue` / `--steer-fail`: the receipt of a steering request is "queued" / "failed" instead of "injected"
const steerFlag = args.includes("--steer");
const noSession = args.includes("--no-session");
const authError = args.includes("--auth-error");
const askFlag = args.includes("--ask") || args.includes("--handoff-overflow");
// `--no-yolo`: the list of modes has no "yolo" (an agent that changed its list)
const noYolo = args.includes("--no-yolo");
const rejectEffortSet = args.includes("--reject-effort-set");
const promptMarker = args.find((arg) => arg.startsWith("--prompt-marker="))?.slice("--prompt-marker=".length);
// the choices of the owner live in the process only, as with a real agent
const choice = { mode: "default", model: "fake-model", effort: "medium" };
function modeList() {
  const list = [{ id: "default", name: "Default", description: "Asks before changes" }, { id: "plan", name: "Plan", description: "Plans first" }];
  if (!noYolo) list.push({ id: "yolo", name: "Yolo", description: "No questions" });
  return args.includes('--reverse-modes') ? list.reverse() : list;
}
function configOptions() {
  const model = { id: "model", category: "model", type: "select", currentValue: choice.model, options: [{ value: "fake-model", name: "Fake Model" }, { value: "fake-model-b", name: "Fake Model B" }] };
  const effort = { id: "effort", category: "thought_level", type: "select", currentValue: choice.effort, options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] };
  if (args.includes("--effort-after-model") && choice.model === "fake-model") return [model];
  return [model, effort];
}
let mcpServers = [];
const streamMarkerArg = args.find((arg) => arg.startsWith("--stream-marker="));
const streamMarker = streamMarkerArg ? streamMarkerArg.slice("--stream-marker=".length) : "";
const streamAckArg = args.find((arg) => arg.startsWith("--stream-ack="));
const streamAck = streamAckArg ? streamAckArg.slice("--stream-ack=".length) : "";

const SESSION = "sess_fake_1";
let clientCaps = null;
let cancels = 0;
let cancelWaiter = null;
let interruptPrompt = null;
let steerPrompt = null;
let interruptedReply = null;
let nextAgentId = 100;
const pendingAgentCalls = new Map(); // id -> resolve

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function update(update, sessionId = SESSION) {
  write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}
function chunk(text) {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}
function respond(id, result) {
  write({ jsonrpc: "2.0", id, result });
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function callClient(method, params) {
  const id = nextAgentId++;
  return new Promise((resolve) => {
    pendingAgentCalls.set(id, resolve);
    write({ jsonrpc: "2.0", id, method, params });
  });
}

async function prompt(id, params) {
  const first = params.prompt && params.prompt[0];
  let text = first && first.type === "text" ? first.text : "";
  // a note of the hub about the tool of questions comes before the first prompt: "[canopus] ...", a blank line, the text of the owner
  let hinted = false;
  // (the notes of the modes of work and the service prompts also begin with "[canopus]" or carry its words; only the note that names the tool is cut off)
  if (text.startsWith("[canopus]") && text.slice(0, text.indexOf("\n\n")).includes("ask_user_question") && text.includes("\n\n")) {
    hinted = true;
    text = text.slice(text.indexOf("\n\n") + 2);
  }
  // the notes of the hub ("[canopus] ..." paragraphs) come before the words of the owner: the command word is the first word after them
  let plain = text;
  while (plain.startsWith("[canopus]") && plain.includes("\n\n")) plain = plain.slice(plain.indexOf("\n\n") + 2);
  if (interruptPrompt) {
    return write({ jsonrpc: "2.0", id, error: { code: -32600, message: "fixture: overlapping prompts" } });
  }
  if (plain.startsWith("[Контекст прерванного хода]")) {
    if (plain.includes("provider-repeat")) {
      return write({ jsonrpc: "2.0", id, error: { code: -32000, message: "Query closed before response was received" } });
    }
    if ([ "provider failure pending", "provider-query", "provider-reconnect" ].some(marker => plain.includes(marker))
        && plain.includes("Подтверждённые шаги: 1.") && plain.includes("Уже выполненные действия повторно не запускай")) {
      chunk("fixture: recovered from checkpoint");
    }
    return respond(id, { stopReason: "end_turn" });
  }
  if (plain.startsWith("[Контекст прерванного хода.")) {
    const [history, correction] = plain.split("[Новое сообщение пользователя]");
    if (interruptedReply !== null) {
      respond(interruptedReply, { stopReason: "end_turn" });
      interruptedReply = null;
    }
    if (history.includes("interrupt-original") && history.includes("original partial") && correction?.includes("urgent correction")) {
      chunk(`fixture: correction with context (cancel notifications: ${cancels})`);
    } else {
      chunk("fixture: invalid context");
    }
    return respond(id, { stopReason: "end_turn" });
  }
  // A multiline mode instruction can leave unprefixed paragraphs before the fixture command.
  if (text.startsWith("[canopus]") && plain.includes("\n\n")) {
    const last = plain.slice(plain.lastIndexOf("\n\n") + 2);
    if (last === "pwd" || /^permission(?: |$)/.test(last) || /^(?:tasklist|tasktool) \{[^\n]*\}$/.test(last)) plain = last;
  }
  const providerCommand = /(?:^|\n)(provider-[a-z]+)$/.exec(plain)?.[1];
  const word = providerCommand || plain.split(" ")[0];
  if (args.includes("--handoff-overflow") && (plain.startsWith("Это служебная передача истории.") || plain.startsWith("Ниже история текущего чата."))) {
    return write({ jsonrpc: "2.0", id, error: { code: -32000, message: "context_window_exceeded" } });
  }
  if (args.includes("--handoff-summary") && plain.startsWith("Подготовь сводку")) {
    chunk("fixture: earlier decision preserved");
    return respond(id, { stopReason: "end_turn" });
  }
  if (args.includes("--handoff-overflow") && plain.startsWith("Это перенос контекста.")) {
    if (!plain.includes("fixture: earlier decision preserved") || !plain.includes("first fact")) {
      return write({ jsonrpc: "2.0", id, error: { code: -32000, message: "missing summary or recent messages" } });
    }
    chunk("received the summary and recent messages");
    return respond(id, { stopReason: "end_turn" });
  }
  if (args.includes("--handoff-overflow") && plain.startsWith("История чата для ответа на новое сообщение.")) {
    const [history, question] = plain.split("[Новое сообщение пользователя]");
    const expected = question?.includes("cached-question") ? "cached-question" : "combined-question";
    if (!history.includes("fixture: earlier decision preserved") || !history.includes("first fact")
        || !question?.includes(expected) || history.includes(expected)) {
      return write({ jsonrpc: "2.0", id, error: { code: -32000, message: "missing history or new message" } });
    }
    chunk("fixture: history and question in one prompt");
    return respond(id, { stopReason: "end_turn" });
  }
  if (args.includes("--file-diff-fixture")) {
    if (word === "edit-two") {
      fs.writeFileSync("one.txt", "first change\n");
      fs.writeFileSync("two.txt", "second change\nextra\n");
      execFileSync("git", ["add", "--", "one.txt"]);
    } else if (word === "edit-again") {
      fs.appendFileSync("one.txt", "next turn\n");
    } else if (word === "create-file") {
      fs.writeFileSync("new file.txt", "one\ntwo");
    }
    return respond(id, { stopReason: "end_turn" });
  }
  // the modes of work (task 192q): the hub asks to resolve conflicts (the files are resolved here, in the folder of the process) and to run the tests
  if (text.includes("Разреши конфликты")) {
    const files = execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], { encoding: "utf8" }).split("\n").filter(Boolean);
    for (const f of files) {
      fs.writeFileSync(f, "resolved\n");
      execFileSync("git", ["add", "--", f]);
    }
    chunk("Конфликты разрешены: " + files.join(", ") + "\nТЕСТЫ: ЗЕЛЁНЫЕ");
    return respond(id, { stopReason: "end_turn" });
  }
  if (text.includes("Последней строкой ответа напиши ровно")) {
    chunk(text.includes("fake-red-tests") ? "ТЕСТЫ: КРАСНЫЕ" : "ТЕСТЫ: ЗЕЛЁНЫЕ");
    return respond(id, { stopReason: "end_turn" });
  }
  switch (word) {
    case "usage": {
      chunk("counted");
      return respond(id, { stopReason: "end_turn", usage: { inputTokens: 662, outputTokens: 120, cachedReadTokens: 173312, totalTokens: 174094 } });
    }
    case "usage-sampled":
    case "usage-attempts": {
      const sample = (sequence, totalTokens, attemptId) => update({
        sessionUpdate: "_canopus_turn_usage", sequence, attemptId, usage: { totalTokens },
      });
      const separate = word === "usage-attempts";
      const attemptId = separate ? "retry-1" : undefined;
      sample(1, 5, attemptId);
      sample(2, 11, attemptId);
      sample(2, 11, attemptId);
      sample(1, 5, attemptId);
      update({ sessionUpdate: "usage_update", used: 800, size: 1000 });
      update({ sessionUpdate: "tool_call", toolCallId: "usage-operation", title: "Операция из хода", kind: "read", status: "completed" });
      chunk("Расход учтён");
      const result = separate
        ? { stopReason: "end_turn", usage: { totalTokens: 23 }, _meta: { canopusUsage: { attemptId: "retry-2" } } }
        : { stopReason: "end_turn", usage: { totalTokens: 27 } };
      return respond(id, result);
    }
    case "model-change": {
      update({ sessionUpdate: "config_option_update", configOptions: [{ id: "model", category: "model", type: "select", currentValue: "fake-model-2", options: [{ value: "fake-model-2", name: "Second Model" }] }] });
      chunk("model changed");
      return respond(id, { stopReason: "end_turn" });
    }
    case "foreign-model": {
      update({ sessionUpdate: "config_option_update", configOptions: [{ id: "model", category: "model", type: "select", currentValue: "intruder", options: [{ value: "intruder", name: "Foreign Model" }] }] }, "foreign-session");
      chunk("foreign event ignored");
      return respond(id, { stopReason: "end_turn" });
    }
    case "pwd": {
      chunk("cwd: " + process.cwd());
      return respond(id, { stopReason: "end_turn" });
    }
    case "overflow-after-tool": {
      chunk("partial answer");
      update({ sessionUpdate: "tool_call", toolCallId: "overflow-tool", title: "Read", kind: "read", status: "pending" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "overflow-tool", status: "completed" });
      return write({ jsonrpc: "2.0", id, error: { code: -32000, message: "Prompt is too long" } });
    }
    case "tools": {
      update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      update({ sessionUpdate: "tool_call", toolCallId: "call_001", title: "Чтение src/main.nv", kind: "read", status: "pending" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "call_001", status: "completed", content: [{ type: "content", content: { type: "text", text: "файл прочитан" } }] });
      update({ sessionUpdate: "plan", entries: [{ content: "Проверить", priority: "high", status: "pending" }] });
      update({ sessionUpdate: "usage_update", used: 53000, size: 200000, cost: { amount: 0.045, currency: "USD" } });
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "думаю" } });
      update({ sessionUpdate: "hologram_chunk", x: 1 });
      chunk("Готово");
      return respond(id, { stopReason: "end_turn" });
    }
    case "permission":
    case "permission-canopus": {
      const title = word === "permission-canopus" ? "Allow MCP tool canopus/canopus_task_list?" : "Записать result.md";
      update({ sessionUpdate: "tool_call", toolCallId: "call_p1", title, kind: "edit", status: "pending" });
      const answer = await callClient("session/request_permission", {
        sessionId: SESSION,
        toolCall: { toolCallId: "call_p1", title, kind: "edit" },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      });
      const outcome = answer && answer.result && answer.result.outcome;
      const told = outcome ? (outcome.outcome === "selected" ? "selected:" + outcome.optionId : outcome.outcome) : "no-answer";
      chunk("permission: " + told);
      return respond(id, { stopReason: told === "cancelled" ? "cancelled" : "end_turn" });
    }
    case "mode":
      chunk("mode: " + choice.mode + " model: " + choice.model + " effort: " + choice.effort);
      return respond(id, { stopReason: "end_turn" });
    case "hintseen":
      chunk("hint: " + (hinted ? "yes" : "no"));
      return respond(id, { stopReason: "end_turn" });
    case "ask":
    case "ask2": {
      if (!(clientCaps && clientCaps.elicitation && clientCaps.elicitation.form)) {
        chunk("ask: no-form");
        return respond(id, { stopReason: "end_turn" });
      }
      const properties = {
        question_0: { type: "string", title: "Формат", oneOf: [{ const: "JSON", title: "JSON", description: "машинный" }, { const: "YAML", title: "YAML" }] },
        question_0_custom: { type: "string", title: "Other" },
      };
      let message = "Какой формат?";
      if (word === "ask2") {
        message = "Please answer the following questions.";
        properties.question_0.description = "Какой формат?";
        properties.question_1 = { type: "array", title: "Части", description: "Что делать?", items: { anyOf: [{ const: "A", title: "A" }, { const: "B", title: "B" }] } };
        properties.question_1_custom = { type: "string", title: "Other" };
      }
      const answer = await callClient("elicitation/create", {
        mode: "form",
        sessionId: SESSION,
        toolCallId: "call_q1",
        message,
        requestedSchema: { type: "object", properties },
      });
      const told = answer && answer.result ? JSON.stringify(answer.result) : "no-answer";
      chunk("ask: " + told);
      return respond(id, { stopReason: answer && answer.result && answer.result.action === "cancel" ? "cancelled" : "end_turn" });
    }
    case "tasklist":
    case "tasktool": {
      // task 192.2: calls canopus_task_list / canopus_task of the MCP server of the hub with the JSON after the word
      if (mcpServers.length === 0) {
        chunk(word + ": no-server");
        return respond(id, { stopReason: "end_turn" });
      }
      const server = mcpServers[0];
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
      for (const h of server.headers || []) headers[h.name] = h.value;
      const post = async (body) => {
        const res = await fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) });
        const t = await res.text();
        return { status: res.status, body: t ? JSON.parse(t) : null };
      };
      try {
        await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-agent", version: "0" } } });
        const tools = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        const names = ((tools.body && tools.body.result && tools.body.result.tools) || []).map((t) => t.name).join(",");
        const args = JSON.parse(plain.slice(plain.indexOf(" ") + 1));
        const called = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: word === "tasklist" ? "canopus_task_list" : "canopus_task", arguments: args } });
        const content = called.body && called.body.result && called.body.result.content;
        chunk(word + ": " + names + " | " + (content && content[0] ? content[0].text : JSON.stringify(called.body)));
      } catch (e) {
        chunk(word + ": error " + (e && e.message));
      }
      return respond(id, { stopReason: "end_turn" });
    }
    case "ctl": {
      // task 250: calls one tool canopus_* of the MCP server of the hub: `ctl <tool> <json>`; the chunk is "ctl <tool>: <names> | <text>"
      if (mcpServers.length === 0) {
        chunk("ctl: no-server");
        return respond(id, { stopReason: "end_turn" });
      }
      const server = mcpServers[0];
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
      for (const h of server.headers || []) headers[h.name] = h.value;
      const post = async (body) => {
        const res = await fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) });
        const t = await res.text();
        return { status: res.status, body: t ? JSON.parse(t) : null };
      };
      try {
        const rest = plain.slice(plain.indexOf(" ") + 1);
        const cut = rest.indexOf(" ");
        const tool = cut < 0 ? rest : rest.slice(0, cut);
        const args = cut < 0 ? {} : JSON.parse(rest.slice(cut + 1));
        await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-agent", version: "0" } } });
        const tools = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        const names = ((tools.body && tools.body.result && tools.body.result.tools) || []).map((t) => t.name).join(",");
        const calls = Array.isArray(args) ? args : [args];
        for (const [index, arguments_] of calls.entries()) {
          const called = await post({ jsonrpc: "2.0", id: index + 3, method: "tools/call", params: { name: tool, arguments: arguments_ } });
          const content = called.body?.result?.content;
          const err = called.body?.result?.isError ? "ERR " : "";
          chunk("ctl " + tool + ": " + (arguments_.__names ? names + " | " : "") + err + (content?.[0]?.text ?? JSON.stringify(called.body)));
        }
      } catch (e) {
        chunk("ctl: error " + (e && e.message));
      }
      return respond(id, { stopReason: "end_turn" });
    }
    case "askmcp": {
      if (mcpServers.length === 0) {
        chunk("askmcp: no-server");
        return respond(id, { stopReason: "end_turn" });
      }
      const server = mcpServers[0];
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
      for (const h of server.headers || []) headers[h.name] = h.value;
      const post = async (body) => {
        const res = await fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
      };
      let cancelled = false;
      const cancelAck = new Promise((resolve) => {
        cancelWaiter = () => { cancelled = true; resolve(); };
      });
      try {
        const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-agent", version: "0" } } });
        await post({ jsonrpc: "2.0", method: "notifications/initialized" });
        const tools = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        const names = ((tools.body && tools.body.result && tools.body.result.tools) || []).map((t) => t.name).join(",");
        const called = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ask_user_question", arguments: { questions: [{ question: "Какой формат?", header: "Формат", multiSelect: false, options: [{ label: "JSON", description: "машинный" }, { label: "YAML", description: "" }] }] } } });
        // ACP and HTTP are independent transports. In this probe both must arrive before the terminal reply.
        if (plain === "askmcp cancel-ack") await cancelAck;
        const content = called.body && called.body.result && called.body.result.content;
        const textOut = content && content[0] ? content[0].text : JSON.stringify(called.body);
        chunk("askmcp: " + init.status + " " + names + " | " + textOut);
      } catch (e) {
        chunk("askmcp: error " + (e && e.message));
      } finally {
        cancelWaiter = null;
      }
      return respond(id, { stopReason: cancelled ? "cancelled" : "end_turn" });
    }
    case "fs": {
      const a = await callClient("fs/read_text_file", { sessionId: SESSION, path: "C:/work/x.txt" });
      const b = await callClient("terminal/create", { sessionId: SESSION, command: "echo" });
      chunk("fs: " + (a.error ? a.error.code : "ok") + " terminal: " + (b.error ? b.error.code : "ok"));
      return respond(id, { stopReason: "end_turn" });
    }
    case "provider-standby":
    case "provider-silent":
      chunk("provider failure pending");
      return;
    case "provider-query":
    case "provider-repeat":
      write({ jsonrpc: "2.0", id, error: { code: -32000, message: "Turn error: Query closed before response was received" } });
      respond(id, { stopReason: "end_turn" }); // late reply to the already failed request
      return;
    case "provider-reconnect":
      return write({ jsonrpc: "2.0", id, error: { code: -32000, message: "Reconnecting 5/5, idle timeout waiting for SSE" } });
    case "provider-filter":
      return write({ jsonrpc: "2.0", id, error: { code: -32000, message: "This content was flagged for possible cybersecurity risk. Daybreak access." } });
    case "stop-delayed":
      interruptPrompt = { id, kind: word };
      update({ sessionUpdate: "tool_call", toolCallId: "cancel-edit", title: "Edit notes.md", kind: "edit", status: "in_progress" });
      chunk("original partial\n```text");
      return;
    case "stop-crash":
    case "interrupt-original":
    case "interrupt-refused":
    case "interrupt-timeout":
      interruptPrompt = { id, kind: word };
      chunk("original partial");
      return;
    case "steer-wait":
      // held until a `_session/steering` injects into it or a cancel ends it (task 381)
      steerPrompt = { id };
      chunk("original partial");
      return;
    case "cancelled-by-agent":
      chunk("original partial");
      return respond(id, { stopReason: "cancelled" });
    case "slow": {
      chunk("started");
      await new Promise((resolve) => { cancelWaiter = resolve; setTimeout(resolve, 15000); });
      chunk("late chunk after cancel");
      return respond(id, { stopReason: "cancelled" });
    }
    case "crash": {
      chunk("about to crash");
      setTimeout(() => process.exit(3), 30);
      return;
    }
    case "silent":
      return;
    case "dup": {
      chunk("once");
      chunk("once");
      respond(id, { stopReason: "end_turn" });
      respond(id, { stopReason: "end_turn" });
      chunk("after the end");
      return;
    }
    case "refuse":
      return respond(id, { stopReason: "refusal" });
    case "maxtokens":
      return respond(id, { stopReason: "max_tokens" });
    case "maxrequests":
      return respond(id, { stopReason: "max_turn_requests" });
    case "error":
      return write({ jsonrpc: "2.0", id, error: { code: -32603, message: "internal failure of the fake agent" } });
    case "fragment": {
      const line = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Привет, мир 🙂" } } } }) + "\n";
      const bytes = Buffer.from(line, "utf8");
      const cut = bytes.indexOf(0xd0) + 1; // inside the first Cyrillic letter (its lead byte and its second byte)
      process.stdout.write(bytes.subarray(0, cut));
      await sleep(60);
      process.stdout.write(bytes.subarray(cut));
      await sleep(30);
      // two messages in one write
      const two = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " раз" } } } }) + "\n" +
        JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " два" } } } }) + "\n";
      process.stdout.write(two);
      await sleep(30);
      return respond(id, { stopReason: "end_turn" });
    }
    case "noeol": {
      chunk("last words");
      await sleep(30);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }), () => process.exit(0));
      return;
    }
    case "env": {
      // the values of the named environment variables of this process (task 192m: the variables of the project of a session)
      const names = plain.split(" ").slice(1).filter((n) => n.length > 0);
      chunk("env " + names.map((n) => n + "=" + (process.env[n] === undefined ? "<unset>" : "[" + process.env[n] + "]")).join("; "));
      return respond(id, { stopReason: "end_turn" });
    }
    case "cwd":
      chunk("cwd: " + process.cwd().split(String.fromCharCode(92)).join("/"));
      return respond(id, { stopReason: "end_turn" });
    case "caps":
      chunk("caps: " + JSON.stringify(clientCaps));
      return respond(id, { stopReason: "end_turn" });
    case "cancelcount":
      chunk("cancels: " + cancels);
      return respond(id, { stopReason: "end_turn" });
    case "burst": {
      const producerStartedAt = Date.now();
      if (streamMarker) fs.writeFileSync(streamMarker, JSON.stringify({ producerStartedAt }));
      try {
        // Produce faster than the isolated PG store commits each incoming event, keeping a real
        // backlog while making the producer's unfinished state externally observable to tests.
        for (let i = 0; i < 256; i++) {
          chunk(`b${i};`);
          if (i === 0 && streamAck) {
            // A transport test acknowledges the first chunk before production continues.
            const deadline = Date.now() + 20000;
            while (!fs.existsSync(streamAck) && Date.now() < deadline) await sleep(10);
          }
          await sleep(2);
        }
        return respond(id, { stopReason: "end_turn" });
      } finally {
        if (streamMarker) fs.rmSync(streamMarker, { force: true });
      }
    }
    default: {
      const echo = "Echo: " + (args.includes("--user-echo") ? plain : text);
      const words = args.includes("--fast-echo") || plain === "after stop" ? [echo] : echo.split(" ");
      for (let i = 0; i < words.length; i++) {
        chunk((i === 0 ? "" : " ") + words[i]);
        await sleep(5);
      }
      const blocks = params.prompt || [];
      const pictures = blocks.filter((b) => b.type === "image");
      if (pictures.length > 0) {
        chunk(" [blocks:" + blocks.map((b) => b.type).join(",") + "; " + pictures.map((b) => b.mimeType + ":" + String(b.data).length + ":" + String(b.data).slice(0, 8)).join(" ") + "]");
      }
      return respond(id, { stopReason: "end_turn" });
    }
  }
}

function handle(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  // an answer to a call of the agent
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pendingAgentCalls.get(msg.id);
    if (resolve) {
      pendingAgentCalls.delete(msg.id);
      resolve(msg);
    }
    return;
  }
  if (msg.method === "session/cancel") {
    cancels++;
    if (steerPrompt) {
      const held = steerPrompt;
      steerPrompt = null;
      respond(held.id, { stopReason: "cancelled" });
    } else if (interruptPrompt) {
      const { id, kind } = interruptPrompt;
      if (kind === "interrupt-original") {
        interruptPrompt = null;
        interruptedReply = id;
        respond(id, { stopReason: "cancelled" });
        chunk("fixture late abandoned chunk");
      } else if (kind === "stop-crash") {
        process.exit(3);
      } else if (kind === "stop-delayed") {
        setTimeout(() => {
          interruptPrompt = null;
          respond(id, { stopReason: "cancelled" });
        }, 500);
      } else {
        if (kind === "interrupt-refused") {
          write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "cancel denied" } });
        }
        setTimeout(() => {
          interruptPrompt = null;
          chunk("original finished normally");
          respond(id, { stopReason: "end_turn" });
        }, kind === "interrupt-refused" ? 400 : 2250);
      }
    } else if (cancelWaiter) cancelWaiter();
    return;
  }
  switch (msg.method) {
    case "initialize":
      clientCaps = msg.params && msg.params.clientCapabilities;
      if (noInitialize) return;
      if (authError) return write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
      return respond(msg.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, promptCapabilities: { image: takesImages, audio: false, embeddedContext: false }, ...(askFlag ? { mcpCapabilities: { http: true, sse: false } } : {}) },
        agentInfo: { name: "fake-agent", title: "Fake ACP agent", version: "0.0.1" },
        authMethods: [],
        ...(steerFlag ? { _meta: { steering: { supported: true, timings: ["now", "next"] } } } : {}),
      });
    case "session/new":
      if (noSession) return;
      mcpServers = (msg.params && msg.params.mcpServers) || [];
      return respond(msg.id, { sessionId: SESSION, modes: { currentModeId: choice.mode, availableModes: modeList() }, configOptions: configOptions() });
    case "session/set_mode":
      if (args.includes('--reject-mode-set')) return write({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'fixture rejected mode' } });
      if (!modeList().some((m) => m.id === (msg.params && msg.params.modeId))) return write({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown mode" } });
      if (args.includes('--mismatch-mode-set')) return respond(msg.id, { configOptions: [...configOptions(), { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: modeList().map(m => ({ value: m.id, name: m.name })) }] });
      choice.mode = msg.params.modeId;
      update({ sessionUpdate: "current_mode_update", currentModeId: choice.mode });
      return respond(msg.id, {});
    case "session/set_config_option": {
      const id = msg.params && msg.params.configId;
      if (id !== "model" && id !== "effort") return write({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown option" } });
      if (id === "effort" && rejectEffortSet) return write({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "fixture rejected effort" } });
      choice[id] = msg.params.value;
      return respond(msg.id, { configOptions: configOptions() });
    }
    case "session/prompt":
      if (promptMarker) fs.writeFileSync(promptMarker, "prompt dispatched");
      if (!msg.params || msg.params.sessionId !== SESSION) {
        return write({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown session" } });
      }
      prompt(msg.id, msg.params);
      return;
    case "_session/steering": {
      if (!steerFlag) return write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: _session/steering" } });
      const text = ((msg.params && msg.params.prompt) || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
      if (!steerPrompt) return respond(msg.id, { outcome: "promptRequired", reason: "noRunningTurn" });
      if (args.includes("--steer-queue")) return respond(msg.id, { outcome: "queued", reason: "guide.noToolBoundary" });
      if (args.includes("--steer-fail")) return respond(msg.id, { outcome: "failed", reason: "fault.command.executionFailed" });
      respond(msg.id, { outcome: "injected", _meta: { steering: { delivery: "guide", steerState: "guided" } } });
      chunk("steered: " + text);
      const held = steerPrompt;
      steerPrompt = null;
      return respond(held.id, { stopReason: "end_turn" });
    }
    default:
      if (msg.id !== undefined) write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } });
  }
}

process.stderr.write("fake-agent: ready\n");
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", handle);
rl.on("close", () => process.exit(0));
