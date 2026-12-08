import { createHash, randomUUID } from 'node:crypto'
import type { OrcaRuntimeService } from '../orca-runtime'
import {
  clearFencedDispatchMailAmbiguous,
  fencedDispatchRecipientKey,
  getFencedDispatchMailReplay,
  isFencedDispatchMailAmbiguous,
  isFencedDispatchMailOffered,
  markFencedDispatchMailAmbiguous,
  markFencedDispatchMailHandedToTerminal
} from './db/messages/fenced-dispatch-mail'
import type { OrchestrationDb } from './db/orchestration-db'
import { createRuntimeFencedMailboxBackend } from './fenced-mailbox-runtime'
import type { HwRunPrincipal, HwRunReceipt } from './hw-run-admission'
import type { HwRunJournalAccess } from './hw-run-storage-protocol'
import { requireHwRunWorker } from './hw-run-job-reader'

/** The dispatch attests `ptyId:incarnation`; the prompt binding names the raw incarnation. */
function promptExpectedBinding(ptyId: string, processIncarnation: string) {
  const prefix = `${ptyId}:`
  return {
    ptyId,
    processIncarnation: processIncarnation.startsWith(prefix)
      ? processIncarnation.slice(prefix.length)
      : processIncarnation
  }
}

export function createHwRunJobMail(runtime: OrcaRuntimeService) {
  const backend = createRuntimeFencedMailboxBackend(runtime)
  const deliveries = new Map<string, Promise<void>>()

  function currentRecipient(db: OrchestrationDb, receipt: HwRunReceipt) {
    const { dispatch, worker } = requireHwRunWorker(db, receipt)
    const resource = db.getWorkerTerminalResourceByOwner(receipt.dispatchId)
    if (
      !dispatch.assignee_handle ||
      worker.agent_terminal_handle !== dispatch.assignee_handle ||
      resource?.origin_dispatch_id !== receipt.dispatchId ||
      resource.ownership_state !== 'owned' ||
      resource.process_incarnation !== dispatch.process_incarnation
    ) {
      return undefined
    }
    return backend.currentRecipient({ ...receipt, handle: dispatch.assignee_handle })
  }

  /** Fenced mail has no pointer lane; the daemon types it into the worker it was fenced to. */
  async function deliverToWorker(
    db: OrchestrationDb,
    receipt: HwRunReceipt,
    messageId: string,
    body: string,
    boundKey: string,
    checkAdmission: () => Promise<void>
  ): Promise<void> {
    const handle = requireHwRunWorker(db, receipt).dispatch.assignee_handle
    const recipient = currentRecipient(db, receipt)
    if (!handle || !recipient || fencedDispatchRecipientKey(recipient) !== boundKey) {
      throw new Error('HW-run protected message target changed.')
    }
    const authority = runtime.getOrchestrationDispatchAuthority(handle)
    if (
      !authority?.ptyId ||
      !authority.processIncarnation ||
      authority.processIncarnation !== recipient.processIncarnation
    ) {
      throw new Error('HW-run protected message terminal is not bound.')
    }
    // An Enter withheld by a dialog leaves the pasted brief in the composer; replay must fail closed.
    const sent = await runtime.sendTerminalAgentPrompt(
      handle,
      `\nProtected message from Alfredo (act on it; answer it in your report):\n${body}\n`,
      {
        inputKind: 'orchestration',
        // Both fields enable queued acceptance while the worker is mid-turn.
        acceptQueued: true,
        requestId: randomUUID(),
        observationTimeoutMs: 0,
        // Never send the protected text to a replacement process behind the same handle.
        expectedBinding: promptExpectedBinding(authority.ptyId, authority.processIncarnation),
        // A daemon refusal (or a closed PTY master) must fail the send before offered_at is marked.
        acknowledgeWrite: true,
        withholdSubmitOnDialog: true,
        // Bytes may already have landed when the send fails: mark the attempt ambiguous before the throw.
        onDeliveryUncertain: () => markFencedDispatchMailAmbiguous(db, messageId),
        // Write-ahead: the attempt is ambiguous before the first byte can leave, so a crash after
        // the dispatch never leaves it unmarked; only a proven zero-byte refusal clears it again.
        onBeforeFirstWrite: () => markFencedDispatchMailAmbiguous(db, messageId),
        onFirstWriteRefused: () => clearFencedDispatchMailAmbiguous(db, messageId),
        beforeWrite: async () => {
          // Admission first: the recipient cannot change under the await this check performs.
          await checkAdmission()
          const current = currentRecipient(db, receipt)
          if (!current || fencedDispatchRecipientKey(current) !== boundKey) {
            throw new Error('HW-run protected message target changed.')
          }
        },
        // Synchronous recipient recheck with zero awaits left before the write dispatch.
        recheckBeforeWrite: () => {
          const current = currentRecipient(db, receipt)
          if (!current || fencedDispatchRecipientKey(current) !== boundKey) {
            throw new Error('HW-run protected message target changed.')
          }
        }
      }
    )
    const submit = sent.prompt?.submit
    if (!sent.accepted || !submit || !('enteredAt' in submit)) {
      // The paste may still sit in the composer; the attempt is ambiguous, never a clean retry.
      markFencedDispatchMailAmbiguous(db, messageId)
      throw new Error('HW-run protected message was not delivered.')
    }
    markFencedDispatchMailHandedToTerminal(db, messageId)
  }

  /** One delivery attempt per message at a time, so a concurrent replay cannot double-paste. */
  function deliverOnce(
    db: OrchestrationDb,
    receipt: HwRunReceipt,
    messageId: string,
    body: string,
    boundKey: string,
    checkAdmission: () => Promise<void>
  ): Promise<void> {
    const inFlight = deliveries.get(messageId)
    if (inFlight) {
      return inFlight
    }
    const attempt = deliverToWorker(db, receipt, messageId, body, boundKey, checkAdmission).finally(
      () => {
        deliveries.delete(messageId)
      }
    )
    deliveries.set(messageId, attempt)
    return attempt
  }

  /** An ambiguous mail always fails closed, even one that also carries offered_at; an offered
   *  one replays its commit; an unoffered, unambiguous one retries delivery instead of a stale
   *  queued receipt. */
  async function ensureOffered(
    db: OrchestrationDb,
    receipt: HwRunReceipt,
    messageId: string,
    body: string,
    boundKey: string,
    checkAdmission: () => Promise<void>
  ): Promise<void> {
    if (isFencedDispatchMailAmbiguous(db, messageId)) {
      // Bytes may already sit in the composer; replaying would double-paste or Enter foreign text.
      throw new Error('HW-run protected message delivery is uncertain; refusing replay.')
    }
    if (isFencedDispatchMailOffered(db, messageId)) {
      return
    }
    await deliverOnce(db, receipt, messageId, body, boundKey, checkAdmission)
  }

  return {
    capture(db: OrchestrationDb, receipt: HwRunReceipt) {
      const current = currentRecipient(db, receipt)
      return current && fencedDispatchRecipientKey(current)
    },
    async send(
      db: OrchestrationDb,
      request: {
        actor: HwRunPrincipal
        jobId: string
        receipt: HwRunReceipt
        requestKey: string
        message: string
      },
      journal: Pick<HwRunJournalAccess, 'recipientKey' | 'bindRecipient'>,
      checkAdmission: () => Promise<void>
    ): Promise<Record<string, string>> {
      const actor = { ...request.actor, label: 'Alfredo' }
      const operationId = createHash('sha256')
        .update(
          JSON.stringify([
            'hw-run-mail-v1',
            actor.issuer,
            actor.subject,
            request.jobId,
            request.requestKey
          ])
        )
        .digest('hex')
      const body = request.message
      const boundKey = await journal.recipientKey(request.jobId)
      if (boundKey) {
        await checkAdmission()
        const prior = getFencedDispatchMailReplay(db, {
          operationId,
          actor,
          recipientKey: boundKey,
          body
        })
        if (prior) {
          await ensureOffered(db, request.receipt, prior, body, boundKey, checkAdmission)
          return { state: 'queued', message_id: prior }
        }
      }
      // A receipt-bound job may bind before its terminal exists: adopt the current target then.
      const recipient = currentRecipient(db, request.receipt)
      if (!recipient) {
        return { state: 'target_changed' }
      }
      const key = fencedDispatchRecipientKey(recipient)
      if (boundKey ? key !== boundKey : !(await journal.bindRecipient(request.jobId, key))) {
        return { state: 'target_changed' }
      }
      await checkAdmission()
      const prior = getFencedDispatchMailReplay(db, { operationId, actor, recipientKey: key, body })
      if (prior) {
        await ensureOffered(db, request.receipt, prior, body, key, checkAdmission)
        return { state: 'queued', message_id: prior }
      }
      const fresh = currentRecipient(db, request.receipt)
      if (!fresh || fencedDispatchRecipientKey(fresh) !== key) {
        return { state: 'target_changed' }
      }
      const result = backend.enqueue({ operationId, actor, recipient: fresh, body })
      if (result.state !== 'queued') {
        return { state: result.state }
      }
      await ensureOffered(db, request.receipt, result.messageId, body, key, checkAdmission)
      return { state: 'queued', message_id: result.messageId }
    }
  }
}
