import { statSync } from 'node:fs'
import { isPathInside, localDirectoryForMissingProject } from './core.js'

function isDirectory(path) {
  if (typeof path !== 'string' || path === '') return false
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Install the serial `agent/created` listener that maps a synced session's
 * missing foreign working directory to this machine's workspace directory.
 */
export function installCwdRemap(ctx, { router, log }) {
  return ctx.on('agent/created', async ({ agent, signal }) => {
    const session = agent?.session
    if (session === undefined) return
    let workspacePath
    try {
      workspacePath = await router.workspacePathForSession(agent.id)
    } catch (error) {
      router.recordError(`locate workspace for agent ${String(agent.id)}`, error)
      return
    }
    if (workspacePath === undefined || !isDirectory(workspacePath)) return
    const current = ctx.workingDirectory.get(session)
    if (isDirectory(current)) return
    const headerCwd = session.header.cwd
    if (isDirectory(headerCwd)) return
    let desired = localDirectoryForMissingProject({ current, headerCwd, localDir: workspacePath })
    if (!isDirectory(desired)) desired = workspacePath
    if (desired === current) return
    try {
      await ctx.workingDirectory.set(agent, desired, signal)
      log.info(`remapped session ${String(agent.id)} working directory to ${desired} (was ${String(current)})`)
    } catch (error) {
      throw new Error(
        `workspace-sync: session ${String(agent.id)} came from another path (${String(headerCwd)}), `
        + `and its local workspace directory ${workspacePath} could not be selected: ${error?.message ?? error}`,
        { cause: error },
      )
    }
  })
}

export { isDirectory }
