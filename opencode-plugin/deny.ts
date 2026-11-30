import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { inspectCommands, type CommandPart } from "./command-syntax.ts"

const SHELL_TOOLS = new Set(["Bash", "PowerShell"])
const PATH_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS"])

type DenyRules = { root: string; rules: string[] }

/** Collect project denies up to the nearest Git root. A nested file
 * may add rules, including an empty list, but cannot shadow a parent rule. */
function projectDeny(dir: string): DenyRules[] {
  let d = realpathSync(dir)
  const found: DenyRules[] = []
  for (;;) {
    const file = path.join(d, ".claude", "settings.json")
    let raw: string | undefined
    try {
      if (!statSync(file).isFile()) throw new Error("not a regular settings file")
      raw = readFileSync(file, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("файл прав проекта не читается")
    }
    if (raw !== undefined) {
      let j: any
      try { j = JSON.parse(raw.replace(/^\uFEFF/, "")) } catch { throw new Error("файл прав проекта не читается как JSON") }
      if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("файл прав проекта не читается как JSON")
      const rules = j.permissions?.deny
      if ((j.permissions !== undefined && (!j.permissions || typeof j.permissions !== "object" || Array.isArray(j.permissions))) ||
          (rules !== undefined && (!Array.isArray(rules) || rules.some(r => typeof r !== "string" || !parseRule(r))))) {
        throw new Error("некорректный список permissions.deny в файле прав проекта")
      }
      if (rules?.length) found.push({ root: d, rules })
    }
    if (existsSync(path.join(d, ".git"))) return found
    const up = path.dirname(d)
    if (up === d || !hasGitAbove(up)) return found
    d = up
  }
}

function hasGitAbove(dir: string): boolean {
  for (let d = dir; ; d = path.dirname(d)) {
    if (existsSync(path.join(d, ".git"))) return true
    if (path.dirname(d) === d) return false
  }
}

// --- разбор команды ---

const LEAD_WORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "(", "time", "nohup", "command", "exec", "env", "sudo", "builtin"])
const SHELLS = /^(?:bash|sh|dash)$/i

/** Слова подкоманды без ведущих ключевых слов, присваиваний `X=1` и обёрток (`timeout 60`, `env`, `nohup`); у git —
 *  без глобальных ключей (`-C <дерево>`, `-c k=v`, `--git-dir=…`): `git -C wt reset --hard` — тот же `git reset --hard`. */
function coreWords(words: string[]): string[] {
  let w = words.map((x) => x.replace(/^[({]+/, "")).filter(Boolean)
  for (;;) {
    if (!w.length) return w
    const head = executable(w[0])
    if (LEAD_WORDS.has(head)) {
      const wrapper = head
      w = w.slice(1)
      if (w[0] === "--") w = w.slice(1)
      else if (wrapper === "command" && w[0] === "-p") w = w.slice(1)
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1)
    else if (head === "timeout") {
      w = w.slice(1)
      while (w.length) {
        const option = w[0]
        if (option === "--") { w = w.slice(1); break }
        if (/^(?:-s|-k|--signal|--kill-after)$/.test(option)) w = w.slice(2)
        else if (/^(?:--foreground|--preserve-status|--verbose|-v|--(?:signal|kill-after)=.+)$/.test(option)) w = w.slice(1)
        else break
      }
      if (w.length && /^\d+(?:\.\d+)?[smhd]?$/.test(w[0])) w = w.slice(1)
    } else break
  }
  while (w.length && /^[)}]+$/.test(w[w.length - 1])) w = w.slice(0, -1)
  if (w.length && /(?:^|[\\/])git(?:\.exe)?$/i.test(w[0])) {
    const out = ["git"]
    let i = 1
    for (; i < w.length; i++) {
      if (w[i] === "-C" || w[i] === "-c" || w[i] === "--git-dir" || w[i] === "--work-tree" || w[i] === "--namespace") i++
      else if (/^--(?:git-dir|work-tree|namespace)=/.test(w[i]) || w[i] === "--no-pager" || w[i] === "-P" || w[i] === "--paginate" || w[i] === "-p" || w[i] === "--bare" || w[i] === "--no-replace-objects" || w[i] === "--literal-pathspecs") continue
      else break
    }
    return [...out, ...w.slice(i)]
  }
  return w
}

