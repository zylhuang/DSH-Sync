import test from 'node:test'
import assert from 'node:assert/strict'
import {
  attachmentsRootForWorkspace,
  attachmentCacheRootForWorkspace,
  attachmentRelativePaths,
  cacheRootForWorkspace,
  classifyAttachmentRef,
  findWorkspaceForCwd,
  isPathInside,
  localDirectoryForMissingProject,
  officeKitOutputRootForWorkspace,
  sessionSpillDirName,
  sessionRootForWorkspace,
  spillRootForWorkspace,
  spillSessionDirForWorkspace,
  workspaceInfoFromRegistry,
} from '../lib/core.js'

const workspaces = [
  { id: 'parent', title: 'parent', mainDir: 'C:\\Users\\Alice\\Desktop', resources: ['C:\\Users\\Alice\\Desktop'] },
  { id: 'child', title: 'child', mainDir: 'C:\\Users\\Alice\\Desktop\\project', resources: ['C:\\Users\\Alice\\Desktop\\project'] },
]

test('workspace paths use the main directory .dsh', () => {
  assert.equal(sessionRootForWorkspace('C:\\Work\\P'), 'C:\\Work\\P\\.dsh\\sessions')
  assert.equal(attachmentsRootForWorkspace('C:\\Work\\P'), 'C:\\Work\\P\\.dsh\\attachments\\v1')
  assert.equal(spillRootForWorkspace('C:\\Work\\P'), 'C:\\Work\\P\\.dsh\\spill')
  assert.equal(cacheRootForWorkspace('C:\\Work\\P'), 'C:\\Work\\P\\.dsh\\cache')
  assert.equal(attachmentCacheRootForWorkspace('C:\\Work\\P'), 'C:\\Work\\P\\.dsh\\cache\\attachments')
  assert.equal(officeKitOutputRootForWorkspace('C:\\Work\\P'), 'C:\\Work\\P\\.dsh\\office-kit\\outputs')
})

test('spill session directories use the official stable hash layout', () => {
  const sessionId = 'session-runtime-files'
  assert.match(sessionSpillDirName(sessionId), /^session-[0-9a-f]{12}$/)
  assert.equal(
    spillSessionDirForWorkspace('C:\\Work\\P', sessionId),
    `C:\\Work\\P\\.dsh\\spill\\${sessionSpillDirName(sessionId)}`,
  )
  assert.notEqual(sessionSpillDirName('session-a'), sessionSpillDirName('session-b'))
})

test('workspace matching chooses the most specific registered directory', () => {
  assert.equal(findWorkspaceForCwd(workspaces, 'C:\\Users\\Alice\\Desktop\\project\\sub'), workspaces[1])
  assert.equal(findWorkspaceForCwd(workspaces, 'C:\\Users\\Alice\\Desktop\\other'), workspaces[0])
  assert.equal(findWorkspaceForCwd(workspaces, 'D:\\Elsewhere'), undefined)
  assert.equal(isPathInside('C:\\Work\\A', 'C:\\Work\\A2\\B'), false)
  assert.equal(isPathInside('C:\\Work\\A', 'C:\\Work\\A\\B'), true)
})

test('missing foreign cwd maps to local workspace and preserves an existing relative suffix', () => {
  assert.deepEqual(
    localDirectoryForMissingProject({
      current: 'C:\\Users\\Alice\\Desktop\\project\\sub',
      headerCwd: 'C:\\Users\\Alice\\Desktop\\project',
      localDir: 'D:\\Sync\\Bob\\project',
    }),
    'D:\\Sync\\Bob\\project\\sub',
  )
  assert.equal(
    localDirectoryForMissingProject({
      current: 'E:\\Somewhere\\Else',
      headerCwd: 'C:\\Users\\Alice\\Desktop\\project',
      localDir: 'D:\\Sync\\Bob\\project',
    }),
    'D:\\Sync\\Bob\\project',
  )
  assert.equal(localDirectoryForMissingProject({ current: undefined, headerCwd: undefined, localDir: 'relative' }), undefined)
})

test('fake registry exposes main and resource directories', () => {
  const env = { resources: [{ kind: 'dir', path: 'C:\\Work\\P' }, { kind: 'dir', path: 'C:\\Work\\Docs' }] }
  const entity = { id: 'w1', title: 'P', defaultEnvironmentId: 'e1' }
  const registry = {
    list: () => [entity],
    environments: {
      get: () => env,
      mainDirectory: () => 'C:\\Work\\P',
    },
  }
  const infos = workspaceInfoFromRegistry(registry)
  assert.equal(infos.length, 1)
  assert.equal(infos[0].root, 'C:\\Work\\P\\.dsh\\sessions')
  assert.equal(infos[0].attachmentsRoot, 'C:\\Work\\P\\.dsh\\attachments\\v1')
  assert.deepEqual(infos[0].resources, ['C:\\Work\\P', 'C:\\Work\\Docs'])
})

function imageRef(id = 'a'.repeat(64)) {
  return { attachmentId: `sha256:${id}`, mediaType: 'image/png', width: 10, height: 20, bytes: 123, name: 'shot.png' }
}

function fileRef(id = 'b'.repeat(64), name = 'report.pdf') {
  return { attachmentId: `sha256:${id}`, name, bytes: 456 }
}

test('attachment references are classified without accepting unsafe names', () => {
  const image = imageRef()
  const file = fileRef()
  assert.equal(classifyAttachmentRef(image).type, 'image')
  assert.equal(classifyAttachmentRef(file).type, 'file')
  assert.equal(classifyAttachmentRef({ ...file, name: '../evil' }), undefined)
})

test('content-addressed paths use official attachment-local layout', () => {
  const image = classifyAttachmentRef(imageRef())
  const file = classifyAttachmentRef(fileRef())
  assert.deepEqual(attachmentRelativePaths(image), { primary: ['objects', 'aa', 'a'.repeat(64)], extra: [] })
  assert.deepEqual(attachmentRelativePaths(file), {
    primary: ['files', 'bb', 'b'.repeat(64), 'report.pdf'],
    extra: [['file-objects', 'bb', 'b'.repeat(64)]],
  })
})
