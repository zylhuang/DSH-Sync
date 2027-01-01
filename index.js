import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AttachmentSync } from './lib/attachments.js'
import { createLog, writeStatus } from './lib/input.js'
import { OfficeOutputsSync } from './lib/office.js'
import { installCwdRemap } from './lib/remap.js'
import { SyncRouter } from './lib/router.js'
import { RuntimeFilesSync } from './lib/runtime.js'

export const name = 'workspace-sync'
export const inject = ['sessionPersistence', 'workspaceRegistry', 'workingDirectory', 'attachments']

const JSONL_PACKAGE = '@deepseek-ai/dsh-session-persistence-jsonl'
const SEAM_PACKAGE = '@deepseek-ai/dsh-session-persistence'
const ATTACHMENTS_PACKAGE = '@deepseek-ai/dsh-attachment-local'
const SPILL_PACKAGE = '@deepseek-ai/dsh-spill-local'

function packageUrl(specifier) {
  const anchors = []
  if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR !== '') {
    anchors.push(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  }
  if (typeof process.argv[1] === 'string') anchors.push(process.argv[1])
  if (typeof process.argv[0] === 'string') anchors.push(process.argv[0])
  for (const anchor of anchors) {
    try {
      const require = createRequire(anchor)
      return pathToFileURL(require.resolve(specifier)).href
    } catch {}
  }
  throw new Error(`workspace-sync: cannot resolve ${specifier} from the running DSH installation`)
}

function providerBaseClass(service) {
  try {
    return Object.getPrototypeOf(Object.getPrototypeOf(service)).constructor
  } catch {
    return undefined
  }
}

export async function apply(ctx, rawConfig = {}) {
  const config = {
    scanIntervalMs: 5000,
    fallbackToCentral: true,
    routeAttachments: true,
    routeRuntimeFiles: true,
    remapWorkingDirectory: true,
    ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}),
  }
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const log = createLog(ctx, dshHome)
  let seam
  let jsonl
  let attachmentsLocal
  let spillLocal
  try {
    seam = await import(packageUrl(SEAM_PACKAGE))
    jsonl = await import(packageUrl(JSONL_PACKAGE))
    attachmentsLocal = await import(packageUrl(ATTACHMENTS_PACKAGE))
  } catch (error) {
    log.error(`cannot load the official JSONL backend modules: ${error?.stack ?? error}`)
    return
  }
  try {
    spillLocal = await import(packageUrl(SPILL_PACKAGE))
  } catch (error) {
    log.warn(`cannot load the official spill backend module; tool spill files keep their default location: ${error?.message ?? error}`)
  }
  const service = ctx.sessionPersistence
  const baseClass = providerBaseClass(service)
  if (!(service instanceof seam.SessionPersistence) || baseClass !== seam.SessionPersistence) {
    log.error('the active sessionPersistence provider is not the official JSONL backend; leaving storage untouched')
    return
  }

  const router = new SyncRouter(ctx, { jsonl, seam, service, config, log })
  const attachments = new AttachmentSync(ctx, { router, attachmentsLocal, log, config })
  const runtimeFiles = new RuntimeFilesSync(ctx, { router, spillLocal, log, config })
  const officeOutputs = new OfficeOutputsSync(ctx, { router, log, config })
  let disposers = []
  let statusTimer
  let status = () => ({
    generatedAt: new Date().toISOString(),
    plugin: 'dsh-workspace-sync',
    version: '0.2.0',
    dsh: '0.4.0-rc.2',
    router: router.status(),
    attachments: attachments.status(),
    runtime: runtimeFiles.status(),
    officeOutputs: officeOutputs.status(),
  })
  ctx.effect(() => () => {
    if (statusTimer !== undefined) clearInterval(statusTimer)
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {}
    }
    attachments.restore()
    officeOutputs.restore()
    runtimeFiles.restore()
    router.restore()
    writeStatus(dshHome, { ...status(), generatedAt: new Date().toISOString(), stopped: true })
    log.info('plugin unloaded; session persistence routing restored')
  })
  try {
    await router.install()
    if (config.routeAttachments !== false) {
      attachments.install()
    }
    if (config.routeRuntimeFiles !== false) {
      runtimeFiles.install()
      officeOutputs.install()
    }
    if (config.remapWorkingDirectory !== false) {
      disposers.push(installCwdRemap(ctx, { router, log }))
    }
    writeStatus(dshHome, status())
    statusTimer = setInterval(() => writeStatus(dshHome, status()), 5000)
    statusTimer.unref?.()
    log.info(`installed: ${router.workspaces.length} workspaces, ${router.stores.size} workspace session stores mounted`)
  } catch (error) {
    router.restore()
    attachments.restore()
    officeOutputs.restore()
    runtimeFiles.restore()
    log.error(`installation failed: ${error?.stack ?? error}`)
    throw error
  }
}
