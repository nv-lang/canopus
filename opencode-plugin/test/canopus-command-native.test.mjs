// Integration test against the installed OpenCode V2 executor. No model or
// real workspace is used. Pass the path to an OpenCode 2.2.5 executable.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"

const executable = process.argv[2]
assert.ok(executable, "Pass the path to the OpenCode V2 executable")
const root = mkdtempSync(path.join(os.tmpdir(), "canopus-native-command-"))
const dir = name => path.join(root, name)
const cwd = dir("project")
const plugin = path.join(import.meta.dirname, "..")
const rule = "Bash(touch forbidden-marker:*)"
const commands = [
  "touch forbidden-marker",
  "touch prefix-marker && touch forbidden-marker",
  'printf "%s" "$(touch forbidden-marker)"',
  "cat <<EOF\nsafe\nEOF",
  "touch allowed-marker",
]

for (const name of ["project/.claude", "fixture", "config", "data", "state", "cache"]) {
  mkdirSync(dir(name), { recursive: true })
}
writeFileSync(dir("project/.claude/settings.json"), JSON.stringify({ permissions: { deny: [rule] } }))
writeFileSync(dir("fixture/package.json"), JSON.stringify({ name: "canopus-command-test", type: "module", exports: "./index.ts" }))
writeFileSync(dir("fixture/index.ts"), `
import { writeFileSync } from "node:fs"
import plugin from ${JSON.stringify(path.join(plugin, "plugin-entry.ts"))}
export default {id:"canopus-command-test", async setup(ctx) {
  const dispose = await plugin.setup({...ctx, options:{config:${JSON.stringify(dir("canopus/config.json"))}}})
  await ctx.command.transform(editor => editor.add({name:"check-command-policy", description:"Exercise the native executor", async execute(call) {
    const shell = (await ctx.tool.list()).find(tool => tool.id === "shell")
    const results = []
    for (const command of ${JSON.stringify(commands)}) {
      const progress = []
      try {
        await shell.execute({command, workdir:${JSON.stringify(cwd)}, description:"Safe test command"}, {
          sessionID:call.sessionID, agent:"build", messageID:"msg_347", id:"call_347",
          signal:new AbortController().signal, progress:async event => { progress.push(event) },
        })
        results.push({progress})
      } catch (error) {
        results.push({progress, reason:error.message})
      }
    }
    writeFileSync(${JSON.stringify(dir("result.json"))}, JSON.stringify(results))
  }}))
  return dispose
}}
`)
const allowShell = { action: "shell", resource: "*", effect: "allow" }
writeFileSync(dir("config/opencode.jsonc"), JSON.stringify({
  plugins: [dir("fixture")],
  agents: { build: { permissions: [allowShell] } },
}))
const server = spawn(executable, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
  cwd,
  env: {
    ...process.env,
    OPENCODE_CONFIG_DIR: dir("config"),
    XDG_CONFIG_HOME: dir("config"),
    XDG_DATA_HOME: dir("data"),
    XDG_STATE_HOME: dir("state"),
    XDG_CACHE_HOME: dir("cache"),
  },
  stdio: ["ignore", "pipe", "ignore"],
})
const closed = once(server, "close")
const lines = createInterface({ input: server.stdout })
const startup = setTimeout(() => server.kill(), 15_000)
let url
let password
try {
  for await (const line of lines) {
    if (line.startsWith("server listening on ")) url = line.split(" ").at(-1)
    if (line.startsWith("server password ")) password = line.split(" ").at(-1)
    if (url && password) break
  }
  clearTimeout(startup)
  assert.ok(url && password, "OpenCode did not start the isolated server")
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`, "content-type": "application/json" }
  const api = async (route, body) => {
    const response = await fetch(url + route, {
      headers,
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    assert.ok(response.ok, `${route} returned ${response.status}`)
    return response.status === 204 ? undefined : (await response.json()).data
  }
  let ready = false
  for (let attempt = 0; attempt < 100; attempt++) {
    const plugins = await api("/api/plugin")
    if (plugins.some(entry => entry.id === "canopus-command-test" && entry.state.status === "active")) {
      ready = true
      break
    }
    await delay(100)
  }
  assert.ok(ready, "Canopus did not load in the isolated server")
  const profile = await api("/api/agent/build")
  assert.ok(profile.permissions.some(entry => entry.action === "shell" && entry.resource === "*" && entry.effect === "allow"))
  const session = await api("/api/session", { title: "Command policy test", agent: "build", permissions: [allowShell] })
  assert.deepEqual(session.permissions, [allowShell])
  await api(`/api/session/${session.id}/command`, { name: "check-command-policy", text: "" })
  const results = JSON.parse(readFileSync(dir("result.json"), "utf8"))
  for (const result of results.slice(0, 3)) {
    assert.ok(result.reason?.includes(rule), result.reason)
    assert.deepEqual(result.progress, [], "a refused command produced no shell ID")
  }
  assert.match(results[3].reason, /надёжно разобрать/)
  assert.deepEqual(results[3].progress, [])
  assert.equal(results[4].reason, undefined)
  assert.ok(results[4].progress.some(event => event.shellID))
  assert.equal(existsSync(dir("project/forbidden-marker")), false)
  assert.equal(existsSync(dir("project/prefix-marker")), false)
  assert.equal(existsSync(dir("project/allowed-marker")), true)
  console.log("canopus-command-native.test ok")
} finally {
  clearTimeout(startup)
  lines.close()
  server.kill()
  await closed
  rmSync(root, { recursive: true, force: true })
}
