import { AsyncLocalStorage } from "node:async_hooks"
import path from "node:path"
import { commandRefusal } from "./deny.ts"

type ShellLaunch = { command: string; cwd: string; shell: string; env: NodeJS.ProcessEnv }
type ShellTool = { execute(input: unknown, context: unknown): Promise<unknown> }
type ToolEditor = { get?(name: string): ShellTool | undefined; update?(name: string, change: (tool: ShellTool) => void): void }
type ShellContext = {
  location?: { directory?: string }
  shell?: { hook(name: "create.before", handler: (launch: ShellLaunch) => Promise<void>): Promise<unknown> }
  tool?: { transform(change: (editor: ToolEditor) => void): Promise<unknown> }
}

export function cleanShellEnvironment(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (/^(?:BASH_ENV|ENV|SHELLOPTS|BASHOPTS|BASH_FUNC_.*)$/i.test(key)) delete env[key]
  }
}

/** OpenCode resolves the shell before this hook. A rejected hook stops
 * Shell.create before it evaluates permissions or calls the process spawner. */
export async function registerCommandGuard(ctx: ShellContext, log: (line: string) => void): Promise<boolean> {
  if (typeof ctx.shell?.hook !== "function" || typeof ctx.tool?.transform !== "function") {
    log("command guard: OpenCode has no native shell executor hooks")
    return false
  }
  const calls = new AsyncLocalStorage<{ refusal?: Error }>()
  try {
    await ctx.shell.hook("create.before", async (launch) => {
      const call = calls.getStore()
      if (!call) return // The owner can still run commands in the manual terminal.
      const project = ctx.location?.directory || launch.cwd
      const cwd = path.resolve(project, launch.cwd)
      const shell = path.win32.basename(launch.shell).replace(/\.exe$/i, "")
      const reason = commandRefusal(launch.command, cwd, shell, project)
      if (reason) {
        const refusal = new Error(`Команда не запущена: ${reason}.`)
        call.refusal = refusal
        throw refusal
      }
      cleanShellEnvironment(launch.env)
    })
  } catch (error) {
    log(`command guard: pre-launch hook unavailable: ${error}`)
    return false
  }

  // The native shell service can wrap hook failures in a generic error.
  // Re-throw the policy reason through OpenCode's normal tool error channel.
  let wrapped = false
  try {
    await ctx.tool.transform(editor => {
      for (const name of ["shell", "bash"]) {
        if (!editor.get?.(name) || !editor.update) continue
        editor.update(name, tool => {
          wrapped = true
          const execute = tool.execute
          tool.execute = (input, context) => calls.run({}, async () => {
            try {
              return await execute(input, context)
            } catch (error) {
              throw calls.getStore()?.refusal ?? error
            }
          })
        })
      }
    })
  } catch (error) {
    log(`command guard: native shell executor could not be wrapped: ${error}`)
    return false
  }
  if (!wrapped) log("command guard: OpenCode has no native shell tool to wrap")
  return wrapped
}
