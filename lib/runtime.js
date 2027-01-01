import { mkdirSync } from 'node:fs'
import {
  spillRootForWorkspace,
  spillSessionDirForWorkspace,
} from './core.js'

const SPILL_RETRIEVAL_HINT = 'Use read with offset/limit, or grep this path to search within it.'

/**
 * Route session-owned runtime spill files into the owning workspace's `.dsh`.
 *
 * DSH writes two different kinds of temporary runtime data for a session:
 *
 * - `ctx.spillStore.saveText()` stores oversized tool results and full session
 *   reference transcripts. The official write happens asynchronously, so the
 *   owning workspace is resolved from `input.owner.sessionId`.
 * - `ctx.subprocess.spawn()` creates a spill directory lazily for complete
 *   stdout/stderr of bash/pwsh-style tools. The official service takes one
 *   mutable `internals.spillDir` for the whole host, so the wrapper selects the
 *   directory synchronously for each spawn from the active agent's session and
 *   restores the previous value immediately afterwards.
 *
 * When no project workspace can be resolved, the official providers are left
 * untouched and keep their original behavior for central/legacy sessions.
 */
export class RuntimeFilesSync {
  constructor(ctx, { router, spillLocal, log, config }) {
    this.ctx = ctx
    this.router = router
    this.spillLocal = spillLocal
    this.log = log
    this.config = config
    this.installed = false
    this.spillStorePatched = false
    this.subprocessPatched = false
    this.stats = {
      workspaceSpills: 0,
      centralSpills: 0,
      spillFallbacks: 0,
      workspaceSubprocessSpawns: 0,
      centralSubprocessSpawns: 0,
      subprocessFallbacks: 0,
      errors: [],
    }
  }

  install() {
    this.patchSpillStore()
    this.patchSubprocess()
    this.installed = this.spillStorePatched || this.subprocessPatched
  }

  restore() {
    if (this.spillStorePatched) {
      try {
        delete this.spillStore.saveText
      } catch {}
      this.spillStorePatched = false
    }
    if (this.subprocessPatched) {
      try {
        delete this.subprocess.spawn
      } catch {}
      this.subprocessPatched = false
    }
    this.installed = false
  }

  recordError(context, error) {
    const message = `${context}: ${error?.message ?? error}`
    this.stats.errors.push({ at: new Date().toISOString(), message })
    if (this.stats.errors.length > 20) this.stats.errors.shift()
    this.log.warn(message)
  }

  activeSessionId() {
    try {
      return this.ctx.get('agents')?.currentInitiator?.()?.id
    } catch {
      return undefined
    }
  }

  patchSpillStore() {
    if (this.spillStorePatched) return
    const store = this.ctx.get('spillStore')
    if (store === undefined || store === null
      || store.constructor?.name !== 'LocalSpillStore'
      || typeof store.saveText !== 'function') return
    if (typeof this.spillLocal?.saveTextFile !== 'function') {
      this.log.warn('official spill-local module is unavailable; tool spill files keep their default location')
      return
    }
    this.spillStore = store
    this.originalSpillSave = store.saveText.bind(store)
    const sync = this
    store.saveText = async function saveText(input) {
      const sessionId = input?.owner?.sessionId
      let workspacePath
      if (sessionId !== undefined) {
        try {
          workspacePath = await sync.router.workspacePathForSession(String(sessionId))
        } catch (error) {
          sync.recordError(`resolve spill workspace for session ${String(sessionId)}`, error)
        }
      }
      if (workspacePath === undefined) {
        sync.stats.centralSpills += 1
        return sync.originalSpillSave(input)
      }
      try {
        // Use the official store implementation so the naming, uniqueness,
        // exclusive create, and owner-only permissions stay exactly native.
        const saved = await sync.spillLocal.saveTextFile({
          root: spillRootForWorkspace(workspacePath),
          sessionId: String(sessionId),
          suggestedName: input.suggestedName,
          content: input.content,
        })
        sync.stats.workspaceSpills += 1
        return {
          locator: saved.path,
          bytes: saved.bytes,
          retrievalHint: SPILL_RETRIEVAL_HINT,
        }
      } catch (error) {
        sync.stats.spillFallbacks += 1
        sync.recordError(`store spill for session ${String(sessionId)} in ${workspacePath}; using the default spill root`, error)
        return sync.originalSpillSave(input)
      }
    }
    this.spillStorePatched = true
  }

  patchSubprocess() {
    if (this.subprocessPatched) return
    const service = this.ctx.get('subprocess')
    if (service === undefined || service === null
      || service.constructor?.name !== 'LocalSubprocessRuntime'
      || typeof service.spawn !== 'function'
      || !('internals' in service)) return
    this.subprocess = service
    this.originalSpawn = service.spawn.bind(service)
    const sync = this
    service.spawn = function spawn(spec) {
      const sessionId = sync.activeSessionId()
      const workspacePath = sessionId === undefined
        ? undefined
        : sync.router.workspacePathForSessionSync(String(sessionId))
      if (workspacePath === undefined) {
        sync.stats.centralSubprocessSpawns += 1
        return sync.originalSpawn(spec)
      }
      let spillDir
      try {
        spillDir = spillSessionDirForWorkspace(workspacePath, String(sessionId))
        mkdirSync(spillDir, { recursive: true, mode: 0o700 })
      } catch (error) {
        sync.stats.subprocessFallbacks += 1
        sync.recordError(`prepare subprocess spill directory for session ${String(sessionId)} in ${workspacePath}`, error)
        return sync.originalSpawn(spec)
      }
      const previous = service.internals
      try {
        service.internals = { ...previous, spillDir }
        sync.stats.workspaceSubprocessSpawns += 1
        return sync.originalSpawn(spec)
      } finally {
        service.internals = previous
      }
    }
    this.subprocessPatched = true
  }

  status() {
    return {
      ...this.stats,
      installed: this.installed,
      spillStorePatched: this.spillStorePatched,
      subprocessPatched: this.subprocessPatched,
    }
  }
}
