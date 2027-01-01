import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  attachmentsRootForWorkspace,
  attachmentCacheRootForWorkspace,
  attachmentRelativePaths,
  classifyAttachmentRef,
  pathKey,
} from './core.js'

const STORE_REGISTRY = Symbol.for('dsh.workspace-sync.attachment-stores.v1')

function storeRegistry() {
  globalThis[STORE_REGISTRY] ??= new Map()
  return globalThis[STORE_REGISTRY]
}

/**
 * Direct, workspace-native attachment storage.
 *
 * The original attachment service remains mounted as the central/legacy store.
 * Every registered workspace gets its own official LocalAttachmentStore
 * instance rooted at <workspace>/.dsh (whose attachment root is
 * <workspace>/.dsh/attachments/v1). Writes choose one store before any bytes
 * are persisted: nothing is copied from central to workspace and nothing is
 * materialized back from workspace to central.
 */
export class AttachmentSync {
  constructor(ctx, { router, attachmentsLocal, log, config }) {
    this.ctx = ctx
    this.router = router
    this.attachmentsLocal = attachmentsLocal
    this.log = log
    this.config = config
    this.service = ctx.attachments
    this.cacheRoot = this.service?.cacheRoot
    this.sessionContext = new AsyncLocalStorage()
    this.stores = new Map()
    this.mounting = new Map()
    this.installed = false
    this.fileUploadsPatched = false
    this.stats = {
      workspaceWrites: 0,
      centralWrites: 0,
      workspaceReads: 0,
      centralReads: 0,
      workspaceRequestImages: 0,
      centralRequestImages: 0,
      workspaceStoresMounted: 0,
      mountFallbacks: 0,
      repairedCacheRoots: 0,
    }
  }

  install() {
    if (this.service === undefined || this.attachmentsLocal?.default === undefined) {
      throw new Error('attachments provider or the official local attachment module is unavailable')
    }
    this.original = {
      saveImage: this.service.saveImage.bind(this.service),
      saveImages: this.service.saveImages.bind(this.service),
      saveFile: this.service.saveFile.bind(this.service),
      saveFileStream: this.service.saveFileStream.bind(this.service),
      readImage: this.service.readImage.bind(this.service),
      readImageRequest: this.service.readImageRequest.bind(this.service),
      readFileStream: this.service.readFileStream.bind(this.service),
      imageHostPath: this.service.imageHostPath.bind(this.service),
      fileHostPath: this.service.fileHostPath.bind(this.service),
    }
    const sync = this
    // Primitive write methods are the only place bytes enter durable storage.
    // Higher-level admission helpers call these methods on `this`, so wrapping
    // the primitives also routes admitEncodedFile / admitPromptContent.
    this.service.saveImage = async function saveImage(input) {
      const target = await sync.storeForWrite()
      if (target === undefined) return sync.original.saveImage(input)
      sync.stats.workspaceWrites += 1
      return target.store.saveImage(input)
    }
    this.service.saveImages = async function saveImages(inputs) {
      const target = await sync.storeForWrite()
      if (target === undefined) return sync.original.saveImages(inputs)
      sync.stats.workspaceWrites += 1
      return target.store.saveImages(inputs)
    }
    this.service.saveFile = async function saveFile(input) {
      const target = await sync.storeForWrite()
      if (target === undefined) return sync.original.saveFile(input)
      sync.stats.workspaceWrites += 1
      return target.store.saveFile(input)
    }
    this.service.saveFileStream = async function saveFileStream(input) {
      const target = await sync.storeForWrite()
      if (target === undefined) return sync.original.saveFileStream(input)
      sync.stats.workspaceWrites += 1
      return target.store.saveFileStream(input)
    }
    this.service.readImage = async function readImage(ref, signal) {
      const found = sync.findWorkspaceStoreForObject(ref, 'image')
      if (found === undefined) {
        sync.stats.centralReads += 1
        return sync.original.readImage(ref, signal)
      }
      sync.stats.workspaceReads += 1
      const store = await sync.mountWorkspaceStore(found.workspacePath)
      return store.readImage(ref, signal)
    }
    // Request-image transforms are derived from a workspace attachment. Run
    // them on the workspace store so its own <workspace>/.dsh/cache/attachments
    // root receives the variant instead of the central DSH_HOME cache.
    this.service.readImageRequest = async function readImageRequest(ref, target, signal) {
      const found = sync.findWorkspaceStoreForObject(ref, 'image')
      if (found === undefined) {
        sync.stats.centralRequestImages += 1
        return sync.original.readImageRequest(ref, target, signal)
      }
      sync.stats.workspaceRequestImages += 1
      const store = await sync.mountWorkspaceStore(found.workspacePath)
      return store.readImageRequest(ref, target, signal)
    }
    this.service.readFileStream = function readFileStream(ref, signal) {
      return sync.readFileStream(ref, signal)
    }
    this.service.imageHostPath = function imageHostPath(ref) {
      const found = sync.findWorkspaceObjectPath(ref, 'image')
      if (found !== undefined) return found.path
      return sync.original.imageHostPath(ref)
    }
    this.service.fileHostPath = function fileHostPath(ref) {
      const found = sync.findWorkspaceObjectPath(ref, 'file')
      if (found !== undefined) return found.path
      return sync.original.fileHostPath(ref)
    }
    this.patchFileUploads()
    this.installed = true
  }

