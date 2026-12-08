import { readTerminalStartFailure } from '../../../shared/terminal/pty/lifecycle/terminal-start-failure'
import type { Socket } from 'node:net'
import { NOTIFY_PREFIX, type DaemonRequest } from '../protocol/daemon-rpc-contract'
import { encodeNdjson } from '../../../shared/json-stream/main-process-ndjson-framer'
import { DaemonPreWriteRefusalError, SessionNotFoundError } from '../protocol/daemon-errors'

/** The errorCode an error response may carry: only refusals proven before any byte is dispatched
 *  (router param checks, stale handles, unknown methods, missing sessions). A missing session
 *  lookup throws before the write; everything else — input closed after a write, native I/O
 *  failures — stays codeless so the client fails it closed. */
function preWriteRefusalCode(error: unknown): string | undefined {
  if (error instanceof DaemonPreWriteRefusalError) {
    return error.errorCode
  }
  return error instanceof SessionNotFoundError ? 'session_not_found' : undefined
}

export async function answerDaemonControlRequest(
  socket: Socket,
  request: DaemonRequest,
  route: () => Promise<unknown>,
  onReply: () => void
): Promise<void> {
  const isNotify = request.id.startsWith(NOTIFY_PREFIX)
  try {
    const result = await route()
    if (!isNotify) {
      socket.write(encodeNdjson({ id: request.id, ok: true, payload: result }), onReply)
    }
  } catch (error) {
    if (!isNotify) {
      const errorCode = preWriteRefusalCode(error)
      socket.write(
        encodeNdjson({
          id: request.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...(errorCode !== undefined ? { errorCode } : {}),
          ...(readTerminalStartFailure(error)
            ? { terminalStartFailure: readTerminalStartFailure(error) }
            : {})
        })
      )
    }
  }
}
