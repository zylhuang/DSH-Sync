import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, resolve, sep, basename, win32 } from 'node:path'

export const SESSION_DIR = '.dsh/sessions'
export const ATTACHMENTS_DIR = '.dsh/attachments/v1'
export const SPILL_DIR = '.dsh/spill'
export const CACHE_DIR = '.dsh/cache'
export const OFFICE_OUTPUTS_DIR = '.dsh/office-kit/outputs'

export function pathKey(value) {
  const absolute = resolve(value)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

export function normalizeAbsolute(value) {
  if (typeof value !== 'string' || value.trim() === '' || !isAbsolute(value)) return undefined
  return resolve(value)
}

export function isPathInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export function sessionRootForWorkspace(mainDir) {
  return join(mainDir, ...SESSION_DIR.split('/'))
}

export function attachmentsRootForWorkspace(mainDir) {
  return join(mainDir, ...ATTACHMENTS_DIR.split('/'))
}

export function spillRootForWorkspace(mainDir) {
  return join(mainDir, ...SPILL_DIR.split('/'))
}

export function cacheRootForWorkspace(mainDir) {
  return join(mainDir, ...CACHE_DIR.split('/'))
}

export function attachmentCacheRootForWorkspace(mainDir) {
  return join(cacheRootForWorkspace(mainDir), 'attachments')
}

export function officeKitOutputRootForWorkspace(mainDir) {
  return join(mainDir, ...OFFICE_OUTPUTS_DIR.split('/'))
}

/**
 * Directory name used by the official spill backend for one session:
 * `session-` plus the first 12 hex characters of sha256(sessionId).
 */
export function sessionSpillDirName(sessionId) {
  return `session-${createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 12)}`
}

export function spillSessionDirForWorkspace(mainDir, sessionId) {
  return join(spillRootForWorkspace(mainDir), sessionSpillDirName(sessionId))
}

/**
 * Pick the registered workspace with the most specific resource directory
 * containing the session cwd. `resources` may be strings or {path}.
 */
export function findWorkspaceForCwd(workspaces, cwd) {
  const target = normalizeAbsolute(cwd)
  if (target === undefined) return undefined
  let best
  let bestLength = -1
  for (const workspace of workspaces) {
    for (const resource of workspace.resources ?? []) {
      const raw = typeof resource === 'string' ? resource : resource?.path
      const base = normalizeAbsolute(raw)
      if (base === undefined) continue
      const key = process.platform === 'win32' ? base.toLowerCase() : base
      const targetKey = process.platform === 'win32' ? target.toLowerCase() : target
      if (!isPathInside(key, targetKey)) continue
      if (key.length > bestLength) {
        best = workspace
        bestLength = key.length
      }
    }
  }
  return best
}

export function workspaceInfoFromRegistry(registry) {
  if (registry === undefined || registry === null) return []
  const infos = []
  for (const workspace of registry.list()) {
    let environment
    try {
      environment = registry.environments.get(workspace.defaultEnvironmentId)
    } catch {
      environment = undefined
    }
    if (environment === undefined) continue
    let mainDir
    try {
      mainDir = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
    } catch {
      continue
    }
    mainDir = normalizeAbsolute(mainDir)
    if (mainDir === undefined) continue
    infos.push({
      id: String(workspace.id),
      title: workspace.title,
      mainDir,
      root: sessionRootForWorkspace(mainDir),
      attachmentsRoot: attachmentsRootForWorkspace(mainDir),
      resources: environment.resources.map(resource => resource.path).filter(path => typeof path === 'string'),
      entity: workspace,
    })
  }
  return infos
}

/**
 * Map the effective directory of a session whose original absolute paths do
 * not exist on this machine. Returns an absolute candidate; the caller still
 * verifies it exists and falls back to localDir.
 */
export function localDirectoryForMissingProject({ current, headerCwd, localDir }) {
  const local = normalizeAbsolute(localDir)
  if (local === undefined) return undefined
  const original = normalizeAbsolute(headerCwd)
  const effective = normalizeAbsolute(current)
  if (original === undefined || effective === undefined) return local
  const rel = relative(original, effective)
  if (rel === '') return local
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return local
  const candidate = resolve(local, rel)
  return isPathInside(local, candidate) ? candidate : local
}

const SHA_ID = /^sha256:([a-f0-9]{64})$/
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function digestOfAttachment(ref) {
  const match = typeof ref?.attachmentId === 'string' ? SHA_ID.exec(ref.attachmentId) : null
  return match?.[1]
}

export function classifyAttachmentRef(value) {
  if (value === null || typeof value !== 'object') return undefined
  const hex = digestOfAttachment(value)
  if (hex === undefined || !Number.isSafeInteger(value.bytes) || value.bytes < 0) return undefined
  if (IMAGE_TYPES.has(value.mediaType) && Number.isFinite(value.width) && Number.isFinite(value.height)) {
    return {
      type: 'image',
      key: `image:${hex}`,
      hex,
      ref: {
        attachmentId: value.attachmentId,
        mediaType: value.mediaType,
        width: value.width,
        height: value.height,
        bytes: value.bytes,
      },
    }
  }
  if (typeof value.name === 'string' && value.name.length > 0) {
    if (value.name !== basename(value.name) || value.name.includes('/') || value.name.includes('\\')
      || value.name === '.' || value.name === '..' || win32.basename(value.name) !== value.name) return undefined
    return {
      type: 'file',
      key: `file:${hex}:${value.name}`,
      hex,
      ref: { attachmentId: value.attachmentId, name: value.name, bytes: value.bytes },
    }
  }
  return undefined
}

/**
 * Paths relative to an attachments/v1 root. Image refs have one object path;
 * file refs have a canonical object plus the per-display-name hard-link alias.
 */
export function attachmentRelativePaths(candidate) {
  const prefix = candidate.hex.slice(0, 2)
  if (candidate.type === 'image') {
    return { primary: ['objects', prefix, candidate.hex], extra: [] }
  }
  return {
    primary: ['files', prefix, candidate.hex, candidate.ref.name],
    extra: [['file-objects', prefix, candidate.hex]],
  }
}

export function attachmentId(ref) {
  return String(ref?.attachmentId ?? '')
}