const executable = (name: string) => name.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "")
const OTHER_SHELLS = /^(?:pwsh|powershell|cmd|fish|csh|tcsh|nu|zsh|ksh)$/i

function collect(command: string, depth = 0): { parts: CommandPart[]; uncertain?: string; expansion?: string } {
  if (depth > 24) return { parts: [], uncertain: "слишком глубокая вложенность" }
  const result = inspectCommands(command)
  for (const part of [...result.parts]) {
    const words = coreWords(part.words)
    const head = executable(words[0] ?? "")
    const dynamicCommand = head !== "[" && /^[-~]|[$`*?{\[]/.test(words[0] ?? "")
    if (dynamicCommand || /^(?:source|\.|alias|unalias|trap|enable|hash|shopt|coproc|function|xargs|busybox)$/i.test(head) ||
        part.words.some(word => /^(?:BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PATH|IFS)=/.test(word))) {
      result.uncertain ??= "динамический выбор команды или изменение среды оболочки"
    }
    const args = words.slice(1)
    if (head === "find" && args.some(a => /^-(?:exec|ok)(?:dir)?$/.test(a))) {
      result.uncertain ??= "find запускает команду с динамическими аргументами"
    }
    if (OTHER_SHELLS.test(head)) {
      // A literal Windows batch file is an executable file, like a Bash script by path.
      if (!(head.toLowerCase() === "cmd" && args.length === 2 && /^\/c$/i.test(args[0]) && /^[\w .:/\\-]+\.(?:bat|cmd)$/i.test(args[1]))) {
        result.uncertain ??= "вызов неподдерживаемой оболочки"
      }
    }
    let nested: string | undefined
    if (SHELLS.test(head)) {
      const flag = args.findIndex(a => /^-[A-Za-z]*c[A-Za-z]*$/.test(a))
      if (flag !== -1 && /^-[eu]*c[eu]*$/.test(args[flag]) &&
          args[flag + 1] !== undefined && args.slice(0, flag).every(a => /^-[eu]+$/.test(a))) {
        nested = args[flag + 1]
        if (/[$`]/.test(nested) && result.expansion) result.uncertain ??= "динамическое тело вложенной оболочки"
      } else if (flag !== -1 || !args[0] || args[0].startsWith("-") || /[$`]/.test(args[0])) {
        result.uncertain ??= "вложенная оболочка без статического скрипта"
      }
    } else if (head === "eval") {
      nested = args.join(" ")
      if (result.expansion) result.uncertain ??= "динамическое тело eval"
    }
    if (nested !== undefined) {
      const inner = collect(nested, depth + 1)
      result.parts.push(...inner.parts)
      result.uncertain ??= inner.uncertain
      result.expansion ??= inner.expansion
    }
  }
  return result
}

// --- сверка с правилами ---

const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
const norm = (s: string) => s.trim().replace(/\s+/g, " ")

/** Правило вида `Tool(spec)` или голое `Tool`. */
function parseRule(rule: string): { tool: string; spec?: string } | undefined {
  const m = /^\s*([A-Za-z][A-Za-z0-9_]*)\s*(?:\((.*)\))?\s*$/s.exec(rule)
  return m ? { tool: m[1], spec: m[2] } : undefined
}

/** Совпадение строки команды с шаблоном Bash(…): `x:*` — префикс, `*` — подстановка, иначе — целиком. */
export function commandMatches(spec: string, command: string): boolean {
  let s = norm(spec)
  const prefix = s.endsWith(":*")
  if (prefix) s = s.slice(0, -2)
  const re = new RegExp(`^${s.split("*").map(esc).join(".*")}${prefix ? "" : "$"}`, process.platform === "win32" ? "i" : "")
  return re.test(norm(command))
}

/** Глоб пути → регулярное выражение (`**` — любые каталоги, `*` — в пределах имени, `?` — один знак). */
function globRe(glob: string): RegExp {
  let r = ""
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === "*" && glob[i + 1] === "*") {
      i++
      if (glob[i + 1] === "/") {
        i++
        r += "(?:.*/)?"
      } else r += ".*"
    } else if (ch === "*") r += "[^/]*"
    else if (ch === "?") r += "[^/]"
    else r += esc(ch)
  }
  return new RegExp(`^${r}$`, process.platform === "win32" ? "i" : "")
}

/** Путь-токен подходит под глоб правила Read(…). `./**\/x`, `**\/x` — x в любом месте (сверяются хвосты пути);
 *  прочие — путь от корня проекта (`./a/b`, `/a/b` — от корня, `//abs` — абсолютный, `~/` — домашний). */
export function pathMatches(spec: string, token: string, root: string, cwd: string, home = process.env.USERPROFILE || process.env.HOME || ""): boolean {
  const slash = (p: string) => p.replace(/\\/g, "/")
  const tok = slash(token)
  const anywhere = /^(?:\.\/)?\*\*\//.exec(spec)
  if (anywhere) {
    const rest = spec.slice(anywhere[0].length)
    const re = globRe(rest)
    const parts = tok.split("/").filter(Boolean)
    const n = rest.split("/").filter(Boolean).length
    for (let k = Math.max(1, n); k <= parts.length; k++) if (re.test(parts.slice(-k).join("/"))) return true
    return false
  }
  let base = root
  let pat = spec
  if (pat.startsWith("//")) {
    base = ""
    pat = pat.slice(1)
  } else if (pat.startsWith("~/")) {
    base = home
    pat = pat.slice(2)
  } else pat = pat.replace(/^\.?\//, "")
  const abs = slash(path.resolve(cwd, tok.startsWith("~/") ? path.join(home, tok.slice(2)) : tok))
  const target = base ? slash(path.relative(base, abs)) : abs
  if (base && (target === ".." || target.startsWith("../") || path.isAbsolute(target))) return false
  return globRe(pat).test(target)
}

/** Mandatory checks for callers that own the process or the native permission decision. */
export function commandRefusal(command: string, cwd: string, shell = "bash", projectDir = cwd): string | undefined {
  try {
    if (!SHELLS.test(shell)) return "неподдерживаемая оболочка"
    if (!command.trim()) return "команда пуста"
    const realCwd = realpathSync(cwd)
    const policies = projectDeny(projectDir)
    if (path.resolve(projectDir) !== path.resolve(cwd)) policies.push(...projectDeny(cwd))
    const { parts, uncertain, expansion } = collect(command)
    let checkedRules = false
    let pathRules = false
    for (const policy of policies) for (const rule of policy.rules) {
      const r = parseRule(rule)!
      const reason = `обязательный запрет проекта «${rule}» (permissions.deny)`
      if (SHELL_TOOLS.has(r.tool)) {
        checkedRules = true
        if (r.spec === undefined || commandMatches(r.spec, command)) return reason
        for (const part of parts) {
          const core = coreWords(part.words)
          const candidates = [part.source, part.words.join(" "), core.join(" ")]
          if (core.length) candidates.push([executable(core[0]), ...core.slice(1)].join(" "))
          if (candidates.some(candidate => commandMatches(r.spec!, candidate))) {
            return `${reason}${norm(part.source) !== norm(command) ? `, подкоманда «${part.source.slice(0, 200)}»` : ""}`
          }
        }
      } else if (PATH_TOOLS.has(r.tool) && r.spec) {
        checkedRules = pathRules = true
        for (const part of parts) for (const token of [...part.words, ...part.paths]) {
          const value = token.slice(token.lastIndexOf("=") + 1)
          if (pathMatches(r.spec, token, policy.root, realCwd) ||
              (value !== token && value && pathMatches(r.spec, value, policy.root, realCwd))) return reason
        }
      }
    }
    if (uncertain || (checkedRules && expansion)) return `команду нельзя надёжно разобрать: ${uncertain ?? expansion}`
    if (pathRules && parts.some(part => ["cd", "pushd", "popd"].includes(coreWords(part.words)[0]))) {
      return "команду нельзя надёжно сверить с правилами путей: она меняет рабочий каталог"
    }
    return undefined
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ? "рабочий каталог недоступен" : (error as Error).message
    return `проверка команды недоступна: ${reason}`
  }
}

export function watchRefusal(command: string, cwd: string): string | undefined {
  const refusal = commandRefusal(command, cwd)
  return refusal && `Наблюдение не поставлено: ${refusal}.`
}
