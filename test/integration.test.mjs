import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AttachmentSync } from '../lib/attachments.js'
import { classifyAttachmentRef } from '../lib/core.js'
import { SyncRouter } from '../lib/router.js'

const install = process.env.DSH_INSTALL_DIR
const skip = install === undefined ? 'requires the installed DSH anchor in DSH_INSTALL_DIR' : false
const require = install === undefined ? undefined : createRequire(join(install, 'package.json'))
const cordis = skip ? undefined : await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
const jsonl = skip ? undefined : await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session-persistence-jsonl')).href)
const seam = skip ? undefined : await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session-persistence')).href)
const attachmentsLocal = skip ? undefined : await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-attachment-local')).href)

const logger = { info() {}, warn(message) { console.error('TEST WARN', message) }, error(message) { console.error('TEST ERROR', message) } }
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function makeContext() {
  return new cordis.Context()
}

async function stopContext(ctx) {
  try {
    await ctx.stop?.()
  } catch {}
}

function makeRegistry(workspace) {
  const attached = new Map()
  const entity = {
    id: workspace.id,
    title: workspace.title,
    defaultEnvironmentId: `${workspace.id}-env`,
    async attachSession(id) {
      attached.set(String(id), entity)
    },
    accounts(id) {
      return attached.has(String(id))
    },
    get sessionIds() {
      return [...attached.keys()]
    },
  }
  const env = { id: entity.defaultEnvironmentId, resources: [{ kind: 'dir', path: workspace.mainDir }] }
  class FakeWorkspaceRegistry extends cordis.Service {
    constructor(ctx) {
      super(ctx, 'workspaceRegistry')
      this.environments = {
        get: id => id === env.id ? env : undefined,
        mainDirectory: id => {
          if (id !== env.id) throw new Error('unknown environment')
          return env.resources[0].path
        },
      }
    }
    list() {
      return [entity]
    }
    get(id) {
      return id === entity.id ? entity : undefined
    }
    resolveBySession(id) {
      return attached.get(String(id))
    }
  }
  return { FakeWorkspaceRegistry, entity, attached }
}

async function filesUnder(dir) {
  const found = []
  async function walk(current) {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) await walk(path)
      else found.push(path)
    }
  }
  await walk(dir)
  return found
}

