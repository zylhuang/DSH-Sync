import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  attachmentsRootForWorkspace,
  attachmentRelativePaths,
  classifyAttachmentRef,
  collectAttachmentRefs,
  copyFileAtomic,
  findWorkspaceForCwd,
  isPathInside,
  localDirectoryForMissingProject,
  sessionRootForWorkspace,
  workspaceInfoFromRegistry,
} from '../lib/core.js'

const workspaces = [
  { id: 'parent', title: 'parent', mainDir: 'C:\\Users\\Alice\\Desktop', resources: ['C:\\Users\\Alice\\Desktop'] },
  { id: 'child', title: 'child', mainDir: 'C:\\Users\\Alice\\Desktop\\project', resources: ['C:\\Users\\Alice\\Desktop\\project'] },
]

test('workspace paths use the main directory .dsh', () => {
  assert.equal(sessionRootForWorkspace('C:\\Work\\P'), 'C:\\Work\\P\\.dsh\\sessions')
  assert.equal(attachmentsRootForWorkspace('C:\\Work\\P'), 'C:\\Work\\P\\.dsh\\attachments\\v1')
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

test('attachment references are classified and deduplicated from message blocks', () => {
  const image = imageRef()
  const file = fileRef()
  const event = {
    content: [
      { type: 'text', text: 'hello' },
      { type: 'image', attachment: image },
      { type: 'image', attachment: { ...image } },
      { type: 'file', attachment: file },
    ],
  }
  const found = collectAttachmentRefs(event)
  assert.equal(found.length, 2)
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

test('atomic copy preserves destination unless replacement is requested', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sync-core-'))
  try {
    const source = join(dir, 'source.bin')
    const destination = join(dir, 'nested', 'destination.bin')
    await writeFile(source, 'first')
    assert.equal(await copyFileAtomic(source, destination), true)
    assert.equal(await readFile(destination, 'utf8'), 'first')
    await writeFile(source, 'second')
    assert.equal(await copyFileAtomic(source, destination), false)
    assert.equal(await readFile(destination, 'utf8'), 'first')
    assert.equal(await copyFileAtomic(source, destination, { replace: true }), true)
    assert.equal(await readFile(destination, 'utf8'), 'second')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
