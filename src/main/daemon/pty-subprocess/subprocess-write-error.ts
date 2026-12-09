const RETHROWN_WRITE_ERRORS = new Set(['pty_write_queue_saturated', 'pty_write_channel_closed'])

/** Transient outbound write-queue saturation must surface to the caller without retiring PTY input;
 *  a destroyed transport channel retires input AND surfaces so RPC callers never see false ok:true. */
export function failSubprocessWriteOrRethrow(
  error: unknown,
  failIo: (operation: 'write' | 'resize') => void
): void {
  if (error instanceof Error && error.message === 'pty_write_queue_saturated') {
    throw error
  }
  failIo('write')
  if (error instanceof Error && error.message === 'pty_write_channel_closed') {
    throw error
  }
}

/** Background/best-effort daemon writes (timers, focus-out on disconnect, query replies, repaints)
 *  must not turn transient queue saturation or a closing channel into an uncaught daemon crash. */
export function writeSubprocessBestEffort(write: () => void): void {
  try {
    write()
  } catch (error) {
    if (!(error instanceof Error && RETHROWN_WRITE_ERRORS.has(error.message))) {
      throw error
    }
  }
}
