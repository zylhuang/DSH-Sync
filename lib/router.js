import { existsSync, mkdirSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  findWorkspaceForCwd,
  pathKey,
  sessionRootForWorkspace,
  workspaceInfoFromRegistry,
} from './core.js'

const CENTRAL = Symbol('central')
const MOUNT_REGISTRY = Symbol.for('dsh.workspace-sync.mounts.v1')

function mountRegistry() {
  globalThis[MOUNT_REGISTRY] ??= new Map()
  return globalThis[MOUNT_REGISTRY]
}

function isSemanticCreateError(error, seam) {
  if (error instanceof seam.SessionAlreadyExistsError) return true
  if (typeof error?.code === 'string' && (error.code.startsWith('SESSION_') || error.code.startsWith('SESSION.'))) return true
  return false
}

export class SyncRouter {
  constructor(ctx, { jsonl, seam, service, config, log }) {
    this.ctx = ctx
    this.jsonl = jsonl
    this.seam = seam
    this.service = service
    this.config = config
    this.log = log
    this.workspaces = []
    this.stores = new Map()
    this.infoByRoot = new Map()
    this.byId = new Map()
    this.locating = new Map()
    this.ready = Promise.resolve()
    this.refreshPromise = undefined
    this.reconcilePromise = undefined
    this.mounting = new Map()
    this.interval = undefined
    this.installed = false
    this.fields = ['create', 'open', 'stat', 'list', 'flush', 'reserveDeletion', 'drainFlushed']
    this.stats = {
      startedAt: new Date().toISOString(),
      createdInWorkspace: 0,
      createdCentral: 0,
      createFallbacks: 0,
      reconciledAttachments: 0,
      reindexedSessions: 0,
      listCalls: 0,
      lastListMs: 0,
      lastReconcileAt: undefined,
      errors: [],
    }
  }

  async install() {
    const { service } = this
    this.original = {
      create: service.create.bind(service),
      open: service.open.bind(service),
      stat: service.stat.bind(service),
      list: service.list.bind(service),
      flush: service.flush.bind(service),
      reserveDeletion: service.reserveDeletion.bind(service),
      drainFlushed: service.drainFlushed.bind(service),
    }
    this.patch()
    this.ready = this.refreshWorkspaces()
    await this.ready
    try {
      await this.reconcile()
    } catch (error) {
      this.recordError('initial reconcile', error)
    }
    const intervalMs = Number.isFinite(this.config.scanIntervalMs) && this.config.scanIntervalMs >= 1000
      ? Math.floor(this.config.scanIntervalMs)
      : 5000
    this.interval = setInterval(() => {
      void this.refreshWorkspaces()
        .then(() => this.reconcile())
        .catch((error) => this.recordError('periodic reconcile', error))
    }, intervalMs)
    this.interval.unref?.()
    this.installed = true
  }

