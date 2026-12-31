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

const logger = { info() {}, warn() {}, error() {} }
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
    pendingMirrors: undefined,
    async workspacePathForSession() {
      return workspace
    },
  }
}

test('referenced file and image attachments round-trip through the workspace store', { skip }, async () => {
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
    const routerA = attachmentRouter(work)
    const syncA = new AttachmentSync(ctxA, { router: routerA, log: logger, config: {} })
    syncA.install()
    const fileRef = await attA.saveFile({ data: Buffer.from('attachment bytes from A'), name: 'note.txt' })
    const fileCandidate = classifyAttachmentRef(fileRef)
    await syncA.mirrorToWorkspace(work, fileCandidate)
    const workspaceV1 = join(work, '.dsh', 'attachments', 'v1')
    const workspaceFile = join(workspaceV1, 'files', fileCandidate.hex.slice(0, 2), fileCandidate.hex, 'note.txt')
    const workspaceObject = join(workspaceV1, 'file-objects', fileCandidate.hex.slice(0, 2), fileCandidate.hex)
    assert.equal(existsSync(workspaceFile), true)
    assert.equal(existsSync(workspaceObject), true)

    // 1x1 opaque PNG. Official attachment-local validates, normalizes and stores it.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const imageRef = await attA.saveImage({ data: png, mediaType: 'image/png', name: 'pixel.png' })
    const imageCandidate = classifyAttachmentRef(imageRef)
    await syncA.mirrorToWorkspace(work, imageCandidate)
    const workspaceImage = join(workspaceV1, 'objects', imageCandidate.hex.slice(0, 2), imageCandidate.hex)
    assert.equal(existsSync(workspaceImage), true)
    assert.deepEqual(
      await readFile(workspaceImage),
      await readFile(join(homeA, 'attachments', 'v1', 'objects', imageCandidate.hex.slice(0, 2), imageCandidate.hex)),
    )
    syncA.restore()
    await stopContext(ctxA)
    ctxA = undefined

    // B gets a clean DSH_HOME and only the synced workspace.
    ctxB = await makeContext()
    const attB = await mountAttachmentStore(ctxB, homeB)
    const syncB = new AttachmentSync(ctxB, { router: attachmentRouter(work), log: logger, config: {} })
    syncB.install()
    const centralFileB = join(homeB, 'attachments', 'v1', 'files', fileCandidate.hex.slice(0, 2), fileCandidate.hex, 'note.txt')
    assert.equal(existsSync(centralFileB), false)
    assert.equal(attB.fileHostPath(fileRef).toLowerCase(), workspaceFile.toLowerCase())
    let bytes = ''
    for await (const chunk of attB.readFileStream(fileRef)) bytes += Buffer.from(chunk).toString('utf8')
    assert.equal(bytes, 'attachment bytes from A')
    assert.equal(existsSync(centralFileB), true)
    // The central cache only needs the per-name read alias. The canonical object stays in the workspace store.
    assert.equal(existsSync(workspaceObject), true)
    const centralImageB = join(homeB, 'attachments', 'v1', 'objects', imageCandidate.hex.slice(0, 2), imageCandidate.hex)
    assert.equal(existsSync(centralImageB), false)
    assert.equal(attB.imageHostPath(imageRef).toLowerCase(), workspaceImage.toLowerCase())
    const storedImage = await attB.readImage(imageRef)
    assert.equal(storedImage.ref.mediaType, imageRef.mediaType)
    assert.equal(storedImage.data.byteLength, imageRef.bytes)
    assert.equal(existsSync(centralImageB), true)
    assert.ok(syncB.stats.cacheMaterializations >= 2)
    syncB.restore()
    await stopContext(ctxB)
    ctxB = undefined
  } finally {
    if (ctxA !== undefined) await stopContext(ctxA)
    if (ctxB !== undefined) await stopContext(ctxB)
    await rm(base, { recursive: true, force: true })
  }
})
