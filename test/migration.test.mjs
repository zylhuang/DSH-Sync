import test from 'node:test'
import assert from 'node:assert/strict'
import {
  attachmentStoreHashFromRelativePath,
  collectSessionTree,
  findAttachmentHashes,
  partitionAttachmentHashes,
} from '../lib/migration.js'
import { parseArgs } from '../tools/migrate-session.mjs'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)

test('selects requested sessions and all descendants, ignoring unrelated and cyclic ids', () => {
  const headers = [
    { id: 'session-root-a' },
    { id: 'session-root-b', parentSession: 'session-other' },
    { id: 'session-child-a', parentSession: 'session-root-a', origin: 'subagent' },
    { id: 'session-grandchild-a', parentSession: 'session-child-a', origin: 'subagent' },
    { id: 'session-other', parentSession: 'session-other' },
    { id: 'session-cycle-one', parentSession: 'session-cycle-two' },
    { id: 'session-cycle-two', parentSession: 'session-cycle-one' },
  ]
  const selected = collectSessionTree(headers, ['session-root-a', 'session-root-b'])
  assert.deepEqual([...selected].sort(), [
    'session-child-a',
    'session-grandchild-a',
    'session-root-a',
    'session-root-b',
  ])
  assert.throws(() => collectSessionTree(headers, ['session-missing']), /session not found/)
})

test('recognizes official attachment store paths and rejects unsafe or unrelated layouts', () => {
  assert.equal(attachmentStoreHashFromRelativePath(`objects/${HASH_A.slice(0, 2)}/${HASH_A}`), HASH_A)
  assert.equal(attachmentStoreHashFromRelativePath(`file-objects\\${HASH_B.slice(0, 2)}\\${HASH_B}`), HASH_B)
  assert.equal(attachmentStoreHashFromRelativePath(`files/${HASH_C.slice(0, 2)}/${HASH_C}/report.pdf`), HASH_C)
  assert.equal(attachmentStoreHashFromRelativePath(`files/${HASH_C.slice(0, 2)}/${HASH_C}/../evil.pdf`), undefined)
  assert.equal(attachmentStoreHashFromRelativePath(`tmp/${HASH_A.slice(0, 2)}/${HASH_A}`), undefined)
  assert.equal(attachmentStoreHashFromRelativePath(`objects/ff/${HASH_A}`), undefined)
  assert.equal(attachmentStoreHashFromRelativePath(`objects/${HASH_A.slice(0, 2)}/${HASH_A}/extra`), undefined)
})

test('finds only attachmentId sha256 values in decompressed text', () => {
  const found = findAttachmentHashes(JSON.stringify({
    data: { image: { attachmentId: `sha256:${HASH_A}`, mediaType: 'image/png' } },
    text: `sha256:${HASH_B} not prefixed as an attachmentId`,
    other: { attachmentId: `sha256:${HASH_C}` },
  }))
  assert.deepEqual([...found].sort(), [HASH_A, HASH_C].sort())
})

test('partitions target attachments into shared and exclusive hashes', () => {
  const result = partitionAttachmentHashes(
    [HASH_A, HASH_B, HASH_C],
    new Set([HASH_B]),
  )
  assert.deepEqual(result, { shared: [HASH_B], exclusive: [HASH_A, HASH_C] })
})

test('parses the migration CLI with dry-run as the default and deduplicates session ids', () => {
  const parsed = parseArgs([
    '--workspace', process.cwd(),
    '--session', 'session-a',
    '--session', 'session-a',
    '--session', 'session-b',
    '--offline',
    '--keep-central-attachments',
  ])
  assert.equal(parsed.apply, false)
  assert.equal(parsed.offline, true)
  assert.equal(parsed.keepCentralAttachments, true)
  assert.equal(parsed.workspace, process.cwd())
  assert.deepEqual(parsed.sessionIds, ['session-a', 'session-b'])
  assert.equal(parseArgs([
    '--workspace', process.cwd(), '--session', 'session-a', '--apply',
  ]).apply, true)
  assert.throws(() => parseArgs(['--session', 'session-a']), /--workspace is required/)
  assert.throws(() => parseArgs(['--workspace', process.cwd()]), /at least one --session is required/)
  assert.throws(() => parseArgs(['--workspace', 'relative', '--session', 'session-a']), /absolute path/)
})