  patch() {
    const router = this
    this.service.create = async function create(header, options) {
      await router.ready
      const id = header.id
      let target = await router.targetForCreate(header, options)
      router.byId.delete(id)
      if (target === CENTRAL || target === undefined) {
        const handle = await router.original.create(header, options)
        router.byId.set(id, CENTRAL)
        router.stats.createdCentral += 1
        return handle
      }
      try {
        const handle = await target.backend.create(header, options)
        router.byId.set(id, target)
        router.stats.createdInWorkspace += 1
        return handle
      } catch (error) {
        if (isSemanticCreateError(error, router.seam) || router.config.fallbackToCentral === false) throw error
        router.stats.createFallbacks += 1
        router.log.warn(`workspace backend refused create for ${String(id)} (${error?.message ?? error}); falling back to central storage`)
        const handle = await router.original.create(header, options)
        router.byId.set(id, CENTRAL)
        router.stats.createdCentral += 1
        return handle
      }
    }
    this.service.open = async function open(id, access, options) {
      await router.ready
      let owner = await router.locate(id)
      if (owner === undefined) throw new router.seam.SessionPersistenceNotFoundError(id)
      try {
        return owner === CENTRAL
          ? await router.original.open(id, access, options)
          : await owner.backend.open(id, access, options)
      } catch (error) {
        if (!(error instanceof router.seam.SessionPersistenceNotFoundError)) throw error
        router.byId.delete(id)
        owner = await router.locate(id)
        if (owner === undefined) throw error
        return owner === CENTRAL
          ? await router.original.open(id, access, options)
          : await owner.backend.open(id, access, options)
      }
    }
    this.service.stat = async function stat(id, options) {
      await router.ready
      let owner = await router.locate(id)
      if (owner === undefined) return undefined
      let snapshot = owner === CENTRAL
        ? await router.original.stat(id, options)
        : await owner.backend.stat(id, options)
      if (snapshot !== undefined) return snapshot
      router.byId.delete(id)
      owner = await router.locate(id)
      if (owner === undefined) return undefined
      snapshot = owner === CENTRAL
        ? await router.original.stat(id, options)
        : await owner.backend.stat(id, options)
      return snapshot
    }
    this.service.list = async function list(options) {
      await router.ready
      const started = Date.now()
      router.stats.listCalls += 1
      const stores = [...router.stores.values()]
      const projectResultsPromise = Promise.all(stores.map(async store => {
        try {
          return { store, snapshots: await store.backend.list(options) }
        } catch (error) {
          router.recordError(`list ${store.root}`, error)
          return { store, snapshots: [] }
        }
      }))
      const [central, projectResults] = await Promise.all([router.original.list(options), projectResultsPromise])
      const merged = new Map()
      for (const snapshot of central) {
        merged.set(snapshot.header.id, snapshot)
        router.byId.set(snapshot.header.id, CENTRAL)
      }
      let needsReconcile = false
      const registry = router.ctx.get('workspaceRegistry')
      for (const { store, snapshots } of projectResults) {
        for (const snapshot of snapshots) {
          merged.set(snapshot.header.id, snapshot)
          router.byId.set(snapshot.header.id, store)
          if (registry !== undefined && !needsReconcile && store.info !== undefined
            && snapshot.header.origin !== 'subagent' && (snapshot.header.delegationDepth ?? 0) <= 0) {
            const owner = registry.resolveBySession(snapshot.header.id)
            const workspace = registry.get(store.info.id)
            if (owner === undefined || (workspace !== undefined && String(owner.id) === String(workspace.id)
              && !workspace.sessionIds.includes(snapshot.header.id))) needsReconcile = true
          }
        }
      }
      router.stats.lastListMs = Date.now() - started
      if (needsReconcile) router.scheduleReconcile()
      return [...merged.values()]
    }
    this.service.flush = async function flush() {
      await router.ready
      const failures = []
      try {
        await router.original.flush()
      } catch (error) {
        failures.push(error)
      }
      for (const store of router.stores.values()) {
        try {
          await store.backend.flush()
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'workspace-sync: one or more persistence backends failed to flush')
    }
    this.service.reserveDeletion = async function reserveDeletion(id, options) {
      await router.ready
      const owner = await router.locate(id)
      if (owner === undefined || owner === CENTRAL) return router.original.reserveDeletion(id, options)
      const reservation = await owner.backend.reserveDeletion(id, options)
      return {
        async delete() {
          try {
            await reservation.delete()
          } finally {
            router.byId.delete(id)
          }
        },
        async release() {
          await reservation.release()
        },
        async [Symbol.asyncDispose]() {
          await reservation.release()
        },
      }
    }
    this.service.drainFlushed = function drainFlushed() {
      router.original.drainFlushed()
      for (const store of router.stores.values()) store.backend.drainFlushed()
    }
  }

  restore() {
    if (!this.installed && !this.interval) return
    if (this.interval !== undefined) clearInterval(this.interval)
    this.interval = undefined
    for (const field of this.fields) {
      try {
        delete this.service[field]
      } catch {}
    }
    this.installed = false
  }

  recordError(context, error) {
    const message = `${context}: ${error?.stack ?? error}`
    this.stats.errors.push({ at: new Date().toISOString(), message })
    if (this.stats.errors.length > 30) this.stats.errors.shift()
    this.log.warn(message)
  }

  async _refreshWorkspaces() {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return
    const infos = workspaceInfoFromRegistry(registry)
    this.workspaces = infos
    const nextByRoot = new Map()
    for (const info of infos) {
      info.rootKey = pathKey(info.root)
      nextByRoot.set(info.rootKey, info)
      if (existsSync(info.root)) {
        try {
          await this.mountStore(info, false)
        } catch (error) {
          this.recordError(`mount ${info.root}`, error)
        }
      }
    }
    this.infoByRoot = nextByRoot
    for (const store of this.stores.values()) {
      const info = nextByRoot.get(store.rootKey)
      if (info !== undefined) {
        store.info = info
        store.workspacePath = info.mainDir
      }
    }
  }

  refreshWorkspaces() {
    if (this.refreshPromise !== undefined) return this.refreshPromise
    this.refreshPromise = this._refreshWorkspaces().finally(() => {
      this.refreshPromise = undefined
    })
    return this.refreshPromise
  }

  async mountStore(info, createRoot) {
    const root = sessionRootForWorkspace(info.mainDir)
    const rootKey = pathKey(root)
    const inFlight = this.mounting.get(rootKey)
    if (inFlight !== undefined) {
      await inFlight
      const store = this.stores.get(rootKey)
      if (store !== undefined) {
        store.info = info
        store.workspacePath = info.mainDir
        return store
      }
    }
    if (createRoot) await mkdir(root, { recursive: true })
    else if (!existsSync(root)) throw new Error(`workspace session root does not exist: ${root}`)
    const work = (async () => {
      const registry = mountRegistry()
      let mounted = registry.get(rootKey)
      if (mounted === undefined) {
        const rootCtx = this.ctx[Symbol.for('cordis.root')] ?? this.ctx
        const scoped = rootCtx.isolate('sessionPersistence')
        const fiber = scoped.plugin({
          name: `workspace-sync:${root}`,
          apply: inner => this.jsonl.apply(inner, { root }),
        })
        await fiber.await()
        const backend = scoped.get('sessionPersistence')
        if (!(backend instanceof this.seam.SessionPersistence)) {
          await fiber.dispose?.()
          throw new Error(`mounted service for ${root} is not a SessionPersistence backend`)
        }
        mounted = { backend, fiber, scoped, root }
        registry.set(rootKey, mounted)
      }
      let store = this.stores.get(rootKey)
      if (store === undefined) {
        store = { root, rootKey, backend: mounted.backend, info, workspacePath: info.mainDir }
        this.stores.set(rootKey, store)
      } else {
        store.info = info
        store.workspacePath = info.mainDir
      }
      return store
    })()
    this.mounting.set(rootKey, work)
    try {
      return await work
    } finally {
      if (this.mounting.get(rootKey) === work) this.mounting.delete(rootKey)
    }
  }

  async targetForCreate(header, options) {
    const parentId = options?.parentSource?.sessionId ?? header.parentSession
    if (parentId !== undefined) {
      const parent = await this.locate(parentId)
      if (parent !== undefined) return parent
    }
    await this.refreshWorkspaces()
    const info = findWorkspaceForCwd(this.workspaces, header.cwd)
    if (info === undefined) return this.config.fallbackToCentral === false ? CENTRAL : undefined
    try {
      return await this.mountStore(info, true)
    } catch (error) {
      if (this.config.fallbackToCentral === false) throw error
      this.recordError(`mount on create ${info.root}`, error)
      return undefined
    }
  }

  async locate(id) {
    if (this.byId.has(id)) return this.byId.get(id)
    const inFlight = this.locating.get(id)
    if (inFlight !== undefined) return inFlight
    const work = (async () => {
      for (const store of this.stores.values()) {
        try {
          if (await store.backend.stat(id) !== undefined) {
            this.byId.set(id, store)
            return store
          }
        } catch (error) {
          this.recordError(`stat ${String(id)} in ${store.root}`, error)
        }
      }
      try {
        if (await this.original.stat(id) !== undefined) {
          this.byId.set(id, CENTRAL)
          return CENTRAL
        }
      } catch (error) {
        this.recordError(`stat ${String(id)} in central root`, error)
      }
      return undefined
    })()
    this.locating.set(id, work)
    try {
      return await work
    } finally {
      this.locating.delete(id)
    }
  }

  reconcile() {
    if (this.reconcilePromise !== undefined) return this.reconcilePromise
    this.reconcilePromise = this._reconcile().finally(() => {
      this.reconcilePromise = undefined
    })
    return this.reconcilePromise
  }

  async _reconcile() {
    await this.ready
    this.stats.lastReconcileAt = new Date().toISOString()
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return
    for (const store of [...this.stores.values()]) {
      const info = store.info
      if (info === undefined) continue
      let snapshots
      try {
        snapshots = await store.backend.list()
      } catch (error) {
        this.recordError(`reconcile list ${store.root}`, error)
        continue
      }
      const workspace = registry.get(info.id) ?? info.entity
      for (const snapshot of snapshots) {
        const header = snapshot.header
        this.byId.set(header.id, store)
        if (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) continue
        const owner = registry.resolveBySession(header.id)
        const visible = workspace.sessionIds.includes(header.id)
        if (owner !== undefined && (owner !== workspace || visible)) continue
        try {
          if (owner === workspace && !visible) {
            // WorkspaceRegistry builds its private header index once at startup,
            // before this plugin can expose workspace backends. Its persisted
            // account still contains the id, so attachSession alone would skip
            // the readSessionHeader() call that refreshes that index. Detaching
            // the invisible account and attaching it again uses the public API
            // to force the index refresh; the first refresh indexes every store.
            await workspace.detachSession(header.id)
            await workspace.attachSession(header.id)
            this.stats.reindexedSessions += 1
            this.log.info(`reindexed synced session ${String(header.id)} in workspace "${info.title}"`)
          } else {
            await workspace.attachSession(header.id)
            this.stats.reconciledAttachments += 1
            this.log.info(`attached synced session ${String(header.id)} to workspace "${info.title}"`)
          }
        } catch (error) {
          if (!workspace.sessionIds.includes(header.id)) {
            this.recordError(`attach ${String(header.id)} to ${info.title}`, error)
          }
        }
      }
    }
  }

  scheduleReconcile() {
    if (this.reconcileScheduled) return
    this.reconcileScheduled = true
    queueMicrotask(() => {
      this.reconcileScheduled = false
      void this.reconcile().catch((error) => this.recordError('scheduled reconcile', error))
    })
  }

  async workspacePathForSession(id) {
    await this.ready
    const owner = await this.locate(id)
    if (owner === undefined || owner === CENTRAL) return undefined
    return owner.workspacePath
  }

  /**
   * Synchronous owner lookup for callers that cannot await before writing,
   * such as the subprocess spill-directory selection. Only already-known
   * owners are returned; the caller falls back to the official location when
   * the session has not been discovered yet.
   */
  workspacePathForSessionSync(id) {
    const owner = this.byId.get(id)
    if (owner === undefined || owner === CENTRAL) return undefined
    return owner.workspacePath
  }

  liveSessionIds() {
    try {
      return (this.ctx.get('sessions')?.list() ?? []).map(session => String(session.id))
    } catch {
      return []
    }
  }

  status() {
    return {
      ...this.stats,
      installed: this.installed,
      liveSessions: this.liveSessionIds(),
      workspaces: this.workspaces.map(info => ({
        id: info.id,
        title: info.title,
        mainDir: info.mainDir,
        root: info.root,
        mounted: this.stores.has(info.rootKey ?? pathKey(info.root)),
        visibleSessions: this.ctx.get('workspaceRegistry')?.get(info.id)?.sessionIds.length ?? null,
      })),
      mountedStores: [...this.stores.values()].map(store => ({
        root: store.root,
        workspace: store.info?.title,
        knownSessions: [...this.byId.values()].filter(value => value === store).length,
      })),
      cachedSessionOwners: this.byId.size,
    }
  }
}

export { CENTRAL }
