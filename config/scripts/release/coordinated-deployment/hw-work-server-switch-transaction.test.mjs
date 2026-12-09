import assert from 'node:assert/strict'
import { mkdtemp, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { switchTransaction } from './hw-work-server-switch-transaction.mjs'

async function runInterruptedRollbackCase({ pointerAlreadyRestored }) {
  const root = await mkdtemp(join(tmpdir(), 'orca-switch-rb-'))
  try {
    const oldSlot = join(root, 'slot-old')
    const newSlot = join(root, 'slot-new')
    const pointer = join(root, 'current')
    const journal = join(root, 'journal.json')
    const oldSha = 'a'.repeat(64)
    const newSha = 'b'.repeat(64)
    const leaseId = 'lease-interrupted-rollback'
    const configHash = 'cfg-hash-1'

    await symlink(pointerAlreadyRestored ? oldSlot : newSlot, pointer)
    await writeFile(
      journal,
      JSON.stringify({
        'tx-1': {
          id: 'tx-1',
          configHash,
          leaseId,
          phase: 'rolling-back',
          incumbent: { slot: oldSlot, serverSha256: oldSha, incumbentId: 'pid-old-1' },
          candidate: { slot: newSlot, serverSha256: newSha }
        }
      })
    )

    const calls = []
    let fenceId = leaseId
    let incumbentId = null
    let servingSlot = null
    let servingSha = null

    const authority = async (action, payload) => {
      calls.push(action)
      if (action === 'observe') {
        return {
          quiescent: true,
          fenceId,
          incumbentId,
          slot: servingSlot,
          serverSha256: servingSha,
          rpcReady: incumbentId !== null,
          hwRunReady: incumbentId !== null
        }
      }
      if (action === 'start') {
        assert.equal(payload.target.slot, oldSlot)
        assert.equal(incumbentId, null, 'must never start a second process')
        incumbentId = 'pid-old-2'
        servingSlot = oldSlot
        servingSha = oldSha
        return { ok: true }
      }
      if (action === 'release') {
        assert.equal(payload.leaseId, leaseId)
        fenceId = null
        return { ok: true }
      }
      throw new Error(`unexpected authority action: ${action}`)
    }

    const record = await switchTransaction({
      operation: 'rollback',
      id: 'tx-1',
      configHash,
      journal,
      pointer,
      workloads: [],
      candidate: async () => {
        throw new Error('candidate must not be called during rollback')
      },
      authority
    })

    assert.equal(record.phase, 'complete')
    assert.equal(record.result, 'rolled-back')
    assert.equal(record.verifiedProcess, 'pid-old-2')
    assert.equal(await readlink(pointer), oldSlot)
    assert.equal(fenceId, null)
    assert.equal(calls.includes('stop'), false, 'must not repeat stop')
    assert.equal(
      calls.filter((c) => c === 'start').length,
      1,
      'must start incumbent exactly once'
    )
    assert.equal(
      calls.filter((c) => c === 'release').length,
      1,
      'must release the original fence'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('rollback resumes when interrupted in rolling-back before pointer restoration', async () => {
  await runInterruptedRollbackCase({ pointerAlreadyRestored: false })
})

test('rollback resumes when interrupted in rolling-back after pointer restoration and before start', async () => {
  await runInterruptedRollbackCase({ pointerAlreadyRestored: true })
})

test('rollback refuses when incumbent is already running in rolling-back and recover completes without starting a second process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orca-switch-rb-running-'))
  try {
    const oldSlot = join(root, 'slot-old')
    const newSlot = join(root, 'slot-new')
    const pointer = join(root, 'current')
    const journal = join(root, 'journal.json')
    const oldSha = 'a'.repeat(64)
    const newSha = 'b'.repeat(64)
    const leaseId = 'lease-running'
    const configHash = 'cfg-hash-2'

    await symlink(oldSlot, pointer)
    await writeFile(
      journal,
      JSON.stringify({
        'tx-2': {
          id: 'tx-2',
          configHash,
          leaseId,
          phase: 'rolling-back',
          incumbent: { slot: oldSlot, serverSha256: oldSha, incumbentId: 'pid-old-1' },
          candidate: { slot: newSlot, serverSha256: newSha }
        }
      })
    )

    const calls = []
    let fenceId = leaseId
    const authority = async (action) => {
      calls.push(action)
      if (action === 'observe') {
        return {
          quiescent: true,
          fenceId,
          incumbentId: 'pid-old-2',
          slot: oldSlot,
          serverSha256: oldSha,
          rpcReady: true,
          hwRunReady: true
        }
      }
      if (action === 'release') {
        fenceId = null
        return { ok: true }
      }
      throw new Error(`unexpected authority action: ${action}`)
    }

    await assert.rejects(
      () =>
        switchTransaction({
          operation: 'rollback',
          id: 'tx-2',
          configHash,
          journal,
          pointer,
          workloads: [],
          candidate: async () => {
            throw new Error('unused')
          },
          authority
        }),
      /Rollback requires a fenced, confirmed stopped service/
    )
    assert.equal(calls.includes('start'), false)

    const record = await switchTransaction({
      operation: 'recover',
      id: 'tx-2',
      configHash,
      journal,
      pointer,
      workloads: [],
      candidate: async () => {
        throw new Error('unused')
      },
      authority
    })
    assert.equal(record.phase, 'complete')
    assert.equal(record.result, 'rolled-back')
    assert.equal(record.verifiedProcess, 'pid-old-2')
    assert.equal(fenceId, null)
    assert.equal(calls.includes('start'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