  patchFileUploads() {
    const uploads = this.ctx.get('fileUploads')
    if (uploads === undefined || uploads === null) return
    const sync = this
    this.fileUploads = uploads
    this.originalUploads = {
      upload: uploads.upload.bind(uploads),
      uploadStream: uploads.uploadStream.bind(uploads),
      uploadImageStream: uploads.uploadImageStream.bind(uploads),
    }
    uploads.upload = function upload(agent, request, signal) {
      return sync.sessionContext.run(String(agent.id), () => sync.originalUploads.upload(agent, request, signal))
    }
    uploads.uploadStream = function uploadStream(request) {
      return sync.sessionContext.run(String(request.sessionId), () => sync.originalUploads.uploadStream(request))
    }
    uploads.uploadImageStream = function uploadImageStream(request) {
      return sync.sessionContext.run(String(request.sessionId), () => sync.originalUploads.uploadImageStream(request))
    }
    this.fileUploadsPatched = true
  }

  restore() {
    if (!this.installed && !this.fileUploadsPatched) return
    for (const field of ['saveImage', 'saveImages', 'saveFile', 'saveFileStream', 'readImage', 'readImageRequest', 'readFileStream', 'imageHostPath', 'fileHostPath']) {
      try {
        delete this.service[field]
      } catch {}
    }
    if (this.fileUploadsPatched && this.fileUploads !== undefined) {
      for (const field of ['upload', 'uploadStream', 'uploadImageStream']) {
        try {
          delete this.fileUploads[field]
        } catch {}
      }
      this.fileUploadsPatched = false
    }
    this.installed = false
  }

  async *readFileStream(ref, signal) {
    const found = this.findWorkspaceObjectPath(ref, 'file')
    if (found === undefined) {
      this.stats.centralReads += 1
      yield* this.original.readFileStream(ref, signal)
      return
    }
    this.stats.workspaceReads += 1
    const store = await this.mountWorkspaceStore(found.workspacePath)
    yield* store.readFileStream(ref, signal)
  }

  runInSession(sessionId, operation) {
    return this.sessionContext.run(String(sessionId), operation)
  }

  sessionIdForWrite() {
    const contextual = this.sessionContext.getStore()
    if (contextual !== undefined) return contextual
    try {
      return this.ctx.get('agents')?.currentInitiator?.()?.id
    } catch {
      return undefined
    }
  }

  async storeForWrite() {
    const sessionId = this.sessionIdForWrite()
    if (sessionId === undefined) {
      this.stats.centralWrites += 1
      return undefined
    }
    let workspacePath
    try {
      workspacePath = await this.router.workspacePathForSession(sessionId)
    } catch (error) {
      this.log.warn(`cannot resolve workspace for attachment write of session ${String(sessionId)}: ${error?.message ?? error}`)
    }
    if (workspacePath === undefined) {
      this.stats.centralWrites += 1
      return undefined
    }
    try {
      return { store: await this.mountWorkspaceStore(workspacePath), workspacePath }
    } catch (error) {
      if (this.config.fallbackToCentral === false) throw error
      this.stats.mountFallbacks += 1
      this.log.warn(`workspace attachment store unavailable for ${workspacePath} (${error?.message ?? error}); using the central store`)
      this.stats.centralWrites += 1
      return undefined
    }
  }

