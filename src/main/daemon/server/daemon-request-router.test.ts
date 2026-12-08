import { describe, expect, it } from 'vitest'
import { DaemonRequestRouter } from './daemon-request-router'
import { SessionNotFoundError } from '../protocol/daemon-errors'
import {
  describeTerminalExitCause,
  resolveUnreportedExitCause,
  type TerminalExitCause
} from '../../../shared/terminal/pty/lifecycle/terminal-exit-cause'

type ExitEvent = { payload: { code: number; cause?: TerminalExitCause } }

describe('exit causes the daemon reports', () => {
  it('a write to a session the host lost reads as host loss, not an unconfirmed stop', async () => {
    const events: ExitEvent[] = []
    const options = {
      host: {
        write: (sessionId: string) => {
          throw new SessionNotFoundError(sessionId)
        }
      },
      attachments: { recordInput: () => {}, clearInput: () => {} },
      connections: { get: () => ({ clientId: 'client', streamSocket: {} }) },
      streamDataBatcher: {
        enqueueControlEvent: (_client: string, _session: string, event: ExitEvent) =>
          events.push(event),
        flush: () => {}
      }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a write reads only these collaborators.
    const router = new DaemonRequestRouter(options as never)
    await expect(
      router.route('client', { id: 'r1', type: 'write', payload: { sessionId: 's1', data: 'x' } })
    ).rejects.toThrow(SessionNotFoundError)
    const [exit] = events
    // As the runtime reads it: a missing cause falls back to the bare code.
    const recorded = exit.payload.cause ?? resolveUnreportedExitCause(exit.payload.code)
    expect(describeTerminalExitCause(recorded)).toBe(
      'Agent process lost; its terminal host or session is gone'
    )
  })

  it('a bare -1 with no producer cause still reads as an unconfirmed stop', () => {
    expect(resolveUnreportedExitCause(-1)).toEqual({ kind: 'unknown', reason: 'stop_unverified' })
  })

  it('a fenced write whose session was replaced is refused before any byte reaches the new process', async () => {
    const written: string[] = []
    const recordedInput: string[] = []
    const options = {
      host: {
        // The daemon respawned the session under the same id: its incarnation is now inc-2.
        sessionIncarnation: (sessionId: string) => (sessionId === 's1' ? 'inc-2' : undefined),
        write: (_sessionId: string, data: string) => {
          written.push(data)
        }
      },
      attachments: {
        recordInput: (sessionId: string) => recordedInput.push(sessionId),
        clearInput: () => {}
      },
      connections: { get: () => ({ clientId: 'client', streamSocket: {} }) },
      streamDataBatcher: { enqueueControlEvent: () => {}, flush: () => {} }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a write reads only these collaborators.
    const router = new DaemonRequestRouter(options as never)
    const fenced = {
      id: 'r1',
      type: 'write_fenced' as const,
      payload: { sessionId: 's1', data: 'protected text', expectedIncarnationId: 'inc-1' }
    }
    await expect(router.route('client', fenced)).rejects.toThrow('terminal_handle_stale')
    // Zero bytes and zero recorded input reached the replacement session.
    expect(written).toEqual([])
    expect(recordedInput).toEqual([])

    // A matching fence still delivers; a fenced request missing its fence fails closed.
    await router.route('client', {
      id: 'r2',
      type: 'write_fenced' as const,
      payload: { sessionId: 's1', data: 'a', expectedIncarnationId: 'inc-2' }
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a malformed wire request, missing its fence.
    const malformed = {
      id: 'r3',
      type: 'write_fenced' as const,
      payload: { sessionId: 's1', data: 'b' }
    } as Parameters<typeof router.route>[1]
    await expect(router.route('client', malformed)).rejects.toThrow(
      'write_fenced requires expectedIncarnationId'
    )
    // The legacy fence-less write still delivers.
    await router.route('client', {
      id: 'r4',
      type: 'write' as const,
      payload: { sessionId: 's1', data: 'c' }
    })
    expect(written).toEqual(['a', 'c'])
  })
})
