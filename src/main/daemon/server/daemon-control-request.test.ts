import { describe, expect, it } from 'vitest'
import { answerDaemonControlRequest } from './daemon-control-request'
import {
  DaemonPreWriteRefusalError,
  SessionInputClosedError,
  SessionNotFoundError
} from '../protocol/daemon-errors'
import { NOTIFY_PREFIX, type DaemonRequest } from '../protocol/daemon-rpc-contract'

type ErrorReply = { id: string; ok: false; error: string; errorCode?: string }

/** Routes a request whose handler throws `error` and captures the encoded reply line. */
async function refuseWith(replies: ErrorReply[], id: string, error: unknown): Promise<void> {
  await answerDaemonControlRequest(
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the answerer writes one line per request and reads nothing else.
    { write: (line: string) => void replies.push(JSON.parse(line) as ErrorReply) } as never,
    request(id),
    () => Promise.reject(error),
    () => undefined
  )
}

function request(id: string): DaemonRequest {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the answerer reads only the request id and notify prefix.
  return { id, type: 'ping', payload: undefined } as unknown as DaemonRequest
}

describe('structured refusal codes on daemon error responses', () => {
  it('carries the errorCode only for refusals proven before any byte is dispatched', async () => {
    const replies: ErrorReply[] = []

    await refuseWith(
      replies,
      'r1',
      new DaemonPreWriteRefusalError('terminal_handle_stale', 'terminal_handle_stale')
    )
    await refuseWith(
      replies,
      'r2',
      new DaemonPreWriteRefusalError(
        'write_fenced requires expectedIncarnationId',
        'invalid_params'
      )
    )
    await refuseWith(
      replies,
      'r3',
      new DaemonPreWriteRefusalError('Unknown request type: write_fenced', 'unknown_method')
    )
    await refuseWith(replies, 'r4', new SessionNotFoundError('s1'))

    // A session the input path lost after session.write, and a native I/O failure, wrote bytes
    // already: they stay codeless so a client fails them closed as unverifiable.
    await refuseWith(replies, 'r5', new SessionInputClosedError('s1'))
    await refuseWith(replies, 'r6', new Error('write failed: EIO'))

    expect(replies).toEqual([
      { id: 'r1', ok: false, error: 'terminal_handle_stale', errorCode: 'terminal_handle_stale' },
      {
        id: 'r2',
        ok: false,
        error: 'write_fenced requires expectedIncarnationId',
        errorCode: 'invalid_params'
      },
      {
        id: 'r3',
        ok: false,
        error: 'Unknown request type: write_fenced',
        errorCode: 'unknown_method'
      },
      { id: 'r4', ok: false, error: 'Session not found: s1', errorCode: 'session_not_found' },
      { id: 'r5', ok: false, error: 'Session input closed: s1' },
      { id: 'r6', ok: false, error: 'write failed: EIO' }
    ])
  })

  it('writes no error response for a notify, with or without a refusal code', async () => {
    const replies: ErrorReply[] = []
    await refuseWith(
      replies,
      `${NOTIFY_PREFIX}r7`,
      new DaemonPreWriteRefusalError('terminal_handle_stale', 'terminal_handle_stale')
    )
    expect(replies).toEqual([])
  })
})