test('official JSONL storage follows two different local workspace paths', { skip }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-sync-router-'))
  const aWork = join(base, 'Alice', 'SyncedProject')
  const bWork = join(base, 'Bob', 'DifferentRoot', 'SyncedProject')
  const centralA = join(base, 'homeA', 'sessions')
  const centralB = join(base, 'homeB', 'sessions')
  await mkdir(aWork, { recursive: true })
  await mkdir(bWork, { recursive: true })
  await mkdir(centralA, { recursive: true })
  await mkdir(centralB, { recursive: true })
  const id = 'session-sync-integration'
  const oldId = 'session-old-central'
  const headerA = {
    version: 4,
    id,
    createdAt: Date.now(),
    cwd: aWork,
    isSeeded: false,
    agentPreset: 'standard',
  }
  let ctxA
  let ctxB
  try {
    ctxA = await makeContext()
    const fiberA = ctxA.plugin(jsonl, { root: centralA })
    await fiberA.await()
    const regA = makeRegistry({ id: 'workspace-a', title: 'Project A', mainDir: aWork })
    await ctxA.plugin(regA.FakeWorkspaceRegistry).await()
    const serviceA = ctxA.sessionPersistence
    const routerA = new SyncRouter(ctxA, { jsonl, seam, service: serviceA, config: { scanIntervalMs: 60000 }, log: logger })
    // Build the old central session before the router takes over.
    const oldHandle = await serviceA.create({ ...headerA, id: oldId, createdAt: Date.now() - 1000 })
    await oldHandle.flush()
    await oldHandle.close()
    await routerA.install()
    const handle = await serviceA.create(headerA)
    await handle.append([{ type: 'turn/start', seq: 0, time: Date.now(), data: { turn: 1 } }])
    await handle.flush()
    await handle.close()
    await routerA.reconcile()
    const aFiles = await filesUnder(join(aWork, '.dsh', 'sessions'))
    assert.equal(aFiles.length, 1)
    assert.equal(aFiles[0].endsWith('session.v4.jsonl.zstd'), true)
    assert.equal(aFiles.some(path => path.includes(centralA)), false)
    assert.equal(regA.attached.has(id), true)
    routerA.restore()
    await stopContext(ctxA)
    ctxA = undefined

    // SeaFile syncs the project directory, including .dsh, from A's path to B's path.
    await cp(join(aWork, '.dsh'), join(bWork, '.dsh'), { recursive: true })
    // Original A paths disappear from B's point of view.
    await rename(aWork, join(base, 'Alice', 'ProjectMovedAway'))

    ctxB = await makeContext()
    const fiberB = ctxB.plugin(jsonl, { root: centralB })
    await fiberB.await()
    const regB = makeRegistry({ id: 'workspace-b', title: 'Project B', mainDir: bWork })
    await ctxB.plugin(regB.FakeWorkspaceRegistry).await()
    const serviceB = ctxB.sessionPersistence
    // Old central history on B remains readable.
    const oldB = await serviceB.create({ ...headerA, id: oldId, createdAt: Date.now() - 500 })
    await oldB.flush()
    await oldB.close()
    const routerB = new SyncRouter(ctxB, { jsonl, seam, service: serviceB, config: { scanIntervalMs: 60000 }, log: logger })
    await routerB.install()
    await routerB.reconcile()
    const list = await serviceB.list()
    const synced = list.find(snapshot => String(snapshot.header.id) === id)
    const old = list.find(snapshot => String(snapshot.header.id) === oldId)
    assert.ok(synced, 'B lists the synced workspace session')
    assert.ok(old, 'B still lists its own central history')
    assert.equal(synced.header.cwd, aWork, 'header preserves A absolute cwd and is not rewritten')
    assert.equal(synced.location.path.toLowerCase().startsWith(bWork.toLowerCase()), true)
    assert.equal(regB.attached.get(id), regB.entity, 'synced session is attached to B local workspace')
    const read = await serviceB.open(id, 'read')
    try {
      const result = await read.read()
      assert.equal(result.events.length, 1)
      assert.equal(result.events[0].type, 'turn/start')
    } finally {
      await read.close()
    }
    // Continue writing the A-origin file on B's local path; it must remain native and readable.
    const write = await serviceB.open(id, 'write')
    try {
      await write.append([{ type: 'turn/end', seq: 1, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } }])
      await write.flush()
    } finally {
      await write.close()
    }
    const reopened = await serviceB.open(id, 'read')
    try {
      assert.equal((await reopened.read()).events.length, 2)
    } finally {
      await reopened.close()
    }
    const bFiles = (await filesUnder(join(bWork, '.dsh', 'sessions'))).filter(path => path.endsWith('.jsonl.zstd'))
    assert.equal(bFiles.length, 1)
    assert.equal(bFiles[0].toLowerCase().startsWith(bWork.toLowerCase()), true)
    // Deletion routes to the workspace backend, not central.
    const reservation = await serviceB.reserveDeletion(id)
    await reservation.delete()
    assert.equal(await serviceB.stat(id), undefined)
    assert.equal((await serviceB.list()).some(snapshot => String(snapshot.header.id) === id), false)
    assert.equal((await serviceB.list()).some(snapshot => String(snapshot.header.id) === oldId), true)
    routerB.restore()
    await stopContext(ctxB)
    ctxB = undefined
  } finally {
    if (ctxA !== undefined) await stopContext(ctxA)
    if (ctxB !== undefined) await stopContext(ctxB)
    await rm(base, { recursive: true, force: true })
  }
})

async function mountAttachmentStore(ctx, dshHome) {
  const fiber = ctx.plugin(attachmentsLocal.default, { dshHome })
  await fiber.await()
  return ctx.attachments
}

function attachmentRouter(workspace) {
  const info = {
    id: 'workspace',
    title: 'Workspace',
    mainDir: workspace,
    root: join(workspace, '.dsh', 'sessions'),
    attachmentsRoot: join(workspace, '.dsh', 'attachments', 'v1'),
    resources: [workspace],
  }
  return {
    workspaces: [info],
    stores: new Map(),
    async workspacePathForSession() {
      return workspace
    },
  }
}

