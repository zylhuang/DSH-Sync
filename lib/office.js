import {
  officeKitOutputRootForWorkspace,
  pathKey,
} from './core.js'

/**
 * Route OfficeKit's per-session conversion/recalculation outputs into the
 * owning workspace's `.dsh`.
 *
 * The official provider owns one OutputStore rooted at
 * `<DSH_HOME>/office-kit/outputs` and saves with a session owner id. Replacing
 * that store with a small router gives each workspace its own official
 * OutputStore rooted at `<workspace>/.dsh/office-kit/outputs`, preserving the
 * provider's file naming, byte budget, retention, session release, and disposal
 * semantics. The public `outputDirectory` value is deliberately left untouched
 * so the document tool's host-access check keeps its original meaning.
 */
export class OfficeOutputsSync {
  constructor(ctx, { router, log, config }) {
    this.ctx = ctx
    this.router = router
    this.log = log
    this.config = config
    this.installed = false
    this.stores = new Map()
    this.ownerStores = new Map()
    this.stats = {
      workspaceSaves: 0,
      centralSaves: 0,
      saveFallbacks: 0,
      releases: 0,
      workspaceStores: 0,
      errors: [],
    }
  }

  install() {
    if (this.installed) return
    const service = this.ctx.get('officeKit')
    if (service === undefined || service === null || service.constructor?.name !== 'OfficeKit') return
    const original = service.outputs
    if (original === undefined || original === null
      || original.constructor?.name !== 'OutputStore'
      || typeof original.save !== 'function'
      || typeof original.release !== 'function'
      || typeof original.dispose !== 'function') return
    this.service = service
    this.originalOutputs = original
    this.OutputStore = original.constructor
    this.original = {
      save: original.save.bind(original),
      release: original.release.bind(original),
      dispose: original.dispose.bind(original),
    }
    service.outputs = {
      save: (owner, name, data) => this.save(owner, name, data),
      release: owner => this.release(owner),
      dispose: () => this.disposeAll(),
    }
    this.installed = true
  }

  restore() {
    if (!this.installed) return
    // Keep the provider running with its original store. Workspace stores and
    // their output files are left to the same retention and disposal rules;
    // this avoids invalidating paths that a document tool just returned.
    try {
      this.service.outputs = this.originalOutputs
    } catch {}
    this.installed = false
  }

  recordError(context, error) {
    const message = `${context}: ${error?.message ?? error}`
    this.stats.errors.push({ at: new Date().toISOString(), message })
    if (this.stats.errors.length > 20) this.stats.errors.shift()
    this.log.warn(message)
  }

  async save(owner, name, data) {
    let workspacePath
    try {
      workspacePath = await this.router.workspacePathForSession(String(owner))
    } catch (error) {
      this.recordError(`resolve Office output workspace for session ${String(owner)}`, error)
    }
    if (workspacePath === undefined) {
      this.stats.centralSaves += 1
      return this.original.save(owner, name, data)
    }
    try {
      const store = this.storeForWorkspace(workspacePath)
      const saved = await store.save(owner, name, data)
      this.trackOwner(owner, store)
      this.stats.workspaceSaves += 1
      return saved
    } catch (error) {
      this.stats.saveFallbacks += 1
      this.recordError(`save Office output for session ${String(owner)} in ${workspacePath}; using the official output store`, error)
      return this.original.save(owner, name, data)
    }
  }

  release(owner) {
    const key = String(owner)
    const stores = this.ownerStores.get(key)
    this.ownerStores.delete(key)
    const targets = new Set([this.originalOutputs, ...(stores ?? [])])
    this.stats.releases += 1
    return Promise.allSettled([...targets].map(store => store.release(owner))).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') {
          this.recordError(`release Office outputs for session ${key}`, result.reason)
        }
      }
    })
  }

  storeForWorkspace(workspacePath) {
    const key = pathKey(workspacePath)
    let store = this.stores.get(key)
    if (store === undefined) {
      const options = this.originalOutputs.options
      if (options === undefined) {
        throw new Error('OfficeKit OutputStore does not expose its retention options')
      }
      store = new this.OutputStore({
        root: officeKitOutputRootForWorkspace(workspacePath),
        retentionMs: options.retentionMs,
        maxBytes: options.maxBytes,
      }, message => this.log.warn(message))
      this.stores.set(key, store)
      this.stats.workspaceStores = this.stores.size
    }
    return store
  }

  trackOwner(owner, store) {
    const key = String(owner)
    let stores = this.ownerStores.get(key)
    if (stores === undefined) {
      stores = new Set()
      this.ownerStores.set(key, stores)
    }
    stores.add(store)
  }

  async disposeWorkspaces() {
    const stores = [...this.stores.values()]
    this.stores.clear()
    this.ownerStores.clear()
    this.stats.workspaceStores = 0
    const results = await Promise.allSettled(stores.map(store => store.dispose()))
    for (const result of results) {
      if (result.status === 'rejected') {
        this.recordError('dispose workspace Office output store', result.reason)
      }
    }
  }

  disposeAll() {
    if (this.disposeAllPromise === undefined) {
      this.disposeAllPromise = (async () => {
        await this.disposeWorkspaces()
        await this.original.dispose()
      })()
    }
    return this.disposeAllPromise
  }

  status() {
    return {
      ...this.stats,
      installed: this.installed,
    }
  }
}