  workspacePaths() {
    const paths = new Map()
    for (const info of this.router.workspaces) paths.set(pathKey(info.mainDir), info.mainDir)
    for (const mounted of this.stores.values()) paths.set(pathKey(mounted.workspacePath), mounted.workspacePath)
    return [...paths.values()]
  }

  async mountWorkspaceStore(workspacePath) {
    const key = pathKey(workspacePath)
    const existing = this.stores.get(key)
    if (existing !== undefined) return existing.store
    const inFlight = this.mounting.get(key)
    if (inFlight !== undefined) return (await inFlight).store
    const work = (async () => {
      const registry = storeRegistry()
      let mounted = registry.get(key)
      if (mounted === undefined) {
        const rootCtx = this.ctx[Symbol.for('cordis.root')] ?? this.ctx
        const scoped = rootCtx.isolate('attachments')
        const dshHome = join(workspacePath, '.dsh')
        const fiber = scoped.plugin(this.attachmentsLocal.default, { dshHome })
        await fiber.await()
        const store = scoped.get('attachments')
        // Cordis returns per-scope proxies; the class identity is reliably
        // exposed by the constructor name even when instanceof crosses proxies.
        if (store?.constructor?.name !== this.service.constructor?.name
          || typeof store.saveImage !== 'function' || typeof store.readImage !== 'function'
          || typeof store.saveFile !== 'function' || typeof store.readFileStream !== 'function') {
          await fiber.dispose?.()
          throw new Error(`mounted attachment provider for ${workspacePath} is not the official LocalAttachmentStore (got ${store?.constructor?.name}, base ${this.service.constructor?.name}, root ${String(store?.root)})`)
        }
        // Do not replace store.cacheRoot. LocalAttachmentStore derives it from
        // its own dshHome, so request-image variants of a workspace attachment
        // stay under <workspace>/.dsh/cache/attachments.
        mounted = { store, fiber, scoped, workspacePath }
        registry.set(key, mounted)
      }
      // Older plugin versions deliberately pointed workspace attachment
      // stores at the central request-image cache. Stores live in a global
      // registry across hot reloads, so correct that override on reuse too.
      const expectedCacheRoot = attachmentCacheRootForWorkspace(workspacePath)
      if (typeof this.cacheRoot === 'string' && mounted.store.cacheRoot === this.cacheRoot
        && expectedCacheRoot !== this.cacheRoot) {
        try {
          mounted.store.cacheRoot = expectedCacheRoot
          this.stats.repairedCacheRoots += 1
          this.log.info(`moved request-image cache root for ${workspacePath} to ${expectedCacheRoot}`)
        } catch {}
      }
      this.stores.set(key, mounted)
      this.stats.workspaceStoresMounted = this.stores.size
      return mounted
    })()
    this.mounting.set(key, work)
    try {
      return (await work).store
    } finally {
      if (this.mounting.get(key) === work) this.mounting.delete(key)
    }
  }

  workspaceObjectPath(workspacePath, candidate) {
    const root = attachmentsRootForWorkspace(workspacePath)
    return join(root, ...attachmentRelativePaths(candidate).primary)
  }

  findWorkspaceObjectPath(ref, expectedType) {
    const candidate = classifyAttachmentRef(ref)
    if (candidate?.type !== expectedType) return undefined
    for (const workspacePath of this.workspacePaths()) {
      const path = this.workspaceObjectPath(workspacePath, candidate)
      if (existsSync(path)) return { workspacePath, candidate, path }
    }
    return undefined
  }

  findWorkspaceStoreForObject(ref, expectedType) {
    return this.findWorkspaceObjectPath(ref, expectedType)
  }

  status() {
    return {
      ...this.stats,
      installed: this.installed,
      fileUploadsPatched: this.fileUploadsPatched,
      centralRoot: this.service?.root,
      cacheRoot: this.cacheRoot,
      workspaceStores: [...this.stores.values()].map(entry => ({
        workspace: entry.workspacePath,
        root: entry.store.root,
        cacheRoot: entry.store.cacheRoot,
      })),
    }
  }
}
