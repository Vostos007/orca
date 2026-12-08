import { expect, it } from 'vitest'
import { DaemonPtyAdapter } from './daemon-pty-adapter'
import { DaemonConnectionLostError } from '../../protocol/daemon-errors'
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
  // The fence rides the write request itself; the daemon refuses a replaced session server-side.
  expect(requests).toEqual([
    {
      type: 'write',
      payload: { sessionId: 's1', data: 'protected text', expectedIncarnationId: 'inc-1' }
    }
  ])

  // A fence-less write stays backwards compatible: no expectedIncarnationId is sent.
  await adapter.writeAcknowledged('s1', 'x')
  expect(requests[1]).toEqual({ type: 'write', payload: { sessionId: 's1', data: 'x' } })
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
