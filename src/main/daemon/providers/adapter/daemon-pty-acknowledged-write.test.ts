import { expect, it } from 'vitest'
import { DaemonPtyAdapter } from './daemon-pty-adapter'
import {
  DaemonConnectionLostError,
  DaemonProtocolError,
  SessionNotFoundError
} from '../../protocol/daemon-errors'
import { WRITE_ACCEPTED } from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'

type WriteRequestPayload = { sessionId: string; data: string; expectedIncarnationId?: string }

function acknowledgedAdapter(refuseWith: Error | null) {
  const requests: { type: string; payload: WriteRequestPayload }[] = []
  const adapter = new DaemonPtyAdapter({ socketPath: '/nonexistent', tokenPath: '/nonexistent' })
  Object.assign(adapter, {
    // The acknowledged path reuses the write-availability checks; nothing is recovering here.
    prepareWrite: () => false,
    inputClosedIncarnations: { isClosed: () => false },
    client: {
      request: async (type: string, payload: WriteRequestPayload) => {
        requests.push({ type, payload })
        if (refuseWith) {
          throw refuseWith
        }
        return {}
      }
    }
  })
  return { adapter, requests }
}

it('asks the daemon to acknowledge an incarnation-fenced write before it counts as delivered', async () => {
  const { adapter, requests } = acknowledgedAdapter(null)
  const settlement = await adapter.writeAcknowledged('s1', 'protected text', {
    expectedIncarnationId: 'inc-1'
  })
  expect(settlement).toBe(WRITE_ACCEPTED)
  // The fence rides a dedicated method the daemon refuses to serve unfenced; a replaced session
  // is rejected server-side before any byte lands.
  expect(requests).toEqual([
    {
      type: 'write_fenced',
      payload: { sessionId: 's1', data: 'protected text', expectedIncarnationId: 'inc-1' }
    }
  ])

  // A fence-less write stays backwards compatible: no expectedIncarnationId is sent.
  await adapter.writeAcknowledged('s1', 'x')
  expect(requests[1]).toEqual({ type: 'write', payload: { sessionId: 's1', data: 'x' } })
})

it('an older daemon rejecting write_fenced reads as a proven refusal with zero bytes written', async () => {
  // A surviving older v73 daemon knows no write_fenced; it rejects the unknown method instead of
  // silently ignoring an unknown payload field on plain write.
  const requests: { type: string; payload: WriteRequestPayload }[] = []
  const adapter = new DaemonPtyAdapter({ socketPath: '/nonexistent', tokenPath: '/nonexistent' })
  Object.assign(adapter, {
    prepareWrite: () => false,
    inputClosedIncarnations: { isClosed: () => false },
    client: {
      request: async (type: string, payload: WriteRequestPayload) => {
        requests.push({ type, payload })
        // The daemon answers the unknown method with an error reply, exactly as its router does.
        throw new DaemonProtocolError('Unknown request type: write_fenced')
      }
    }
  })
  const settlement = await adapter.writeAcknowledged('s1', 'protected text', {
    expectedIncarnationId: 'inc-1'
  })
  expect(settlement).toEqual({ outcome: 'refused', reason: 'provider_refused_write' })
  // No fallback to the fence-less write happened: zero bytes reached the PTY.
  expect(requests).toEqual([
    {
      type: 'write_fenced',
      payload: { sessionId: 's1', data: 'protected text', expectedIncarnationId: 'inc-1' }
    }
  ])
})

it('reports a daemon refusal as a proven refused settlement, and a lost transport as unverifiable', async () => {
  const refused = acknowledgedAdapter(new Error('terminal_handle_stale'))
  expect(
    await refused.adapter.writeAcknowledged('s1', 'x', { expectedIncarnationId: 'inc-1' })
  ).toEqual({ outcome: 'refused', reason: 'provider_refused_write' })

  const lost = acknowledgedAdapter(new DaemonConnectionLostError('Not connected'))
  const settlement = await lost.adapter.writeAcknowledged('s1', 'x')
  expect(settlement.outcome).toBe('unverifiable')
})

it('a daemon error that may follow a partial write stays unverifiable, never a refusal', async () => {
  // session-input-path can throw AFTER session.write() lands bytes (input closed mid-write, a
  // native EIO failure), so its reply error cannot prove zero bytes. A refusal here would clear
  // ambiguous_at and let replay double-paste; the unverifiable settlement preserves it.
  const inputClosedAfterWrite = acknowledgedAdapter(new Error('Session input closed: s1'))
  expect(await inputClosedAfterWrite.adapter.writeAcknowledged('s1', 'protected text')).toEqual({
    outcome: 'unverifiable',
    reason: 'endpoint_write_threw',
    bytesHandedToTransport: true
  })

  const partialWriteIoFailure = acknowledgedAdapter(new DaemonProtocolError('write failed: EIO'))
  expect(await partialWriteIoFailure.adapter.writeAcknowledged('s1', 'x')).toEqual({
    outcome: 'unverifiable',
    reason: 'endpoint_write_threw',
    bytesHandedToTransport: true
  })

  // The pre-write refusals stay proven: a vanished session wrote no byte.
  const sessionGone = acknowledgedAdapter(new SessionNotFoundError('s1'))
  expect(await sessionGone.adapter.writeAcknowledged('s1', 'x')).toEqual({
    outcome: 'refused',
    reason: 'provider_refused_write'
  })
})
