import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installCwdRemap } from '../lib/remap.js'

function harness({ current, headerCwd, workspacePath, failSet = false }) {
  let handler
  const calls = []
  const ctx = {
    on(event, listener) {
      assert.equal(event, 'agent/created')
      handler = listener
      return () => {}
    },
    workingDirectory: {
      get(session) {
        assert.equal(session, agent.session)
        return current
      },
      async set(targetAgent, path, signal) {
        assert.equal(targetAgent, agent)
        if (failSet) throw new Error('set refused')
        calls.push({ path, signal })
        return path
      },
    },
  }
  const agent = { id: 'session-test', session: { header: { cwd: headerCwd } } }
  const router = {
    async workspacePathForSession(id) {
      assert.equal(id, agent.id)
      return workspacePath
    },
    recordError() {},
  }
  installCwdRemap(ctx, { router, log: { info() {}, warn() {}, error() {} } })
  return { handler, agent, calls }
}

test('agent/created remaps a missing foreign cwd to the local workspace', async () => {
  const local = await mkdtemp(join(tmpdir(), 'dsh-sync-remap-'))
  try {
    const { handler, agent, calls } = harness({
      current: 'C:\\Users\\Alice\\Project',
      headerCwd: 'C:\\Users\\Alice\\Project',
      workspacePath: local,
    })
    const signal = new AbortController().signal
    await handler({ agent, signal })
    assert.deepEqual(calls, [{ path: local, signal }])
  } finally {
    await rm(local, { recursive: true, force: true })
  }
})

test('remap preserves a corresponding existing subdirectory', async () => {
  const local = await mkdtemp(join(tmpdir(), 'dsh-sync-remap-'))
  try {
    const sub = join(local, 'sub')
    await mkdir(sub)
    const { handler, agent, calls } = harness({
      current: 'C:\\Users\\Alice\\Project\\sub',
      headerCwd: 'C:\\Users\\Alice\\Project',
      workspacePath: local,
    })
    await handler({ agent })
    assert.equal(calls[0].path, sub)
  } finally {
    await rm(local, { recursive: true, force: true })
  }
})

test('existing local directories are left alone', async () => {
  const local = await mkdtemp(join(tmpdir(), 'dsh-sync-remap-'))
  try {
    let h = harness({ current: local, headerCwd: 'C:\\Users\\Alice\\Missing', workspacePath: local })
    await h.handler({ agent: h.agent })
    assert.equal(h.calls.length, 0)
    h = harness({ current: 'C:\\Users\\Bob\\Missing', headerCwd: local, workspacePath: local })
    await h.handler({ agent: h.agent })
    assert.equal(h.calls.length, 0)
    h = harness({ current: 'C:\\Users\\Bob\\Missing', headerCwd: 'C:\\Users\\Alice\\Missing', workspacePath: undefined })
    await h.handler({ agent: h.agent })
    assert.equal(h.calls.length, 0)
  } finally {
    await rm(local, { recursive: true, force: true })
  }
})

test('a remap failure rejects agent creation with a clear context', async () => {
  const local = await mkdtemp(join(tmpdir(), 'dsh-sync-remap-'))
  try {
    const { handler, agent } = harness({
      current: 'C:\\Users\\Alice\\Missing',
      headerCwd: 'C:\\Users\\Alice\\Missing',
      workspacePath: local,
      failSet: true,
    })
    await assert.rejects(handler({ agent }), /workspace-sync:.*could not be selected/)
  } finally {
    await rm(local, { recursive: true, force: true })
  }
})
