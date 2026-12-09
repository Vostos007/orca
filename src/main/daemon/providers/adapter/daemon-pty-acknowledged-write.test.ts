import { expect, it } from 'vitest'
import { DaemonPtyAdapter } from './daemon-pty-adapter'
import {
  DaemonConnectionLostError,
  DaemonProtocolError,
  SessionNotFoundError
} from '../../protocol/daemon-errors'
import { FENCED_WRITE_PROTOCOL_VERSION } from '../../protocol/daemon-protocol-version'
import { WRITE_ACCEPTED } from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'

type WriteRequestPayload = { sessionId: string; data: string; expectedIncarnationId?: string }

function acknowledgedAdapter(
  refuseWith: Error | null,
  hooks?: { recoverable?: boolean; onArmWriteRecovery?: () => void }
) {
  const requests: { type: string; payload: WriteRequestPayload }[] = []
  const adapter = new DaemonPtyAdapter({ socketPath: '/nonexistent', tokenPath: '/nonexistent' })
  Object.assign(adapter, {
    // The acknowledged path reuses the write-availability checks; nothing is recovering here.
    prepareWrite: () => hooks?.recoverable === true,
    armWriteRecovery: () => hooks?.onArmWriteRecovery?.(),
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

it('an older daemon rejecting write_fenced without a structured code fails closed as unverifiable', async () => {
  // A surviving older v73 daemon knows no write_fenced; it rejects the unknown method without an
  // errorCode, and message text alone proves nothing: the send fails closed as unverifiable so a
  // replay can never double-paste behind a cleared ambiguous_at.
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
  expect(settlement).toEqual({
    outcome: 'unverifiable',
    reason: 'endpoint_write_threw',
    bytesHandedToTransport: true
  })
  // No fallback to the fence-less write happened: zero bytes reached the PTY.
  expect(requests).toEqual([
    {
      type: 'write_fenced',
      payload: { sessionId: 's1', data: 'protected text', expectedIncarnationId: 'inc-1' }
    }
  ])
})

it('reports a structured refusal code as a proven refusal; message-only text and lost transports stay unverifiable', async () => {
  // (a) The structured Error.code the RPC client attaches from the response's errorCode is the
  // only refusal proof: it alone may clear a durable mailbox fence.
  const refused = acknowledgedAdapter(
    Object.assign(new Error('terminal_handle_stale'), { code: 'terminal_handle_stale' })
  )
  expect(
    await refused.adapter.writeAcknowledged('s1', 'x', { expectedIncarnationId: 'inc-1' })
  ).toEqual({ outcome: 'refused', reason: 'provider_refused_write' })

  // (b) The same message without a structured code proves nothing: an older daemon or any
  // post-write failure must fail closed as unverifiable, never a refusal.
  const messageOnly = acknowledgedAdapter(new Error('terminal_handle_stale'))
  expect(await messageOnly.adapter.writeAcknowledged('s1', 'x')).toEqual({
    outcome: 'unverifiable',
    reason: 'endpoint_write_threw',
    bytesHandedToTransport: true
  })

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

  // The pre-write refusals stay proven: a vanished session wrote no byte, and the daemon now
  // proves it through the structured session_not_found code instead of the message text.
  const sessionGone = acknowledgedAdapter(
    Object.assign(new SessionNotFoundError('s1'), { code: 'session_not_found' })
  )
  expect(await sessionGone.adapter.writeAcknowledged('s1', 'x')).toEqual({
    outcome: 'refused',
    reason: 'provider_refused_write'
  })
})

it('a post-write error whose sessionId contains a refusal token stays unverifiable and arms no recovery', async () => {
  // session-input-path throws input-closed AFTER session.write() lands bytes; its message echoes
  // the sessionId, so an includes() token match would forge a proven refusal and clear ambiguous_at.
  let recoveriesArmed = 0
  const inputClosedAfterWrite = acknowledgedAdapter(
    new Error('Session input closed: pty-invalid_params-7'),
    {
      recoverable: true,
      onArmWriteRecovery: () => {
        recoveriesArmed += 1
      }
    }
  )
  expect(
    await inputClosedAfterWrite.adapter.writeAcknowledged('pty-invalid_params-7', 'protected text')
  ).toEqual({
    outcome: 'unverifiable',
    reason: 'endpoint_write_threw',
    bytesHandedToTransport: true
  })
  // A live daemon answered a per-session error over an intact connection: no reconnect recovery.
  expect(recoveriesArmed).toBe(0)

  const staleTokenInSessionId = acknowledgedAdapter(
    new Error('Session input closed: pty-terminal_handle_stale')
  )
  expect(
    await staleTokenInSessionId.adapter.writeAcknowledged('pty-terminal_handle_stale', 'x')
  ).toEqual({
    outcome: 'unverifiable',
    reason: 'endpoint_write_threw',
    bytesHandedToTransport: true
  })
})

it('a structured refusal code proves a zero-byte refusal; a non-refusal code never does', async () => {
  const structuredStale = acknowledgedAdapter(
    Object.assign(new Error('write refused before dispatch'), { code: 'terminal_handle_stale' })
  )
  expect(
    await structuredStale.adapter.writeAcknowledged('s1', 'x', { expectedIncarnationId: 'inc-1' })
  ).toEqual({ outcome: 'refused', reason: 'provider_refused_write' })

  const unknownMethod = acknowledgedAdapter(
    Object.assign(new Error('the daemon knows no such method'), { code: 'unknown_method' })
  )
  expect(await unknownMethod.adapter.writeAcknowledged('s1', 'x')).toEqual({
    outcome: 'refused',
    reason: 'provider_refused_write'
  })

  // A structured code that is not a proven pre-write refusal cannot clear the fence.
  const postWriteCode = acknowledgedAdapter(
    Object.assign(new Error('session input closed after write'), { code: 'session_input_closed' })
  )
  expect(await postWriteCode.adapter.writeAcknowledged('s1', 'x')).toEqual({
    outcome: 'unverifiable',
    reason: 'endpoint_write_threw',
    bytesHandedToTransport: true
  })
})

it('refuses fenced writes before dispatch when connected to a surviving v73 daemon', async () => {
  const { adapter, requests } = acknowledgedAdapter(null)
  Object.assign(adapter, { protocolVersion: FENCED_WRITE_PROTOCOL_VERSION - 1 })
  expect(
    await adapter.writeAcknowledged('s1', 'protected text', { expectedIncarnationId: 'inc-1' })
  ).toEqual({ outcome: 'refused', reason: 'provider_refused_write' })
  // Zero RPCs leave the client, so the mailbox fence clears cleanly and can retry after upgrade.
  expect(requests).toEqual([])
})