test('attachments are written directly to the workspace and never copied to DSH_HOME', { skip }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-sync-attachments-'))
  const work = join(base, 'SyncedProject')
  const homeA = join(base, 'homeA')
  const homeB = join(base, 'homeB')
  await mkdir(work, { recursive: true })
  let ctxA
  let ctxB
  try {
    ctxA = await makeContext()
    const attA = await mountAttachmentStore(ctxA, homeA)
    class FakeFileUploads extends cordis.Service {
      static inject = ['attachments']
      constructor(ctx) {
        super(ctx, 'fileUploads')
      }
      async upload(agent, request) {
        return { file: await this.ctx.attachments.admitEncodedFile({ data: request.data, name: request.name }) }
      }
      async uploadStream(request) {
        return { file: await this.ctx.attachments.saveFileStream({ data: request.data, name: request.name }) }
      }
      async uploadImageStream(request) {
        const chunks = []
        for await (const chunk of request.data) chunks.push(Buffer.from(chunk))
        const images = await this.ctx.attachments.saveImages([{
          data: Buffer.concat(chunks), mediaType: request.mediaType, name: request.name,
        }])
        return { image: images[0] }
      }
    }
    await ctxA.plugin(FakeFileUploads).await()
    const routerA = attachmentRouter(work)
    const syncA = new AttachmentSync(ctxA, { router: routerA, attachmentsLocal, log: logger, config: {} })
    syncA.install()
    const fileBytes = Buffer.from('attachment bytes from A')
    const fileRef = await syncA.runInSession('session-A', () => attA.saveFile({ data: fileBytes, name: 'note.txt' }))
    const fileCandidate = classifyAttachmentRef(fileRef)
    const workspaceV1 = join(work, '.dsh', 'attachments', 'v1')
    const workspaceFile = join(workspaceV1, 'files', fileCandidate.hex.slice(0, 2), fileCandidate.hex, 'note.txt')
    const workspaceObject = join(workspaceV1, 'file-objects', fileCandidate.hex.slice(0, 2), fileCandidate.hex)
    assert.equal(existsSync(workspaceFile), true)
    assert.equal(existsSync(workspaceObject), true)
    assert.deepEqual(await readFile(workspaceObject), fileBytes)
    assert.equal(existsSync(join(homeA, 'attachments', 'v1')), false, 'A central attachment storage stays untouched')

    // 1x1 opaque PNG. Official attachment-local validates, normalizes and stores it.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const imageRef = await syncA.runInSession('session-A', () => attA.saveImage({ data: png, mediaType: 'image/png', name: 'pixel.png' }))
    const imageCandidate = classifyAttachmentRef(imageRef)
    const workspaceImage = join(workspaceV1, 'objects', imageCandidate.hex.slice(0, 2), imageCandidate.hex)
    assert.equal(existsSync(workspaceImage), true)
    assert.equal(imageRef.bytes, (await readFile(workspaceImage)).byteLength)

    // Request-image transforms are cached under the workspace .dsh, not the
    // machine-wide DSH_HOME cache. An 8x8 opaque PNG forces a resize to 2x2.
    const cachePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAdSURBVChTYzihIfJfpOLOf1w0Az5JED0cTBD5DwCe4I1BPT91iwAAAABJRU5ErkJggg==', 'base64')
    const cacheImageRef = await syncA.runInSession('session-A', () => attA.saveImage({ data: cachePng, mediaType: 'image/png', name: 'cache.png' }))
    const requestImage = await attA.readImageRequest(cacheImageRef, {
      width: 2, height: 2, maxImageBytes: 1024, imageTargetBytes: 512,
    })
    assert.equal(requestImage.width <= 2 && requestImage.height <= 2, true)
    assert.equal(['image/png', 'image/jpeg', 'image/webp'].includes(requestImage.mediaType), true)
    assert.equal(syncA.stats.workspaceRequestImages, 1)
    assert.equal(syncA.stats.centralRequestImages, 0)
    const requestFiles = await filesUnder(join(work, '.dsh', 'cache', 'attachments', 'request-images'))
    assert.equal(requestFiles.length, 1)
    assert.equal((await stat(requestFiles[0])).size > 0, true)
    assert.equal(existsSync(join(homeA, 'cache', 'attachments')), false, 'request-image cache never lands in central DSH_HOME')

    // Higher-level admission and the fileUploads service also route before bytes land.
    assert.equal(syncA.fileUploadsPatched, true)
    const encodedRef = await syncA.runInSession('session-A', () => attA.admitEncodedFile({ data: Buffer.from('encoded upload').toString('base64'), name: 'encoded.txt' }))
    const encodedCandidate = classifyAttachmentRef(encodedRef)
    assert.equal(existsSync(join(workspaceV1, 'files', encodedCandidate.hex.slice(0, 2), encodedCandidate.hex, 'encoded.txt')), true)
    const promptImages = await syncA.runInSession('session-A', () => attA.admitPromptContent([
      { type: 'image', data: png.toString('base64'), mediaType: 'image/png', name: 'admitted.png' },
    ]))
    assert.equal(promptImages[0].type, 'image')
    const admittedCandidate = classifyAttachmentRef(promptImages[0].attachment)
    assert.equal(existsSync(join(workspaceV1, 'objects', admittedCandidate.hex.slice(0, 2), admittedCandidate.hex)), true)
    const streamed = await ctxA.fileUploads.uploadStream({
      sessionId: 'session-A',
      name: 'streamed.bin',
      data: (async function* () { yield Buffer.from('streamed attachment') })(),
    })
    const streamedCandidate = classifyAttachmentRef(streamed.file)
    assert.equal(existsSync(join(workspaceV1, 'files', streamedCandidate.hex.slice(0, 2), streamedCandidate.hex, 'streamed.bin')), true)
    const encodedViaUpload = await ctxA.fileUploads.upload({ id: 'session-A' }, {
      data: Buffer.from('encoded rpc upload').toString('base64'), name: 'rpc.txt',
    })
    assert.equal(existsSync(join(workspaceV1, 'files', classifyAttachmentRef(encodedViaUpload.file).hex.slice(0, 2), classifyAttachmentRef(encodedViaUpload.file).hex, 'rpc.txt')), true)
    const imageViaUpload = await ctxA.fileUploads.uploadImageStream({
      sessionId: 'session-A',
      mediaType: 'image/png',
      name: 'upload.png',
      data: (async function* () { yield png })(),
    })
    const uploadedImageCandidate = classifyAttachmentRef(imageViaUpload.image)
    assert.equal(existsSync(join(workspaceV1, 'objects', uploadedImageCandidate.hex.slice(0, 2), uploadedImageCandidate.hex)), true)
    assert.ok(syncA.stats.workspaceWrites >= 7)
    assert.equal(syncA.stats.centralWrites, 0)
    assert.equal(existsSync(join(homeA, 'attachments', 'v1')), false, 'image write also stays out of DSH_HOME')
    // Simulate a store mounted by an older plugin version: the global reuse
    // registry keeps the instance, but its old override points at DSH_HOME's
    // request-image cache. The new plugin must correct it on reuse.
    const reusedStore = [...syncA.stores.values()][0].store
    reusedStore.cacheRoot = join(homeB, 'cache', 'attachments')
    syncA.restore()
    await stopContext(ctxA)
    ctxA = undefined

    // B gets a clean DSH_HOME and only the synced workspace.
    await rm(join(work, '.dsh', 'cache', 'attachments', 'request-images'), { recursive: true, force: true })
    ctxB = await makeContext()
    const attB = await mountAttachmentStore(ctxB, homeB)
    const syncB = new AttachmentSync(ctxB, { router: attachmentRouter(work), attachmentsLocal, log: logger, config: {} })
    syncB.install()
    const centralFileB = join(homeB, 'attachments', 'v1', 'files', fileCandidate.hex.slice(0, 2), fileCandidate.hex, 'note.txt')
    assert.equal(existsSync(centralFileB), false)
    assert.equal(attB.fileHostPath(fileRef).toLowerCase(), workspaceFile.toLowerCase())
    let bytes = ''
    for await (const chunk of attB.readFileStream(fileRef)) bytes += Buffer.from(chunk).toString('utf8')
    assert.equal(bytes, 'attachment bytes from A')
    assert.equal(existsSync(workspaceObject), true)
    const centralImageB = join(homeB, 'attachments', 'v1', 'objects', imageCandidate.hex.slice(0, 2), imageCandidate.hex)
    assert.equal(existsSync(centralImageB), false)
    assert.equal(attB.imageHostPath(imageRef).toLowerCase(), workspaceImage.toLowerCase())
    const storedImage = await attB.readImage(imageRef)
    assert.equal(storedImage.ref.mediaType, imageRef.mediaType)
    assert.equal(storedImage.data.byteLength, imageRef.bytes)
    assert.equal(existsSync(centralFileB), false, 'reading a file does not copy it back to DSH_HOME')
    assert.equal(existsSync(centralImageB), false, 'reading an image does not copy it back to DSH_HOME')
    assert.equal(existsSync(join(homeB, 'attachments', 'v1')), false, 'B never creates central attachment objects')
    assert.equal(syncB.stats.repairedCacheRoots, 1, 'the reused store moves its request-image cache to the workspace')
    const migratedRequest = await attB.readImageRequest(cacheImageRef, {
      width: 2, height: 2, maxImageBytes: 1024, imageTargetBytes: 512,
    })
    assert.equal(migratedRequest.width <= 2 && migratedRequest.height <= 2, true)
    const migratedRequestFiles = await filesUnder(join(work, '.dsh', 'cache', 'attachments', 'request-images'))
    assert.equal(migratedRequestFiles.length, 1)
    assert.equal(existsSync(join(homeB, 'cache', 'attachments')), false, 'B request-image cache stays out of DSH_HOME')
    assert.ok(syncB.stats.workspaceReads >= 2)
    assert.equal(syncB.stats.centralReads, 0)
    syncB.restore()
    await stopContext(ctxB)
    ctxB = undefined
  } finally {
    if (ctxA !== undefined) await stopContext(ctxA)
    if (ctxB !== undefined) await stopContext(ctxB)
    await rm(base, { recursive: true, force: true })
  }
})

