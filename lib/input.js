import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function stateDirectory(dshHome) {
  return join(dshHome, 'workspace-sync')
}

export function createLog(ctx, dshHome) {
  const directory = stateDirectory(dshHome)
  const file = join(directory, 'plugin.log')
  let logger
  try {
    logger = typeof ctx.logger === 'function' ? ctx.logger('workspace-sync') : undefined
  } catch {
    logger = undefined
  }
  const write = (level, message) => {
    const line = `[${new Date().toISOString()}] [${level}] ${message}`
    try {
      mkdirSync(directory, { recursive: true })
      if (existsSync(file) && statSync(file).size > 2 * 1024 * 1024) {
        renameSync(file, `${file}.1`)
      }
      appendFileSync(file, `${line}\n`, 'utf8')
    } catch {}
    try {
      if (logger?.[level] !== undefined) {
        logger[level](message)
        return
      }
    } catch {}
    const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
    sink(`[workspace-sync] ${message}`)
  }
  return {
    info: message => write('info', String(message)),
    warn: message => write('warn', String(message)),
    error: message => write('error', String(message)),
    file,
    directory,
  }
}

export function writeStatus(dshHome, status) {
  try {
    const directory = stateDirectory(dshHome)
    mkdirSync(directory, { recursive: true })
    const file = join(directory, 'status.json')
    const temporary = `${file}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(status, null, 2)}\n`, 'utf8')
    renameSync(temporary, file)
  } catch {}
}
