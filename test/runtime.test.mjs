import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { RuntimeFilesSync } from '../lib/runtime.js'
import { OfficeOutputsSync } from '../lib/office.js'
import {
  officeKitOutputRootForWorkspace,
  spillRootForWorkspace,
  spillSessionDirForWorkspace,
} from '../lib/core.js'

const install = process.env.DSH_INSTALL_DIR
const skip = install === undefined ? 'requires the installed DSH anchor in DSH_INSTALL_DIR' : false
const require = install === undefined ? undefined : createRequire(join(install, 'package.json'))
const cordis = skip ? undefined : await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
const spillLocal = skip ? undefined : await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-spill-local')).href)
const subprocessLocal = skip ? undefined : await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-subprocess-local')).href)
const officeKitModule = skip ? undefined : await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-office-kit')).href)

const logger = {
  info() {},
  warn(message) { console.error('TEST WARN', message) },
  error(message) { console.error('TEST ERROR', message) },
}

async function stopContext(ctx) {
  try {
    await ctx.stop?.()
  } catch {}
}

function makeRouter(owners) {
  return {
    async workspacePathForSession(id) {
      return owners[String(id)]
    },
    workspacePathForSessionSync(id) {
      return owners[String(id)]
    },
  }
}

test('tool spill files are stored under the owning workspace .dsh/spill', { skip }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-sync-spill-'))
  const work = join(base, 'SyncedProject')
  const defaultRoot = join(base, 'default-spill')
  await mkdir(work, { recursive: true })
  let ctx
  try {
    ctx = new cordis.Context()
    await ctx.plugin(spillLocal.default, { root: defaultRoot, cleanupPeriodDays: 0 }).await()
    const store = ctx.spillStore
    const runtime = new RuntimeFilesSync(ctx, {
      router: makeRouter({ 'session-A': work }),
      spillLocal,
      log: logger,
      config: {},
    })
    runtime.install()
    runtime.install()
    assert.equal(runtime.spillStorePatched, true)
    assert.equal(runtime.subprocessPatched, false)
    assert.equal(
      spillSessionDirForWorkspace(work, 'session-A'),
      spillLocal.sessionDir(spillRootForWorkspace(work), 'session-A'),
      'the test helper matches the official session directory derivation',
    )

    const saved = await store.saveText({
      owner: { sessionId: 'session-A' },
      suggestedName: 'tool-result.txt',
      content: 'complete tool result',
    })
    const expectedDir = spillSessionDirForWorkspace(work, 'session-A')
    assert.equal(saved.locator.toLowerCase().startsWith((expectedDir + sep).toLowerCase()), true)
    assert.equal(await readFile(saved.locator, 'utf8'), 'complete tool result')
    assert.equal(saved.bytes, Buffer.byteLength('complete tool result'))
    assert.equal(runtime.stats.workspaceSpills, 1)
    assert.equal(runtime.stats.centralSpills, 0)
    assert.equal(runtime.stats.spillFallbacks, 0)
    assert.equal(runtime.stats.errors.length, 0)
    assert.equal(existsSync(join(work, '.dsh', 'spill')), true)
    assert.equal(existsSync(defaultRoot), false, 'the default spill root is untouched for a workspace session')

    const legacy = await store.saveText({
      owner: { sessionId: 'session-legacy-central' },
      suggestedName: 'legacy-result.txt',
      content: 'legacy spill',
    })
    assert.equal(legacy.locator.toLowerCase().startsWith((resolve(defaultRoot) + sep).toLowerCase()), true)
    assert.equal(await readFile(legacy.locator, 'utf8'), 'legacy spill')
    assert.equal(runtime.stats.centralSpills, 1)
    assert.equal(runtime.stats.workspaceSpills, 1)

    runtime.restore()
    assert.equal(Object.hasOwn(store, 'saveText'), false, 'the official prototype method is restored')
    const afterRestore = await store.saveText({
      owner: { sessionId: 'session-A' },
      suggestedName: 'after-restore.txt',
      content: 'original behavior',
    })
    assert.equal(afterRestore.locator.toLowerCase().startsWith((resolve(defaultRoot) + sep).toLowerCase()), true)
    await stopContext(ctx)
    ctx = undefined
  } finally {
    if (ctx !== undefined) await stopContext(ctx)
    await rm(base, { recursive: true, force: true })
  }
})

function largeOutputSpec(cwd) {
  const collect = { maxBytes: 64, spill: { maxBytes: 100000 } }
  if (process.platform === 'win32') {
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    return {
      argv: [powershell, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "[Console]::Out.Write(('0123456789' * 600))"],
      cwd,
      stdio: { stdin: 'ignore', stdout: collect, stderr: { ...collect } },
      graceMs: 5000,
    }
  }
  return {
    argv: ['/bin/sh', '-c', 'i=0; while [ $i -lt 600 ]; do printf 0123456789; i=$((i+1)); done'],
    cwd,
    stdio: { stdin: 'ignore', stdout: collect, stderr: { ...collect } },
    graceMs: 5000,
  }
}

