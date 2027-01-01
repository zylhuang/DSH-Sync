#!/usr/bin/env node
/**
 * Offline repair for native DSH v4 session logs whose middle was corrupted by
 * false crash-recovery closers. Runs a dry-run by default; --apply creates a
 * local backup first, then atomically replaces the synced log.
 */
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import {
  closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, renameSync, rmSync, writeSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { applyInertReplacements, planFalseInterruptedCloserRepair } from '../lib/repair.js'

function usage() {
  console.error('Usage: node tools/repair-session.mjs <absolute-path-to-session.v4.jsonl.zstd> [--apply]')
}

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const source = args.find(arg => !arg.startsWith('--'))
if (source === undefined || args.some(arg => arg.startsWith('--') && arg !== '--apply')) {
  usage()
  process.exit(2)
}
if (!process.env.DSH_INSTALL_DIR) {
  console.error('DSH_INSTALL_DIR is not set. Run this from a DSH-managed shell or set it to the installed @deepseek-ai/dsh directory.')
  process.exit(2)
}

const raw = readFileSync(source)
const originalHash = createHash('sha256').update(raw).digest('hex')
let text
try {
  text = zstdDecompressSync(raw).toString('utf8')
} catch (error) {
  console.error(`Cannot decompress ${source}: ${error.message}`)
  process.exit(1)
}
const lines = text.split('\n')
if (lines.at(-1) === '') lines.pop()
if (lines.length < 2) {
  console.error('The session log has no events.')
  process.exit(1)
}
const headerLine = lines[0]
const header = JSON.parse(headerLine)
if (header.type !== 'session' || header.version !== 4) {
  console.error(`Unsupported session header: type=${String(header.type)} version=${String(header.version)}. This tool handles native v4 logs only.`)
  process.exit(1)
}
let events
try {
  events = lines.slice(1).map(line => JSON.parse(line))
} catch (error) {
  console.error(`The physical log contains a malformed JSON record: ${error.message}`)
  process.exit(1)
}
let plan
try {
  plan = planFalseInterruptedCloserRepair(events)
} catch (error) {
  console.error(`Cannot plan repair: ${error.message}`)
  process.exit(1)
}
if (plan.replacements.length === 0) {
  console.error('No recognized false-interrupted-closer pattern was found; the file was not changed.')
  process.exit(1)
}

const repaired = applyInertReplacements(events, plan.replacements)
const headerFrame = zstdCompressSync(Buffer.from(`${headerLine}\n`, 'utf8'))
const body = `${repaired.map(event => JSON.stringify(event)).join('\n')}\n`
const repairedBytes = Buffer.concat([headerFrame, zstdCompressSync(Buffer.from(body, 'utf8'))])

const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const cordis = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
const jsonl = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session-persistence-jsonl')).href)
const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-session-repair-'))
let validatedCount
try {
  const rel = join(basename(dirname(dirname(source))), basename(dirname(source)), 'session.v4.jsonl.zstd')
  const dest = join(tempRoot, 'sessions', rel)
  mkdirSync(dirname(dest), { recursive: true })
  const { writeFileSync } = await import('node:fs')
  writeFileSync(dest, repairedBytes)
  const ctx = new cordis.Context()
  let handle
  try {
    await ctx.plugin(jsonl, { root: join(tempRoot, 'sessions') }).await()
    const backend = ctx.sessionPersistence
    if (await backend.stat(header.id) === undefined) throw new Error('official backend cannot stat repaired session')
    handle = await backend.open(header.id, 'read')
    const result = await handle.read()
    if (result.events.length !== events.length) throw new Error(`event count changed: ${result.events.length} !== ${events.length}`)
    validatedCount = result.events.length
  } finally {
    await handle?.close().catch(() => {})
    await ctx.stop?.()
  }
} catch (error) {
  console.error(`Official backend validation failed: ${error?.stack ?? error}`)
  process.exitCode = 1
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}

if (process.exitCode === 1) process.exit(process.exitCode)
const summary = {
  file: source,
  sessionId: header.id,
  eventCount: events.length,
  validatedEventCount: validatedCount,
  mode: apply ? 'applied' : 'dry-run',
  replacements: plan.replacements,
  findings: plan.findings,
}
if (!apply) {
  console.log(JSON.stringify(summary, null, 2))
  console.error('Dry-run only. Re-run with --apply to back up and replace the file.')
  process.exit(0)
}

if (createHash('sha256').update(readFileSync(source)).digest('hex') !== originalHash) {
  console.error('The source changed while preparing the repair; aborting without writing. Stop DSH/sync writes and retry.')
  process.exit(1)
}
const stateRoot = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'workspace-sync', 'repairs')
mkdirSync(stateRoot, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backup = join(stateRoot, `${header.id}.${stamp}.jsonl.zstd.bak`)
copyFileSync(source, backup)
const backupHash = createHash('sha256').update(readFileSync(backup)).digest('hex')
if (backupHash !== originalHash) {
  console.error('Backup verification failed; source was not changed.')
  process.exit(1)
}
const temporary = join(dirname(source), `session.v4.jsonl.zstd.repair-${process.pid}.tmp`)
try {
  const fd = openSync(temporary, 'w')
  try {
    writeSync(fd, repairedBytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  if (createHash('sha256').update(readFileSync(source)).digest('hex') !== originalHash) {
    throw new Error('source changed during backup; refusing to replace')
  }
  renameSync(temporary, source)
} catch (error) {
  try { rmSync(temporary, { force: true }) } catch {}
  console.error(`Could not replace the session file: ${error.message}`)
  process.exit(1)
}
summary.backup = backup
summary.backupSha256 = backupHash
summary.repairedSha256 = createHash('sha256').update(readFileSync(source)).digest('hex')
console.log(JSON.stringify(summary, null, 2))
