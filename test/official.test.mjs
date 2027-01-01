import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { officialModuleAnchors, officialModuleUrl } from '../lib/official.js'

test('builds official-module anchors from the install dir and launcher realpaths', () => {
  const root = join(tmpdir(), 'dsh-official-anchor-test')
  const installDir = join(root, 'install')
  const node = join(root, 'bin', 'node')
  const launcher = join(root, 'bin', 'dsh')
  const realLauncher = join(root, 'real', 'lib', 'bin.js')
  const anchors = officialModuleAnchors({
    installDir,
    argv: [node, launcher],
    realpath: value => value === launcher ? realLauncher : value,
  })
  assert.deepEqual(anchors, [
    join(installDir, 'package.json'),
    launcher,
    realLauncher,
    node,
  ])
})

test('resolves an official module through a symlinked CLI launcher realpath', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-official-resolution-'))
  try {
    const install = join(root, 'install')
    const launcher = join(root, 'bin', 'dsh')
    const realLauncher = join(install, 'lib', 'bin.js')
    const moduleRoot = join(install, 'node_modules', 'fake-official-package')
    mkdirSync(join(install, 'lib'), { recursive: true })
    mkdirSync(moduleRoot, { recursive: true })
    writeFileSync(join(install, 'package.json'), '{"name":"@deepseek-ai/dsh"}\n')
    writeFileSync(realLauncher, '')
    writeFileSync(join(moduleRoot, 'package.json'), '{"name":"fake-official-package","main":"index.js"}\n')
    writeFileSync(join(moduleRoot, 'index.js'), 'export {}\n')
    const url = officialModuleUrl('fake-official-package', {
      installDir: '',
      argv: [join(root, 'bin', 'node'), launcher],
      realpath: value => value === launcher ? realLauncher : value,
    })
    assert.equal(url, pathToFileURL(join(moduleRoot, 'index.js')).href)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
