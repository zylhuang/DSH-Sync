#!/usr/bin/env node
/**
 * Move chosen legacy central sessions (and the attachment objects they use)
 * into the workspace-native .dsh store. Dry-run by default.
 *
 * Online mode (default) reads workspace-sync's status.json and refuses to move
 * a session that is currently live on this host. The tool stages copies,
 * validates them with the official JSONL backend, waits for a fresh live
 * status, moves the originals into a local backup, then installs the copies.
 * It never rewrites session events or attachment references.
 *
 * Usage:
 *   node tools/migrate-session.mjs --workspace "<abs workspace>" --session "<id>" [--session "<id>"] [--apply]
 *        [--keep-central-attachments] [--offline]
 */
import { chmodSync, constants as fsConstants, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, utimesSync, writeSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createZstdDecompress } from 'node:zlib'
import {
  attachmentsRootForWorkspace,
  isPathInside,
  pathKey,
  sessionRootForWorkspace,
} from '../lib/core.js'
import {
  attachmentStoreHashFromRelativePath,
  collectSessionTree,
  findAttachmentHashes,
  partitionAttachmentHashes,
} from '../lib/migration.js'

const { COPYFILE_EXCL } = fsConstants
const LOG_FILENAME = 'session.v4.jsonl.zstd'
const MAX_STATUS_AGE_MS = 60_000
const STAGING_FLAG = '--staging-'

function usage() {
  console.error('Usage: node tools/migrate-session.mjs --workspace "<workspace>" --session "<id>" [--session "<id>"]... [--apply] [--offline] [--keep-central-attachments]')
}

class UsageError extends Error {}

