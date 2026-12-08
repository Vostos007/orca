import { DaemonPtySessionSpawn } from './daemon-pty-session-spawn'
import { PtyWriteUnavailableError } from '../../../providers/pty/write-unavailable-error'
import {
  DaemonConnectionLostError,
  DaemonRequestTimeoutError,
  SessionNotFoundError
} from '../../protocol/daemon-errors'
import {
  WRITE_ACCEPTED,
  writeRefused,
  writeUnverifiable,
  type WriteSettlement
} from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'

/** Refusal codes a transport or RPC layer attaches as a structured `code`: exact membership only. */
const PRE_WRITE_REFUSAL_CODES = new Set([
  'terminal_handle_stale',
  'session_not_found',
  'unknown_method',
  'method_not_found',
  'invalid_params'
])

/** A refusal the daemon proves before session-input-path can land a byte: only these clear a
 *  durable mailbox fence, because any other reply error may come from a write that already
 *  landed (session-input-path throws input-closed and native I/O errors after session.write). */
function isProvenPreWriteRefusal(error: unknown): boolean {
  if (error instanceof SessionNotFoundError) {
    return true
  }
  if (error instanceof DaemonRequestTimeoutError || error instanceof DaemonConnectionLostError) {
    return false
  }
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (typeof code === 'string') {
    return PRE_WRITE_REFUSAL_CODES.has(code)
  }
  // Only the message survives daemon transport, so judge the exact refusal text: an includes()
  // match would let a post-write error whose sessionId contains a token forge a proven refusal.
  const message = error instanceof Error ? error.message : String(error)
  return (
    message === 'terminal_handle_stale' ||
    // The router's write_fenced params validation, thrown before any byte is dispatched.
    message === 'write_fenced requires expectedIncarnationId' ||
    // The local form an older daemon answers an unknown request type with, pre-write by construction.
    message === 'Unknown request type: write' ||
    message === 'Unknown request type: write_fenced'
  )
}

export abstract class DaemonPtySessionInput extends DaemonPtySessionSpawn {
  getPtyAvailability(id: string): boolean | null {
    if (
      !this.client.isConnected() ||
      this.sessionsAwaitingDaemonRecovery.has(id) ||
      this.inputClosedIncarnations.isClosed(id, this.ptyInventory.currentIncarnation(id))
    ) {
      return false
    }
    // Inventory includes retained sessions this host has not attached yet.
    return this.activeSessionIds.has(id) || this.ptyInventory.has(id)
  }

  write(id: string, data: string): boolean {
    // Remount recovery cannot reopen a live child's retired PTY master; refuse instead of dropping.
    if (this.inputClosedIncarnations.isClosed(id, this.ptyInventory.currentIncarnation(id))) {
      return false
    }
    const recoverable = this.prepareWrite(id)
    return this.finishWrite(id, this.client.notify('write', { sessionId: id, data }), recoverable)
  }

  /** Preserve ambiguous delivery as a settlement: throwing would look like proven refusal and permit replay. */
  async writeWithSettlement(id: string, data: string): Promise<WriteSettlement> {
    if (this.inputClosedIncarnations.isClosed(id, this.ptyInventory.currentIncarnation(id))) {
      return writeRefused('provider_refused_write')
    }
    let recoverable: boolean
    try {
      recoverable = this.prepareWrite(id)
    } catch (error) {
      if (error instanceof PtyWriteUnavailableError) {
        // prepareWrite already armed recovery and wrote nothing, so this is proven refusal.
        return writeRefused('endpoint_awaiting_recovery')
      }
      throw error
    }
    const settlement = await this.client.notifyWithSettlement('write', { sessionId: id, data })
    if (settlement.outcome !== 'accepted' && recoverable) {
      this.armWriteRecovery(id)
    }
    return settlement
  }

