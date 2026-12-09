/** Transient outbound write-queue saturation must surface to the caller without retiring PTY input. */
export function failSubprocessWriteOrRethrow(
  error: unknown,
  failIo: (operation: 'write' | 'resize') => void
): void {
  if (error instanceof Error && error.message === 'pty_write_queue_saturated') {
    throw error
  }
  failIo('write')
}