test('refreshes the workspace runtime header index for pre-accounted synced sessions', { skip }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-sync-index-'))
  const work = join(base, 'SyncedProject')
  const central = join(base, 'central')
  await mkdir(work, { recursive: true })
  await mkdir(central, { recursive: true })
  const id = 'session-pre-accounted-unindexed'
  const header = { version: 4, id, createdAt: Date.now(), cwd: work, isSeeded: false, agentPreset: 'standard' }
  let seedCtx
  let ctx
  try {
    // Materialize a native log in the workspace as if SeaFile had delivered it.
    seedCtx = await makeContext()
    await seedCtx.plugin(jsonl, { root: join(work, '.dsh', 'sessions') }).await()
    const seed = await seedCtx.sessionPersistence.create(header)
    await seed.append([{ type: 'turn/start', seq: 0, time: Date.now(), data: { turn: 1 } }])
    await seed.flush()
    await seed.close()
    await stopContext(seedCtx)
    seedCtx = undefined

    ctx = await makeContext()
    await ctx.plugin(jsonl, { root: central }).await()
    class IndexedWorkspaceRegistry extends cordis.Service {
      static inject = ['sessionPersistence']
      constructor(ctx) {
        super(ctx, 'workspaceRegistry')
        this.recordIds = [id]
        this.indexed = new Set()
        const registry = this
        this.environments = {
          get: environmentId => environmentId === 'env-1' ? { id: 'env-1', resources: [{ kind: 'dir', path: work }] } : undefined,
          mainDirectory: environmentId => {
            if (environmentId !== 'env-1') throw new Error('unknown environment')
            return work
          },
        }
        this.entity = {
          id: 'workspace-1',
          title: 'Synced',
          defaultEnvironmentId: 'env-1',
          get sessionIds() {
            return registry.recordIds.filter(value => registry.indexed.has(value))
          },
          accounts(sessionId) {
            return registry.recordIds.includes(sessionId)
          },
          async attachSession(sessionId) {
            // Matches upstream Workspace.attachSession: it only calls
            // readSessionHeader when the durable account does not contain the id.
            if (!registry.recordIds.includes(sessionId)) await registry.readSessionHeader(sessionId)
            if (!registry.recordIds.includes(sessionId)) registry.recordIds.unshift(sessionId)
          },
          async detachSession(sessionId) {
            registry.recordIds = registry.recordIds.filter(value => value !== sessionId)
          },
        }
      }
      async readSessionHeader(sessionId) {
        if (this.indexed.has(sessionId)) return
        // Mirrors WorkspaceRegistry.readSessionHeader: index the whole stored
        // listing, then require the requested id to be present.
        for (const snapshot of await this.ctx.sessionPersistence.list()) this.indexed.add(snapshot.header.id)
        if (!this.indexed.has(sessionId)) throw new Error(`no such session ${sessionId}`)
      }
      list() {
        return [this.entity]
      }
      get(workspaceId) {
        return workspaceId === this.entity.id ? this.entity : undefined
      }
      resolveBySession(sessionId) {
        return this.recordIds.includes(sessionId) ? this.entity : undefined
      }
    }
    await ctx.plugin(IndexedWorkspaceRegistry).await()
    const registry = ctx.workspaceRegistry
    assert.equal(registry.resolveBySession(id), registry.entity, 'the persisted account exists')
    assert.deepEqual(registry.entity.sessionIds, [], 'but startup built its header index without the workspace backend')

    const service = ctx.sessionPersistence
    const router = new SyncRouter(ctx, { jsonl, seam, service, config: { scanIntervalMs: 60000 }, log: logger })
    await router.install()
    assert.deepEqual(registry.entity.sessionIds, [id])
    assert.equal(registry.indexed.has(id), true)
    assert.ok(router.stats.reindexedSessions >= 1)
    const listed = await service.list()
    assert.equal(listed.some(snapshot => String(snapshot.header.id) === id), true)
    assert.ok(router.stats.lastListMs >= 0)
    router.restore()
    await stopContext(ctx)
    ctx = undefined
  } finally {
    if (seedCtx !== undefined) await stopContext(seedCtx)
    if (ctx !== undefined) await stopContext(ctx)
    await rm(base, { recursive: true, force: true })
  }
})