  /** A fenced prompt needs the daemon's own answer: a refused or incarnation-mismatched write never lands. */
  async writeAcknowledged(
    id: string,
    data: string,
    options?: { expectedIncarnationId?: string }
  ): Promise<WriteSettlement> {
    if (this.inputClosedIncarnations.isClosed(id, this.ptyInventory.currentIncarnation(id))) {
      return writeRefused('provider_refused_write')
    }
    let recoverable: boolean
    try {
      recoverable = this.prepareWrite(id)
    } catch (error) {
      if (error instanceof PtyWriteUnavailableError) {
        return writeRefused('endpoint_awaiting_recovery')
      }
      throw error
    }
    try {
      // Why a dedicated method: a surviving older v73 daemon silently ignores an unknown `write`
      // payload field but rejects an unknown request type, so a fenced write fails closed there.
      await this.client.request(
        options?.expectedIncarnationId !== undefined ? 'write_fenced' : 'write',
        options?.expectedIncarnationId !== undefined
          ? { sessionId: id, data, expectedIncarnationId: options.expectedIncarnationId }
          : { sessionId: id, data }
      )
      return WRITE_ACCEPTED
    } catch (error) {
      // A transport loss or timeout cannot prove the daemon took nothing; only a pre-write refusal
      // reply can. Anything else may be a post-write failure, which keeps the fence ambiguous so
      // replay cannot double-paste behind a cleared ambiguous_at.
      const timeout = error instanceof DaemonRequestTimeoutError
      const provenRefusal = isProvenPreWriteRefusal(error)
      // Recovery reconnection is for transport loss or a wedged daemon only: a live daemon that
      // answered a per-session error over an intact connection leaves sibling sessions alone.
      if ((timeout || error instanceof DaemonConnectionLostError) && recoverable) {
        this.armWriteRecovery(id)
      }
      if (provenRefusal) {
        return writeRefused('provider_refused_write')
      }
      return writeUnverifiable(
        timeout
          ? 'settlement_timeout'
          : error instanceof DaemonConnectionLostError
            ? 'transport_settlement_lost'
            : 'endpoint_write_threw',
        true
      )
    }
  }

  protected prepareWrite(id: string): boolean {
    this.markSessionDirty(id)
    // Remount recovery would erase legacy panes that cannot respawn; preserve their readable scrollback.
    const recoverable =
      this.activeSessionIds.has(id) && !this.respawnAdoptionClosed && Boolean(this.respawnFn)
    if (
      recoverable &&
      (this.sessionsAwaitingDaemonRecovery.has(id) || !this.client.isConnected())
    ) {
      this.sessionsAwaitingDaemonRecovery.add(id)
      this.reconnectAfterWriteFailure()
      throw new PtyWriteUnavailableError(`Daemon PTY "${id}" is awaiting recovery`)
    }
    return recoverable
  }

  protected finishWrite(id: string, delivered: boolean, recoverable: boolean): boolean {
    if (!delivered && recoverable) {
      this.armWriteRecovery(id)
      throw new PtyWriteUnavailableError(`Daemon PTY "${id}" is awaiting recovery`)
    }
    return delivered
  }

  protected armWriteRecovery(id: string): void {
    this.sessionsAwaitingDaemonRecovery.add(id)
    this.reconnectAfterWriteFailure()
  }

  resize(id: string, cols: number, rows: number): void {
    this.markSessionDirty(id)
    this.client.notify('resize', { sessionId: id, cols, rows })
  }

  pauseProducer(id: string): void {
    if (!this.supportsProducerFlowControl) {
      return
    }
    this.pausedProducerSessionIds.add(id)
    this.client.notify('pausePty', { sessionId: id })
  }

  resumeProducer(id: string): void {
    this.producerResumesOwedOnReconnect.delete(id)
    if (!this.supportsProducerFlowControl) {
      return
    }
    this.pausedProducerSessionIds.delete(id)
    this.client.notify('resumePty', { sessionId: id })
  }

  // Backgrounding is a delivery hint for daemon keep-tail thinning.
  setPtyBackgrounded(id: string, background: boolean): void {
    if (!this.supportsProducerFlowControl) {
      return
    }
    // Why: preserved daemons without a sequence-safe, faithful serializer cannot heal a thinned stream.
    // Why also gate on 2031 (#9993): backgrounding is what hands transient-fact scan
    // authority to the daemon. A pre-v29 daemon can announce a 2031 subscribe but never
    // retract it, so a TUI exiting while hidden would strand the subscription and the
    // next theme flip would inject CSI 997 into its replacement shell. Declining to
    // background keeps main's scanner — which emits both facts — authoritative.
    const safeBackground = this.canDelegateBackgroundToDaemon && background
    if (safeBackground) {
      this.backgroundedSessionIds.add(id)
    } else {
      this.backgroundedSessionIds.delete(id)
    }
    this.client.notify('setSessionBackground', { sessionId: id, background: safeBackground })
  }
}
