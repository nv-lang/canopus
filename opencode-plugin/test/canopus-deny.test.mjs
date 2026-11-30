import { writeFixtureFile } from "./fixture-settings.mjs"
// Self-test of the project's deny rules for canopus_watch (plan 002.7, item 6; node >= 24):  node test/canopus-deny.test.mjs
// canopus_watch runs its command in the OpenCode server, outside the window's permissions; so the command is checked
// against permissions.deny of the project's .claude/settings.json (from the tab's directory up to the git root).
// Bash(prefix:*) / PowerShell(prefix:*) -- a command prefix, checked on the whole command and on every subcommand
// (&&, ||, ;, |, newline, the body of bash -c / sh -c, $(...)); Read(glob) -- a command naming a matching file.
// Harmless commands pass. No settings file -- no check; an unreadable one -- refusal.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const tmp = mkdtempSync(path.join(os.tmpdir(), "canopus-deny-"))
process.env.XDG_DATA_HOME = tmp
;await (await import("./test-home.mjs")).configureTestHome(path.join(process.env.XDG_DATA_HOME, "opencode"))
const d = await import("../deny.ts")
let fail = 0
const cell = (name, ok, detail) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " :: " + detail}`)
  if (!ok) fail++
}

// the deny list of the nova project (copied, not read from nova)
const NOVA_DENY = ["Read(./**/.env*)", "Read(./**/*.pem)", "Read(./**/*.key)", "Read(./**/*.p12)", "Read(./**/*.pfx)", "Read(./**/id_rsa*)", "Read(./**/id_ed25519*)", "Bash(git reset --hard:*)", "Bash(git clean -fd:*)", "PowerShell(git reset --hard:*)", "PowerShell(git clean -fd:*)"]
const repo = path.join(tmp, "repo")
const sub = path.join(repo, "scripts", "deep")
mkdirSync(path.join(repo, ".git"), { recursive: true })
mkdirSync(path.join(repo, ".claude"), { recursive: true })
mkdirSync(sub, { recursive: true })
writeFixtureFile(path.join(repo, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(git status:*)"], deny: NOVA_DENY } }))

// 1. harmless commands pass
for (const c of ["bash scripts/gate.sh", "gh run list", "git status", "until [ -f x ]; do sleep 30; done", "git log --oneline -3 2>&1 | tail -1", "cat notes.env README.md", "git -C ../wt diff --stat", "echo hard reset"])
  cell(`passes: ${c}`, d.watchRefusal(c, repo) === undefined, d.watchRefusal(c, repo))

// 2. denied commands, whole and by subcommand, each naming its rule
const refused = [
  ["git reset --hard", "Bash(git reset --hard:*)"],
  ["git reset --hard origin/main", "Bash(git reset --hard:*)"],
  ["git status && git reset --hard HEAD~1", "Bash(git reset --hard:*)"],
  ["false || git clean -fdx", "Bash(git clean -fd:*)"],
  ["git status; git clean -fd", "Bash(git clean -fd:*)"],
  ["echo y | git reset --hard", "Bash(git reset --hard:*)"],
  ["echo a\ngit reset --hard", "Bash(git reset --hard:*)"],
  ["bash -c 'git reset --hard'", "Bash(git reset --hard:*)"],
  ['sh -c "cd x && git clean -fd"', "Bash(git clean -fd:*)"],
  ["until [ -f x ]; do sleep 1; done; git reset --hard", "Bash(git reset --hard:*)"],
  ["git -C ../wt reset --hard", "Bash(git reset --hard:*)"],
  ["FOO=1 timeout 60 git reset --hard", "Bash(git reset --hard:*)"],
  ["echo $(git reset --hard)", "Bash(git reset --hard:*)"],
  ["cat .env", "Read(./**/.env*)"],
  ["grep TOKEN config/.env.local", "Read(./**/.env*)"],
  ["openssl x509 -in certs/server.pem -noout", "Read(./**/*.pem)"],
  ["cp ~/.ssh/id_ed25519 /tmp/x", "Read(./**/id_ed25519*)"],
  ["bash -c 'cat secrets/app.key'", "Read(./**/*.key)"],
]
for (const [c, rule] of refused) {
  const r = d.watchRefusal(c, repo) ?? ""
  cell(`refused: ${JSON.stringify(c)} -> ${rule}`, /не поставлено/.test(r) && r.includes(`«${rule}»`), r)
}
const subText = d.watchRefusal("git status && git reset --hard HEAD~1", repo)
cell("the refusal names the matching subcommand", /подкоманда «git reset --hard HEAD~1»/.test(subText ?? ""), subText)

// 3. where the rules come from: the tab's directory up to the git root
cell("found from a subdirectory of the repository", /Bash\(git reset --hard/.test(d.watchRefusal("git reset --hard", sub) ?? ""), d.watchRefusal("git reset --hard", sub))
const bare = path.join(tmp, "bare", "repo2")
mkdirSync(path.join(bare, ".git"), { recursive: true })
cell("no settings file -> no check", d.watchRefusal("git reset --hard", bare) === undefined, d.watchRefusal("git reset --hard", bare))
const nested = path.join(repo, "nested")
mkdirSync(path.join(nested, ".git"), { recursive: true })
cell("the walk stops at the git root (a nested repository does not see the outer settings)", d.watchRefusal("git reset --hard", nested) === undefined, d.watchRefusal("git reset --hard", nested))
const broken = path.join(tmp, "broken")
mkdirSync(path.join(broken, ".git"), { recursive: true })
mkdirSync(path.join(broken, ".claude"), { recursive: true })
writeFixtureFile(path.join(broken, ".claude", "settings.json"), "{ not json")
cell("an unreadable settings file refuses (silently skipping it would drop every rule)", /не читается/.test(d.watchRefusal("git status", broken) ?? ""), d.watchRefusal("git status", broken))
const all = path.join(tmp, "all")
mkdirSync(path.join(all, ".git"), { recursive: true })
mkdirSync(path.join(all, ".claude"), { recursive: true })
writeFixtureFile(path.join(all, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash", "WebFetch(domain:example.com)"] } }))
cell("a bare Bash rule denies every command", /«Bash»/.test(d.watchRefusal("git status", all) ?? ""), d.watchRefusal("git status", all))

// 4. the pattern forms
cell("`*` inside a pattern is a wildcard", d.commandMatches("npm run *:*", "npm run build --watch") && !d.commandMatches("npm run *:*", "npm test"), "wildcard")
cell("without `:*` the command must match whole", d.commandMatches("git push", "git push") && !d.commandMatches("git push", "git push --force"), "exact")
cell("a path rule from the project root", d.pathMatches("./secrets/**", "secrets/a/b.txt", repo, repo) && !d.pathMatches("./secrets/**", "public/a.txt", repo, repo), "rooted")

// 5. The same policy applies at tool admission and to saved work at dispatch.
const policyFile = path.join(repo, ".claude", "settings.json")
const markerRule = "Bash(touch forbidden-marker:*)"
const markerPolicy = { permissions: { allow: ["Bash(touch:*)"], deny: [markerRule] } }
const setPolicy = policy => writeFixtureFile(policyFile, JSON.stringify(policy))
setPolicy(markerPolicy)
mkdirSync(path.join(sub, ".claude"))
writeFixtureFile(path.join(sub, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: [] } }))
assert.match(d.commandRefusal("touch forbidden-marker", sub), /обязательный запрет/)
assert.match(d.commandRefusal("touch forbidden-marker", bare, "bash", repo), /обязательный запрет/)
const watch = await import("../watch.ts")
const { makeTools } = await import("../core.ts")
const card = { session: "ses347", role: "worker", project: "fixture", directory: repo }
const tool = makeTools({ projects: [], defaultDir: repo, touch: async () => card }).find(t => t.name === "canopus_watch")
const blocked = [
  "touch forbidden-marker",
  "touch prefix-marker && touch forbidden-marker",
  'printf "%s" "$(touch forbidden-marker)"',
  'printf "%s" "\`touch forbidden-marker\`"',
  "sh -c 'true; touch forbidden-marker'",
  "(touch forbidden-marker)",
  "eval 'touch forbidden-marker'",
  "command -- touch for'bidden'-marker",
]
for (const command of blocked) {
  const result = await tool.execute({ command }, card.session)
  assert.ok(result.content.includes(markerRule), result.content)
}
const unsupported = "cat <<EOF\nsafe\nEOF"
assert.match((await tool.execute({ command: unsupported }, card.session)).content, /надёжно разобрать/)
assert.match(d.commandRefusal("touch forb[i]dden-marker", repo), /надёжно разобрать/)
assert.match(d.commandRefusal("printf safe", repo, "pwsh"), /неподдерживаемая оболочка/)
assert.equal(watch.watchesOf(card.session).length, 0)

// This work could have been saved on a previous server or before a policy change.
setPolicy({ permissions: { allow: markerPolicy.permissions.allow } })
await tool.execute({ command: blocked[1], machine: true }, card.session)
setPolicy(markerPolicy)
const notifications = []
const post = (record, message) => notifications.push({ record, message })
watch.pollWatches(post)
assert.equal(notifications.length, 1)
assert.equal(notifications[0].record.pid, undefined)
assert.ok(notifications[0].message.includes(markerRule))
assert.equal(watch.machineQueue(card.project).length, 0)
assert.ok(!existsSync(path.join(repo, "prefix-marker")))
assert.ok(!existsSync(path.join(repo, "forbidden-marker")))
await tool.execute({ command: "touch allowed-marker" }, card.session)
for (let i = 0; i < 100 && notifications.length < 2; i++) {
  watch.pollWatches(post)
  await new Promise(resolve => setTimeout(resolve, 30))
}
assert.equal(notifications[1]?.record.code, 0)
assert.ok(existsSync(path.join(repo, "allowed-marker")))

rmSync(tmp, { recursive: true, force: true })
console.log(fail ? `canopus-deny.test: FAIL ${fail}` : "canopus-deny.test ok")
process.exit(fail ? 1 : 0)