test('complete subprocess output spills into the active session workspace .dsh/spill', { skip }, async () => {
  if (process.platform === 'win32') {
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (!existsSync(powershell)) return
  }
  const base = await mkdtemp(join(tmpdir(), 'dsh-sync-subprocess-'))
  const work = join(base, 'SyncedProject')
  const fallbackDir = join(base, 'fallback-spill')
  await mkdir(work, { recursive: true })
  await mkdir(fallbackDir, { recursive: true })
  let ctx
  try {
    ctx = new cordis.Context()
    class FakeAgents extends cordis.Service {
      constructor(ctx) {
        super(ctx, 'agents')
        this.current = undefined
      }
      currentInitiator() {
        return this.current === undefined ? undefined : { id: this.current }
      }
    }
    await ctx.plugin(FakeAgents).await()
    await ctx.plugin(subprocessLocal.default).await()
    const service = ctx.subprocess
    const previous = { spillDir: fallbackDir }
    service.internals = previous
    const runtime = new RuntimeFilesSync(ctx, {
      router: makeRouter({ 'session-A': work }),
      spillLocal,
      log: logger,
      config: {},
    })
    runtime.install()
    runtime.install()
    assert.equal(runtime.subprocessPatched, true)
    ctx.agents.current = 'session-A'
    const handle = service.spawn(largeOutputSpec(work))
    const outcome = await handle.done
    assert.equal(outcome.exitCode, 0)
    const output = handle.collected.stdout.readFrom(0)
    assert.equal(output.lossy, true)
    assert.equal(output.text.length, 64)
    assert.ok(output.spillPath, 'the complete stream has a spill file')
    const expectedDir = spillSessionDirForWorkspace(work, 'session-A')
    assert.equal(output.spillPath.toLowerCase().startsWith((expectedDir + sep).toLowerCase()), true)
    assert.equal((await readFile(output.spillPath)).byteLength, 6000)
    assert.equal(service.internals, previous, 'the provider internals are restored after the synchronous spawn')
    assert.equal(runtime.stats.workspaceSubprocessSpawns, 1)
    assert.equal(runtime.stats.centralSubprocessSpawns, 0)
    assert.equal(runtime.stats.errors.length, 0)
    await handle.waitForExit()

    // A central/legacy session keeps the provider's pre-existing behavior.
    ctx.agents.current = 'session-legacy-central'
    const legacy = service.spawn(largeOutputSpec(work))
    assert.equal((await legacy.done).exitCode, 0)
    const legacyOutput = legacy.collected.stdout.readFrom(0)
    assert.ok(legacyOutput.spillPath)
    assert.equal(legacyOutput.spillPath.toLowerCase().startsWith((resolve(fallbackDir) + sep).toLowerCase()), true)
    assert.equal(runtime.stats.centralSubprocessSpawns, 1)
    await legacy.waitForExit()

    runtime.restore()
    assert.equal(Object.hasOwn(service, 'spawn'), false, 'the official spawn method is restored')
    await stopContext(ctx)
    ctx = undefined
  } finally {
    if (ctx !== undefined) await stopContext(ctx)
    await rm(base, { recursive: true, force: true })
  }
})

test('Office conversion outputs are saved under the owning workspace .dsh', { skip }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-sync-office-'))
  const work = join(base, 'SyncedProject')
  const centralOutputs = join(base, 'office-outputs')
  await mkdir(work, { recursive: true })
  let ctx
  try {
    ctx = new cordis.Context()
    const config = { ...officeKitModule.Config({}), outputDirectory: centralOutputs }
    await ctx.plugin(officeKitModule.default ?? officeKitModule.OfficeKit, config).await()
    const kit = ctx.officeKit
    const originalStore = kit.outputs
    const sync = new OfficeOutputsSync(ctx, {
      router: makeRouter({ 'session-A': work }),
      log: logger,
      config: {},
    })
    sync.install()
    sync.install()
    assert.equal(sync.installed, true)

    const workspacePath = await kit.outputs.save('session-A', 'report.xlsx', Buffer.from('converted workbook bytes'))
    assert.equal(
      workspacePath.toLowerCase().startsWith((officeKitOutputRootForWorkspace(work) + sep).toLowerCase()),
      true,
    )
    assert.equal(await readFile(workspacePath, 'utf8'), 'converted workbook bytes')
    assert.equal(sync.stats.workspaceSaves, 1)
    assert.equal(sync.stats.centralSaves, 0)
    assert.equal(sync.stats.saveFallbacks, 0)
    assert.equal(existsSync(centralOutputs), false, 'the central Office output root is untouched for a workspace session')

    await kit.outputs.release('session-A')
    assert.equal(existsSync(workspacePath), false, 'the official per-session release also removes workspace outputs')
    assert.equal(sync.stats.releases, 1)

    const legacyPath = await kit.outputs.save('session-legacy-central', 'legacy.pdf', Buffer.from('legacy output'))
    assert.equal(
      legacyPath.toLowerCase().startsWith((resolve(centralOutputs) + sep).toLowerCase()),
      true,
    )
    assert.equal(sync.stats.centralSaves, 1)
    await kit.outputs.release('session-legacy-central')

    sync.restore()
    assert.equal(kit.outputs, originalStore, 'the original official OutputStore is restored')
    await stopContext(ctx)
    ctx = undefined
  } finally {
    if (ctx !== undefined) await stopContext(ctx)
    await rm(base, { recursive: true, force: true })
  }
})