function parseArgs(argv) {
  const options = {
    apply: false,
    offline: false,
    keepCentralAttachments: false,
    workspace: undefined,
    sessionIds: [],
    help: false,
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const next = () => {
      if (index + 1 >= argv.length) throw new UsageError(`${arg} requires a value`)
      return argv[++index]
    }
    switch (arg) {
      case '--workspace': options.workspace = next(); break
      case '--session': options.sessionIds.push(next()); break
      case '--apply': options.apply = true; break
      case '--offline': options.offline = true; break
      case '--keep-central-attachments': options.keepCentralAttachments = true; break
      case '--help':
      case '-h': options.help = true; break
      default: throw new UsageError(`unknown option: ${arg}`)
    }
  }
  if (options.help) return options
  if (options.workspace === undefined) throw new UsageError('--workspace is required')
  if (!isAbsolute(options.workspace)) throw new UsageError('--workspace must be an absolute path')
  if (options.sessionIds.length === 0) throw new UsageError('at least one --session is required')
  options.workspace = resolve(options.workspace)
  options.sessionIds = [...new Set(options.sessionIds.map(value => String(value).trim()).filter(Boolean))]
  if (options.sessionIds.length === 0) throw new UsageError('at least one non-empty --session is required')
  return options
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${label} at ${path}: ${error?.message ?? error}`)
  }
}

function readStatus(dshHome) {
  const statusPath = join(dshHome, 'workspace-sync', 'status.json')
  if (!existsSync(statusPath)) return { statusPath, status: undefined }
  return { statusPath, status: readJson(statusPath, 'workspace-sync status') }
}

function statusHasLiveSessions(status, sessionIds) {
  if (!Array.isArray(status?.router?.liveSessions)) return undefined
  const live = new Set(status.router.liveSessions.map(String))
  return sessionIds.filter(id => live.has(String(id)))
}

function assertOnlineStatus(status, sessionIds, label) {
  if (status === undefined) throw new Error(`${label}: workspace-sync status.json does not exist; start DSH once so the plugin can report live sessions`)
  if (status.stopped === true) throw new Error(`${label}: workspace-sync is marked stopped; start DSH/plugin or rerun with --offline after confirming DSH is closed`)
  if (status.router?.installed !== true) throw new Error(`${label}: workspace-sync is not installed in the running host`)
  const generatedAt = Date.parse(status.generatedAt)
  if (!Number.isFinite(generatedAt)) throw new Error(`${label}: workspace-sync status has no valid generatedAt`)
  if (Date.now() - generatedAt > MAX_STATUS_AGE_MS) {
    throw new Error(`${label}: workspace-sync status is ${Math.round((Date.now() - generatedAt) / 1000)}s old; start/reload DSH/plugin before migrating`)
  }
  const conflicts = statusHasLiveSessions(status, sessionIds)
  if (conflicts === undefined) throw new Error(`${label}: workspace-sync status has no liveSessions list; upgrade/reload the plugin first`)
  if (conflicts.length > 0) {
    throw new Error(`${label}: refusing to move live session(s): ${conflicts.join(', ')}. Close those sessions or exit DSH, then retry`)
  }
}

async function waitForFreshColdStatus(dshHome, sessionIds, afterTimestamp, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const { status } = readStatus(dshHome)
    if (status !== undefined) {
      const generatedAt = Date.parse(status.generatedAt)
      if (Number.isFinite(generatedAt) && generatedAt > afterTimestamp) {
        assertOnlineStatus(status, sessionIds, 'final live check')
        return status
      }
      if (status.stopped === true) {
        throw new Error('final live check: workspace-sync became stopped during migration; close DSH and rerun with --offline after confirming it is closed')
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`final live check: no fresh workspace-sync status arrived within ${Math.round(timeoutMs / 1000)}s; refusing to move source logs`)
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  }
}

async function hashFile(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function scanLogHashes(path) {
  const hashes = new Set()
  let carry = ''
  for await (const chunk of createReadStream(path).pipe(createZstdDecompress())) {
    const text = carry + chunk.toString('utf8')
    findAttachmentHashes(text, hashes)
    // A full attachment ref is well under 200 bytes; retain enough to join a
    // ref split across decompressor chunks.
    carry = text.slice(-200)
  }
  return hashes
}

async function scanLogHashesWithRetry(path, attempts = 3) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await scanLogHashes(path)
    } catch (error) {
      lastError = error
      if (attempt + 1 < attempts) await new Promise(resolvePromise => setTimeout(resolvePromise, 250 * (attempt + 1)))
    }
  }
  throw lastError
}

/** Recursively list files while following directory links but not link cycles. */
function walkFiles(root, accept) {
  const result = []
  if (!existsSync(root)) return result
  const seenDirectories = new Set()
  const visit = (directory) => {
    let real
    try {
      real = realpathSync(directory)
    } catch (error) {
      throw new Error(`cannot resolve directory ${directory}: ${error?.message ?? error}`)
    }
    const realKey = pathKey(real)
    if (seenDirectories.has(realKey)) return
    seenDirectories.add(realKey)
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch (error) {
      throw new Error(`cannot read directory ${directory}: ${error?.message ?? error}`)
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      let info
      try {
        info = statSync(path)
      } catch (error) {
        throw new Error(`cannot inspect ${path}: ${error?.message ?? error}`)
      }
      if (info.isDirectory()) visit(path)
      else if (info.isFile() && (accept === undefined || accept(path))) result.push(path)
    }
  }
  if (!isDirectory(root)) return result
  visit(root)
  return result
}

function listSessionLogs(root) {
  return walkFiles(root, path => basename(path) === LOG_FILENAME)
}

function sessionIdOfLog(path) {
  return basename(dirname(path))
}

/** Copy a file to a new path, preserving atime/mtime and flushing it. */
function copyFileExclusive(source, destination) {
  const sourceStat = statSync(source)
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(source, destination, COPYFILE_EXCL)
  // Attachment objects on some machines carry the Windows ReadOnly attribute.
  // copyFileSync preserves it, which makes an r+ fsync open fail with EPERM.
  // DSH-owned data files are owner-only read/write, so normalize the copy.
  chmodSync(destination, 0o600)
  const fd = openSync(destination, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  utimesSync(destination, sourceStat.atime, sourceStat.mtime)
}

/** Move within the same DSH_HOME volume; cross-volume fallback copies + verifies + unlinks. */
async function moveFile(source, destination, expectedHash) {
  mkdirSync(dirname(destination), { recursive: true })
  if (existsSync(destination)) throw new Error(`refusing to overwrite ${destination}`)
  try {
    renameSync(source, destination)
    return
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
  }
  copyFileExclusive(source, destination)
  const copied = await hashFile(destination)
  if (copied !== expectedHash) {
    rmSync(destination, { force: true })
    throw new Error(`copy verification failed for ${destination}`)
  }
  unlinkSync(source)
}

function pruneEmptyParents(start, stop) {
  let current = resolve(start)
  const boundary = resolve(stop)
  while (pathKey(current) !== pathKey(boundary) && isPathInside(boundary, current)) {
    try {
      rmdirSync(current)
    } catch {
      return
    }
    current = dirname(current)
  }
}

function writeManifest(path, manifest) {
  const temporary = `${path}.${process.pid}.tmp`
  writeFileUtf8Durable(temporary, JSON.stringify(manifest, null, 2))
  renameSync(temporary, path)
}

function writeFileUtf8Durable(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  const fd = openSync(path, 'w')
  try {
    const bytes = Buffer.from(text, 'utf8')
    let offset = 0
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset)
      if (written <= 0) throw new Error(`short write to ${path}`)
      offset += written
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function loadOfficialModule(specifier) {
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir !== 'string' || installDir === '') {
    throw new Error('DSH_INSTALL_DIR is not set; run this from a DSH-managed shell or set it to the installed @deepseek-ai/dsh directory')
  }
  const require = createRequire(join(installDir, 'package.json'))
  return import(pathToFileURL(require.resolve(specifier)).href)
}

async function withBackend(cordis, jsonl, root, operation) {
  const ctx = new cordis.Context()
  try {
    await ctx.plugin(jsonl, { root }).await()
    return await operation(ctx.sessionPersistence)
  } finally {
    await ctx.stop?.().catch(() => {})
  }
}

async function inspectCentral(cordis, jsonl, centralRoot, requestedIds) {
  return await withBackend(cordis, jsonl, centralRoot, async (backend) => {
    const snapshots = await backend.list()
    const snapshotsById = new Map(snapshots.map(snapshot => [String(snapshot.header.id), snapshot]))
    const selected = collectSessionTree(snapshots.map(snapshot => snapshot.header), requestedIds)
    const sources = []
    for (const id of selected) {
      const snapshot = snapshotsById.get(id)
      if (snapshot === undefined) throw new Error(`session disappeared from the central store during inspection: ${id}`)
      if (snapshot.formatStatus !== 'current') {
        throw new Error(`refusing to migrate session ${id}: official backend reports format ${String(snapshot.formatStatus)}`)
      }
      const sourcePath = snapshot.location?.path
      if (typeof sourcePath !== 'string') throw new Error(`session ${id} has no JSONL storage location`)
      const source = resolve(sourcePath)
      if (!isPathInside(centralRoot, source)) throw new Error(`session ${id} resolves outside the central session root: ${source}`)
      if (!lstatSync(source).isFile()) throw new Error(`session ${id} storage is not a regular file: ${source}`)
      const handle = await backend.open(snapshot.header.id, 'read')
      let eventCount
      try {
        eventCount = (await handle.read()).events.length
      } finally {
        await handle.close()
      }
      sources.push({
        id,
        source,
        bytes: snapshot.sizeBytes,
        eventCount,
      })
    }
    return sources
  })
}

async function validateLogsAt(cordis, jsonl, root, expectedSessions) {
  return await withBackend(cordis, jsonl, root, async (backend) => {
    const listed = new Map((await backend.list()).map(snapshot => [String(snapshot.header.id), snapshot]))
    const results = []
    for (const expected of expectedSessions) {
      const snapshot = listed.get(String(expected.id))
      if (snapshot === undefined) throw new Error(`official backend does not list ${expected.id} under ${root}`)
      if (snapshot.formatStatus !== 'current') throw new Error(`official backend reports ${expected.id} as ${String(snapshot.formatStatus)} under ${root}`)
      const handle = await backend.open(snapshot.header.id, 'read')
      try {
        const events = (await handle.read()).events.length
        if (expected.eventCount !== undefined && events !== expected.eventCount) {
          throw new Error(`event count changed for ${expected.id}: ${events} !== ${expected.eventCount}`)
        }
        results.push({ id: String(expected.id), events })
      } finally {
        await handle.close()
      }
    }
    return results
  })
}

function scanSummary(plan) {
  const sharedSessions = Object.entries(plan.attachments.sharedBy)
    .map(([id, value]) => ({ id, hashes: value.hashes, files: value.files }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return {
    tool: 'migrate-session',
    mode: plan.mode,
    workspace: plan.workspace,
    runStartedAt: new Date(plan.runStartedAt).toISOString(),
    backupRoot: plan.backupRoot,
    sessions: plan.sessions.map(session => ({
      id: session.id,
      role: session.requested ? 'requested' : 'descendant',
      source: session.source,
      destination: session.destination,
      bytes: session.bytes,
      eventCount: session.eventCount,
      sha256: session.sha256,
    })),
    attachments: {
      referencedHashes: plan.attachments.targetHashes.length,
      centralFilesFound: plan.attachments.entries.length,
      bytes: plan.attachments.bytes,
      sharedHashes: plan.attachments.sharedHashes.length,
      sharedFilesAtCentral: plan.attachments.entries.filter(entry => entry.shared).length,
      exclusiveHashes: plan.attachments.exclusiveHashes.length,
      centralFilesToMove: plan.attachments.entries.filter(entry => entry.removeCentral).length,
      missingHashes: plan.attachments.missing,
      sharedSessions,
      keepCentralAttachments: plan.keepCentralAttachments,
    },
    scan: {
      otherLogs: plan.scan.otherLogs,
      otherLogsScanned: plan.scan.scanned,
      failures: plan.scan.failures,
      skippedForKeepCentral: plan.scan.skipped,
    },
    status: plan.mode === 'apply' ? plan.result : 'dry-run only; nothing was changed',
  }
}

function assertNoExistingDestinations(plan) {
  for (const session of plan.sessions) {
    if (existsSync(session.destination)) throw new Error(`workspace destination already exists: ${session.destination}`)
  }
  for (const entry of plan.attachments.entries) {
    if (existsSync(entry.destination)) throw new Error(`workspace attachment destination already exists: ${entry.destination}`)
  }
}

async function applyMigration(plan, { cordis, jsonl }) {
  if (!plan.keepCentralAttachments && plan.scan.failures.length > 0) {
    throw new Error(`cannot prove which attachments are shared: ${plan.scan.failures.length} session log(s) could not be scanned. Close/stop DSH and use --offline, or pass --keep-central-attachments to keep all central attachment objects`)
  }
  if (plan.attachments.missing.length > 0) {
    throw new Error(`cannot migrate: ${plan.attachments.missing.length} referenced attachment hash(es) have no central store entry; nothing was changed`)
  }
  assertNoExistingDestinations(plan)
  if (existsSync(plan.backupRoot)) throw new Error(`backup directory already exists: ${plan.backupRoot}`)

  const backupRoot = plan.backupRoot
  const stagingRoot = plan.stagingRoot
  const manifestPath = join(backupRoot, 'manifest.json')
  const appliedDestinations = []
  const movedSources = []
  const manifest = {
    ...plan,
    manifestVersion: 1,
    result: { status: 'in-progress' },
  }
  mkdirSync(backupRoot, { recursive: true })
  writeManifest(manifestPath, manifest)

  try {
    // 1. Build validated staged copies. Sources are not changed yet.
    for (const session of plan.sessions) {
      copyFileExclusive(session.source, session.staging)
      const stagedHash = await hashFile(session.staging)
      if (stagedHash !== session.sha256) throw new Error(`staged log hash mismatch for ${session.id}`)
    }
    for (const entry of plan.attachments.entries) {
      copyFileExclusive(entry.source, entry.staging)
      const stagedHash = await hashFile(entry.staging)
      if (stagedHash !== entry.hash) throw new Error(`attachment ${entry.hash} in central store does not match its content address: ${entry.source}`)
    }
    const stagedValidation = await validateLogsAt(cordis, jsonl, join(stagingRoot, 'sessions'), plan.sessions)

    // 2. Ensure the host is still alive and none of the selected sessions
    // became live while we prepared the copies. Require a status written after
    // this run began, so the check cannot be an old snapshot.
    if (!plan.offline) {
      // Require a live-status write from after all preparation. Otherwise a
      // status captured near the start could be accepted just because it is
      // newer than runStartedAt even though a session was opened since.
      await waitForFreshColdStatus(plan.dshHome, plan.sessions.map(session => session.id), Date.now())
    }

    // 3. Move the originals into the local backup. This is the only point at
    // which central sources disappear. Each source is verified immediately
    // before the move.
    for (const session of plan.sessions) {
      const sourceHash = await hashFile(session.source)
      if (sourceHash !== session.sha256) throw new Error(`source log changed after planning: ${session.source}`)
      await moveFile(session.source, session.backup, session.sha256)
      movedSources.push({ original: session.source, backup: session.backup, hash: session.sha256 })
    }
    for (const entry of plan.attachments.entries) {
      if (!entry.removeCentral) continue
      const sourceHash = await hashFile(entry.source)
      if (sourceHash !== entry.hash) throw new Error(`source attachment changed after planning: ${entry.source}`)
      await moveFile(entry.source, entry.backup, entry.hash)
      movedSources.push({ original: entry.source, backup: entry.backup, hash: entry.hash })
    }

    // 4. Publish the validated copies into the workspace-native stores.
    for (const session of plan.sessions) {
      await moveFile(session.staging, session.destination, session.sha256)
      appliedDestinations.push(session.destination)
    }
    for (const entry of plan.attachments.entries) {
      await moveFile(entry.staging, entry.destination, entry.hash)
      appliedDestinations.push(entry.destination)
    }

    // 5. Validate what DSH will actually open and verify all workspace copies.
    const finalValidation = await validateLogsAt(cordis, jsonl, plan.workspace.sessionRoot, plan.sessions)
    for (const entry of plan.attachments.entries) {
      const copied = await hashFile(entry.destination)
      if (copied !== entry.hash) throw new Error(`workspace attachment hash mismatch: ${entry.destination}`)
    }

    // 6. Clean only empty directories left by the moves.
    for (const session of plan.sessions) pruneEmptyParents(dirname(session.source), plan.centralRoot)
    for (const entry of plan.attachments.entries) {
      if (entry.removeCentral) pruneEmptyParents(dirname(entry.source), plan.attachments.centralRoot)
    }
    rmSync(stagingRoot, { recursive: true, force: true })

    plan.result = {
      status: 'applied',
      validatedAt: new Date().toISOString(),
      centralSessionsMoved: plan.sessions.length,
      centralAttachmentsMoved: plan.attachments.entries.filter(entry => entry.removeCentral).length,
      workspaceSessions: finalValidation.map(item => ({ id: item.id, events: item.events })),
      sharedCentralAttachmentsKept: plan.attachments.entries.filter(entry => !entry.removeCentral).length,
      stagingRemoved: true,
    }
    manifest.result = plan.result
    writeManifest(manifestPath, manifest)
    return plan.result
  } catch (error) {
    // Best-effort restoration: remove installed workspace files, then put
    // moved central originals back. The manifest and backup stay on disk for
    // manual recovery if an IO failure prevents this.
    const rollbackErrors = []
    for (const destination of [...appliedDestinations].reverse()) {
      try {
        if (existsSync(destination)) unlinkSync(destination)
      } catch (rollbackError) {
        rollbackErrors.push(`${destination}: ${String(rollbackError?.message ?? rollbackError)}`)
      }
    }
    for (const moved of [...movedSources].reverse()) {
      try {
        if (!existsSync(moved.original) && existsSync(moved.backup)) {
          await moveFile(moved.backup, moved.original, moved.hash)
        }
      } catch (rollbackError) {
        rollbackErrors.push(`${moved.original}: ${String(rollbackError?.message ?? rollbackError)}`)
      }
    }
    manifest.result = {
      status: 'failed',
      failedAt: new Date().toISOString(),
      error: String(error?.message ?? error),
      rollbackErrors,
    }
    try {
      writeManifest(manifestPath, manifest)
    } catch {}
    throw new Error(`migration failed and was ${rollbackErrors.length === 0 ? 'rolled back' : 'only partially rolled back'}: ${error?.message ?? error}${rollbackErrors.length > 0 ? `\nrollback errors:\n${rollbackErrors.join('\n')}` : ''}`)
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    usage()
    return
  }
  const workspace = resolve(options.workspace)
  if (!isDirectory(workspace)) throw new Error(`workspace directory does not exist: ${workspace}`)
  const dshHome = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
  const centralRoot = join(dshHome, 'sessions')
  const centralAttachmentsRoot = join(dshHome, 'attachments', 'v1')
  if (!isDirectory(centralRoot)) throw new Error(`central sessions root does not exist: ${centralRoot}`)
  const workspaceRoot = sessionRootForWorkspace(workspace)
  const workspaceAttachmentsRoot = attachmentsRootForWorkspace(workspace)

  const { status, statusPath } = readStatus(dshHome)
  if (status === undefined) throw new Error(`workspace-sync status is missing (${statusPath}); start DSH once or use a previous profile state`)
  const workspaceInfo = status?.router?.workspaces?.find(info => typeof info.mainDir === 'string' && pathKey(info.mainDir) === pathKey(workspace))
  if (workspaceInfo === undefined) throw new Error(`workspace is not registered in workspace-sync: ${workspace}`)
  if (!options.offline) assertOnlineStatus(status, options.sessionIds, 'initial live check')

  const workspaceRegistry = readJson(join(dshHome, 'storages', 'workspace.json'), 'workspace registry')
  const workspaceRecord = workspaceRegistry?.tables?.workspaces?.[workspaceInfo.id]
  if (workspaceRecord === undefined || !Array.isArray(workspaceRecord.sessionIds)) {
    throw new Error(`workspace registry has no session membership for ${workspaceInfo.id}`)
  }
  const missingMembership = options.sessionIds.filter(id => !workspaceRecord.sessionIds.map(String).includes(id))
  if (missingMembership.length > 0) {
    throw new Error(`requested session(s) are not members of workspace "${workspaceInfo.title}": ${missingMembership.join(', ')}`)
  }

  const cordis = await loadOfficialModule('@deepseek-ai/cordis')
  const jsonl = await loadOfficialModule('@deepseek-ai/dsh-session-persistence-jsonl')
  const runStartedAt = Date.now()
  const centralSources = await inspectCentral(cordis, jsonl, centralRoot, options.sessionIds)
  const selectedIds = new Set(centralSources.map(source => source.id))
  const selectedIdsArray = [...selectedIds]
  if (!options.offline) {
    const { status: currentStatus } = readStatus(dshHome)
    assertOnlineStatus(currentStatus, selectedIdsArray, 'initial live check')
  }

  // Every selected session must still be central-only and each source dir must
  // contain only the canonical log file.
  const workspaceLogs = new Map()
  for (const info of status?.router?.workspaces ?? []) {
    if (typeof info.root !== 'string' || !isDirectory(info.root)) continue
    for (const file of listSessionLogs(info.root)) workspaceLogs.set(pathKey(file), file)
  }
  for (const file of workspaceLogs.values()) {
    if (selectedIds.has(sessionIdOfLog(file))) {
      throw new Error(`session ${sessionIdOfLog(file)} already exists in a workspace session store: ${file}`)
    }
  }
  for (const source of centralSources) {
    const directory = dirname(source.source)
    const entries = readdirSync(directory, { withFileTypes: true })
    const unexpected = entries.filter(entry => entry.name !== LOG_FILENAME)
    if (unexpected.length > 0) {
      throw new Error(`central session directory ${directory} contains unexpected files (${unexpected.map(entry => entry.name).join(', ')}); refusing to move it`)
    }
    source.requested = options.sessionIds.includes(source.id)
    source.destination = join(workspaceRoot, relative(centralRoot, source.source))
    source.sha256 = await hashFile(source.source)
    if (existsSync(source.destination)) throw new Error(`workspace session destination already exists: ${source.destination}`)
    source.staging = join(dshHome, 'workspace-sync', 'migrations', 'STAGING', 'sessions', relative(centralRoot, source.source))
    source.backup = join(dshHome, 'workspace-sync', 'migrations', 'STAGING', 'central', 'sessions', relative(centralRoot, source.source))
  }

  const targetHashes = new Set()
  for (const source of centralSources) {
    for (const hash of await scanLogHashes(source.source)) targetHashes.add(hash)
  }

  const otherLogFiles = new Map()
  for (const file of listSessionLogs(centralRoot)) {
    if (!centralSources.some(source => pathKey(source.source) === pathKey(file))) otherLogFiles.set(pathKey(file), file)
  }
  for (const [key, file] of workspaceLogs) otherLogFiles.set(key, file)

  const sharedBy = {}
  const referencedByOther = new Set()
  const scanFailures = []
  let scanned = 0
  const skipSharingScan = options.keepCentralAttachments || targetHashes.size === 0
  if (!skipSharingScan) {
    for (const file of otherLogFiles.values()) {
      try {
        // Other sessions may be live and still being appended. Retry a
        // transient zstd tail failure before treating the log as unscannable.
        const hashes = await scanLogHashesWithRetry(file)
        scanned += 1
        let sharedCount = 0
        for (const hash of hashes) {
          if (!targetHashes.has(hash)) continue
          referencedByOther.add(hash)
          sharedCount += 1
        }
        if (sharedCount > 0) {
          const id = sessionIdOfLog(file)
          const entry = sharedBy[id] ?? { hashes: 0, files: 0 }
          entry.hashes += sharedCount
          entry.files += 1
          sharedBy[id] = entry
        }
      } catch (error) {
        scanFailures.push({
          session: sessionIdOfLog(file),
          path: file,
          message: String(error?.message ?? error),
        })
      }
    }
  }

  const { shared: sharedHashes, exclusive: exclusiveHashes } = partitionAttachmentHashes(targetHashes, referencedByOther)
  const centralEntries = []
  const entriesByHash = new Map()
  if (targetHashes.size > 0) {
    for (const file of walkFiles(centralAttachmentsRoot)) {
      const rel = relative(centralAttachmentsRoot, file)
      const hash = attachmentStoreHashFromRelativePath(rel)
      if (hash === undefined || !targetHashes.has(hash)) continue
      const entry = {
        hash,
        source: file,
        relativePath: rel,
        bytes: statSync(file).size,
        shared: sharedHashes.includes(hash),
        removeCentral: !options.keepCentralAttachments && exclusiveHashes.includes(hash),
      }
      const list = entriesByHash.get(hash) ?? []
      list.push(entry)
      entriesByHash.set(hash, list)
      centralEntries.push(entry)
    }
  }
  const missingHashes = [...targetHashes].filter(hash => !entriesByHash.has(hash))
  const nowIso = new Date().toISOString()
  const backupStamp = nowIso.replace(/[:.]/g, '-')
  const backupRoot = join(dshHome, 'workspace-sync', 'migrations', backupStamp)
  const stagingRoot = join(backupRoot, 'staging')
  for (const session of centralSources) {
    session.staging = join(backupRoot, 'staging', 'sessions', relative(centralRoot, session.source))
    session.backup = join(backupRoot, 'central', 'sessions', relative(centralRoot, session.source))
  }
  for (const entry of centralEntries) {
    entry.staging = join(backupRoot, 'staging', 'attachments', 'v1', relative(centralAttachmentsRoot, entry.source))
    entry.backup = join(backupRoot, 'central', 'attachments', 'v1', relative(centralAttachmentsRoot, entry.source))
    entry.destination = join(workspaceAttachmentsRoot, relative(centralAttachmentsRoot, entry.source))
    if (existsSync(entry.destination)) throw new Error(`workspace attachment destination already exists: ${entry.destination}`)
  }

  const plan = {
    mode: options.apply ? 'apply' : 'dry-run',
    createdAt: nowIso,
    runStartedAt,
    offline: options.offline,
    keepCentralAttachments: options.keepCentralAttachments,
    dshHome,
    centralRoot,
    centralAttachmentsRoot: centralAttachmentsRoot,
    workspace: {
      path: workspace,
      id: String(workspaceInfo.id),
      title: workspaceInfo.title,
      sessionRoot: workspaceRoot,
      attachmentsRoot: workspaceAttachmentsRoot,
      registered: true,
    },
    sessions: centralSources,
    attachments: {
      targetHashes: [...targetHashes].sort(),
      sharedHashes,
      exclusiveHashes,
      sharedBy,
      entries: centralEntries.sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
      bytes: centralEntries.reduce((total, entry) => total + entry.bytes, 0),
      missing: missingHashes,
      centralRoot: centralAttachmentsRoot,
    },
    scan: {
      otherLogs: otherLogFiles.size,
      scanned,
      failures: scanFailures,
      skipped: skipSharingScan,
    },
    backupRoot,
    stagingRoot,
  }
  const summary = scanSummary(plan)
  if (!options.apply) {
    console.log(JSON.stringify(summary, null, 2))
    console.error('Dry-run only. Re-run with --apply to stage, back up and move these files.')
    return
  }
  if (plan.scan.failures.length > 0 && !options.keepCentralAttachments) {
    console.log(JSON.stringify(summary, null, 2))
    throw new Error(`cannot apply: ${plan.scan.failures.length} session log(s) could not be scanned for shared attachments; rerun with --keep-central-attachments or fix scanning first`)
  }
  if (plan.attachments.missing.length > 0) {
    console.log(JSON.stringify(summary, null, 2))
    throw new Error(`cannot apply: ${plan.attachments.missing.length} referenced attachment hash(es) are missing from the central store`)
  }
  const result = await applyMigration(plan, { cordis, jsonl })
  console.log(JSON.stringify({ ...summary, status: 'applied', result, backupRoot }, null, 2))
}

export {
  applyMigration,
  assertOnlineStatus,
  hashFile,
  moveFile,
  parseArgs,
  scanLogHashes,
  walkFiles,
  waitForFreshColdStatus,
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`migrate-session: ${error?.message ?? error}`)
    if (error instanceof UsageError) usage()
    process.exitCode = error instanceof UsageError ? 2 : 1
  })
}
