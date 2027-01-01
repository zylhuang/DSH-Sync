/** Pure planning helpers for moving central sessions into workspace storage. */

const SHA256_HEX = /^[0-9a-f]{64}$/

/**
 * Find attachment ids in already-decompressed session-log text. The pattern is
 * deliberately strict: only an `attachmentId` field with a sha256 value counts.
 * Callers use it on chunks with a small carry-over; matches are stored in `into`.
 */
export function findAttachmentHashes(text, into = new Set()) {
  if (typeof text !== 'string') throw new TypeError('text must be a string')
  const pattern = /"attachmentId"\s*:\s*"sha256:([0-9a-f]{64})"/g
  let match
  while ((match = pattern.exec(text)) !== null) into.add(match[1])
  return into
}

/**
 * Select requested session ids and every stored descendant whose parent chain
 * leads to one of them. Headers are objects with `id` and optional `parentSession`.
 */
export function collectSessionTree(headers, rootIds) {
  const byId = new Map()
  for (const header of headers) {
    const id = String(header?.id ?? '')
    if (id === '') throw new Error('cannot select a session tree: header without an id')
    byId.set(id, header)
  }
  const roots = rootIds.map(String)
  for (const root of roots) {
    if (!byId.has(root)) throw new Error(`session not found in the central store: ${root}`)
  }
  const selected = new Set(roots)
  let added = true
  while (added) {
    added = false
    for (const [id, header] of byId) {
      if (selected.has(id)) continue
      const parent = header.parentSession
      if (parent !== undefined && selected.has(String(parent))) {
        selected.add(id)
        added = true
      }
    }
  }
  return selected
}

/**
 * Identify the attachment hash represented by a path relative to the official
 * attachments/v1 root:
 *   objects/<prefix>/<hash>
 *   file-objects/<prefix>/<hash>
 *   files/<prefix>/<hash>/<name>
 * Returns undefined for other store paths (including tmp and malformed ones).
 */
export function attachmentStoreHashFromRelativePath(relativePath) {
  if (typeof relativePath !== 'string') return undefined
  const parts = relativePath.split(/[\\/]+/u).filter(Boolean)
  if (parts.length === 3 && (parts[0] === 'objects' || parts[0] === 'file-objects')) {
    const [, prefix, hash] = parts
    if (SHA256_HEX.test(hash) && hash.startsWith(prefix)) return hash
    return undefined
  }
  if (parts.length === 4 && parts[0] === 'files') {
    const [, prefix, hash] = parts
    if (SHA256_HEX.test(hash) && hash.startsWith(prefix)) return hash
  }
  return undefined
}

/** Split target attachment hashes into shared (referenced elsewhere) and exclusive. */
export function partitionAttachmentHashes(targetHashes, referencedByOther) {
  const shared = []
  const exclusive = []
  for (const hash of targetHashes) {
    if (referencedByOther.has(hash)) shared.push(hash)
    else exclusive.push(hash)
  }
  shared.sort()
  exclusive.sort()
  return { shared, exclusive }
}
