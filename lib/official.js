import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Build Node resolution anchors for official DSH modules. Desktop launches set
 * DSH_INSTALL_DIR, but an npm-installed CLI usually does not; its argv[1] is
 * the launcher path, often a symlink such as /usr/local/bin/dsh. Resolving the
 * realpath reaches the DSH package's nested @deepseek-ai dependencies.
 */
export function officialModuleAnchors(options = {}) {
  const {
    installDir = process.env.DSH_INSTALL_DIR,
    argv = process.argv,
    realpath = realpathSync.native,
  } = options
  const anchors = []
  const add = (value) => {
    if (typeof value === 'string' && value !== '' && !anchors.includes(value)) anchors.push(value)
  }
  if (typeof installDir === 'string' && installDir !== '') add(join(installDir, 'package.json'))
  for (const value of [argv[1], argv[0]]) {
    if (typeof value !== 'string' || value === '') continue
    add(value)
    try {
      add(realpath(value))
    } catch {}
  }
  return anchors
}

/** Resolve an official package from the running DSH installation to a file URL. */
export function officialModuleUrl(specifier, options = {}) {
  for (const anchor of officialModuleAnchors(options)) {
    try {
      const require = createRequire(anchor)
      return pathToFileURL(require.resolve(specifier)).href
    } catch {}
  }
  throw new Error(`workspace-sync: cannot resolve ${specifier} from the running DSH installation`)
}
