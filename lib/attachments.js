import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  attachmentsRootForWorkspace,
  classifyAttachmentRef,
  collectAttachmentRefs,
  copyFileAtomic,
  pathKey,
} from './core.js'

const MESSAGE_EVENTS = new Set([
  'user/message',
  'developer/message',
  'system/message',
  'assistant/message',
  'tool/result',
])

export class AttachmentSync {
  constructor(ctx, { router, log, config }) {
    this.ctx = ctx
    this.router = router
    this.log = log
    this.config = config
    this.service = ctx.attachments
    this.centralRoot = this.service?.root
    this.pending = new Set()
    this.inflight = new Map()
    this.mirrored = new Set()
    this.installed = false
    this.stats = {
      mirroredObjects: 0,
      mirroredFiles: 0,
      cacheMaterializations: 0,
      mirrorFailures: 0,
    }
  }

  install() {
    this.router.pendingMirrors = this.pending
    if (typeof this.centralRoot !== 'string' || this.service === undefined) {
      this.log.warn('attachment provider is not the local file-backed store; attachment mirroring is disabled')
      return
    }
    this.original = {
      readImage: this.service.readImage.bind(this.service),
      readFileStream: this.service.readFileStream.bind(this.service),
      imageHostPath: this.service.imageHostPath.bind(this.service),
      fileHostPath: this.service.fileHostPath.bind(this.service),
    }
    const sync = this
    this.service.readImage = async function readImage(ref, signal) {
      try {
        return await sync.original.readImage(ref, signal)
      } catch (error) {
        if (signal?.aborted) throw error
        const candidate = classifyAttachmentRef(ref)
        if (candidate?.type !== 'image') throw error
        const source = sync.findWorkspaceObject(candidate)
        const destination = sync.original.imageHostPath(ref)
        if (source === undefined || destination === undefined) throw error
        await copyFileAtomic(source, destination, { replace: true })
        sync.stats.cacheMaterializations += 1
        return await sync.original.readImage(ref, signal)
      }
    }
    this.service.readFileStream = function readFileStream(ref, signal) {
      return sync.readFileStream(ref, signal)
    }
    this.service.imageHostPath = function imageHostPath(ref) {
      const central = sync.original.imageHostPath(ref)
      if (central !== undefined && existsSync(central)) return central
      const candidate = classifyAttachmentRef(ref)
      return candidate?.type === 'image' ? sync.findWorkspaceObject(candidate) ?? central : central
    }
    this.service.fileHostPath = function fileHostPath(ref) {
      const central = sync.original.fileHostPath(ref)
      if (central !== undefined && existsSync(central)) return central
      const candidate = classifyAttachmentRef(ref)
      return candidate?.type === 'file' ? sync.findWorkspaceObject(candidate) ?? central : central
    }
    this.installed = true
  }

  restore() {
    if (!this.installed) return
    for (const field of ['readImage', 'readFileStream', 'imageHostPath', 'fileHostPath']) {
      try {
        delete this.service[field]
      } catch {}
    }
    this.installed = false
  }

  async *readFileStream(ref, signal) {
    signal?.throwIfAborted()
    const candidate = classifyAttachmentRef(ref)
    if (candidate?.type === 'file') {
      const central = this.original.fileHostPath(ref)
      if (central !== undefined && !existsSync(central)) {
        const source = this.findWorkspaceObject(candidate)
        if (source !== undefined) {
          await copyFileAtomic(source, central, { replace: true })
          this.stats.cacheMaterializations += 1
        }
      }
    }
    yield* this.original.readFileStream(ref, signal)
  }

  workspaceAttachmentRoots() {
    const roots = new Map()
    for (const info of this.router.workspaces) {
      roots.set(pathKey(info.mainDir), info.attachmentsRoot)
    }
    for (const store of this.router.stores.values()) {
      if (typeof store.workspacePath === 'string') {
        roots.set(pathKey(store.workspacePath), attachmentsRootForWorkspace(store.workspacePath))
      }
    }
    return [...roots.values()]
  }

  findWorkspaceObject(candidate) {
    const relative = candidate.type === 'image'
      ? ['objects', candidate.hex.slice(0, 2), candidate.hex]
      : ['files', candidate.hex.slice(0, 2), candidate.hex, candidate.ref.name]
    for (const root of this.workspaceAttachmentRoots()) {
      const path = join(root, ...relative)
      if (existsSync(path)) return path
    }
    return undefined
  }

  observeEvent(session, event) {
    if (!this.installed || !MESSAGE_EVENTS.has(event.type)) return
    for (const candidate of collectAttachmentRefs(event.data)) {
      this.scheduleMirror(session.id, candidate)
    }
  }

  scheduleMirror(sessionId, candidate) {
    const key = `${String(sessionId)}\u0000${candidate.key}`
    if (this.inflight.has(key)) return
    const work = (async () => {
      const workspacePath = await this.router.workspacePathForSession(sessionId)
      if (workspacePath === undefined) return
      await this.mirrorToWorkspace(workspacePath, candidate)
    })()
    const settled = work
      .catch((error) => {
        this.stats.mirrorFailures += 1
        this.log.warn(`attachment mirror failed for session ${String(sessionId)} (${candidate.key}): ${error?.message ?? error}`)
      })
      .finally(() => {
        this.inflight.delete(key)
        this.pending.delete(settled)
      })
    this.inflight.set(key, settled)
    this.pending.add(settled)
  }

  async mirrorToWorkspace(workspacePath, candidate) {
    if (this.centralRoot === undefined) return
    const workspaceRoot = attachmentsRootForWorkspace(workspacePath)
    const relative = candidate.type === 'image'
      ? { primary: ['objects', candidate.hex.slice(0, 2), candidate.hex], extra: [] }
      : {
          primary: ['files', candidate.hex.slice(0, 2), candidate.hex, candidate.ref.name],
          extra: [['file-objects', candidate.hex.slice(0, 2), candidate.hex]],
        }
    let copied = 0
    for (const parts of [relative.primary, ...relative.extra]) {
      const source = join(this.centralRoot, ...parts)
      if (!existsSync(source)) continue
      const destination = join(workspaceRoot, ...parts)
      const mirrorKey = `${workspaceRoot}\u0000${parts.join('/')}`
      if (this.mirrored.has(mirrorKey)) continue
      if (await copyFileAtomic(source, destination)) copied += 1
      this.mirrored.add(mirrorKey)
    }
    if (copied > 0) {
      if (candidate.type === 'image') this.stats.mirroredObjects += 1
      else this.stats.mirroredFiles += 1
    }
  }

  status() {
    return {
      ...this.stats,
      pending: this.pending.size,
      centralRoot: this.centralRoot,
      workspaceAttachmentRoots: this.workspaceAttachmentRoots(),
    }
  }
}
