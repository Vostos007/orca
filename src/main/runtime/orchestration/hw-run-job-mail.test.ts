import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { RuntimeTerminalSend } from '../../../shared/terminal/runtime/runtime-terminal-send-contract'
import { OrcaRuntimeService } from '../orca-runtime'
import { OrchestrationDb } from './db/orchestration-db'
import { createHwRunJobMail } from './hw-run-job-mail'
import type { HwRunReceipt } from './hw-run-admission'

const HOST = { kind: 'local', hostId: 'local' } as const

function acceptedSend(handle: string, requestId: string) {
  return {
    handle,
    accepted: true,
    bytesWritten: 8,
    prompt: {
      requestId,
      stages: ['input_accepted' as const],
      provider: 'unsupported' as const,
      observation: 'unsupported' as const,
      processIncarnation: '1',
      generation: 1,
      baselineWorkingSequence: 0,
      submit: { pastedAt: 1, enteredAt: 2 }
    }
  }
}

function withheldSend(handle: string, requestId: string) {
  return {
    handle,
    accepted: true,
    bytesWritten: 8,
    prompt: {
      requestId,
      stages: ['input_accepted' as const],
      provider: 'unsupported' as const,
      observation: 'unsupported' as const,
      processIncarnation: '1',
      generation: 1,
      baselineWorkingSequence: 0,
      submit: { pastedAt: 1, withheldFor: 'agent-interactive-prompt' as const }
    }
  }
}

describe.skipIf(process.platform !== 'linux')('HW-run fenced job mail', () => {
  function setup() {
    const db = new OrchestrationDb(':memory:')
    const runtime = new OrcaRuntimeService(null)
    runtime.setOrchestrationDb(db)
    const authority = {
      runtimeId: runtime.getRuntimeId(),
      terminalHandle: 'term_mail',
      ptyId: 'lab-pty',
      worktreeId: 'repo::mail',
      processIncarnation: 'lab-pty:1',
      paneKey: 'tab_mail:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      launchTokenHash: 'lab-mail-commitment',
      hostScope: HOST
    }
    let authorityVisible = true
    let incarnation = 'lab-pty:1'
    vi.spyOn(runtime, 'getOrchestrationDispatchAuthority').mockImplementation((handle) =>
      authorityVisible && handle === authority.terminalHandle
        ? { ...authority, processIncarnation: incarnation }
        : null
    )
    const run = db.createRun({
      objective: 'lab',
      coordinatorHandle: 'term_coord',
      coordinatorPaneKey: null
    })
    const task = db.createTask({ runId: run.id, spec: 'lab' })
    const { dispatch } = db.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: 1,
      taskId: task.id,
      startOptions: {}
    })
    db.prepareStartingWorkerAuthority({
      dispatchId: dispatch.id,
      handle: authority.terminalHandle,
      paneKey: authority.paneKey,
      processIncarnation: authority.processIncarnation,
      launchTokenHash: authority.launchTokenHash,
      worktreeId: authority.worktreeId,
      hostScope: JSON.stringify(HOST),
      setupState: 'not_applicable',
      effects: [],
      terminalOwnership: 'created'
    })
    db.markWorkerDispatchReady(dispatch.id)
    const receipt: HwRunReceipt = { runId: run.id, taskId: task.id, dispatchId: dispatch.id }
    const prompts: {
      handle: string
      prompt: string
      options: Parameters<OrcaRuntimeService['sendTerminalAgentPrompt']>[2]
    }[] = []
    let reply: (handle: string, requestId: string) => RuntimeTerminalSend = acceptedSend
    let sendError: Error | null = null
    // Failures the real runtime would detect: a stale expected binding or a refused beforeWrite fence.
    let simulateStaleBinding = false
    let refuseBeforeWrite = false
    // An already-open dialog makes the runtime refuse with zero bytes before any write.
    let dialogBeforeBody = false
    // A transport lost mid-write: the runtime marks the delivery uncertain, then fails.
    let loseWriteSettlement = false
    // Receipt construction dies after body and Enter landed: only the write-ahead mark survives.
    let staleReceipt = false
    // The resubmit Enter's settlement is unverifiable: the runtime fails closed with uncertainty.
    let unverifiableResubmit = false
    let pastedBodies = 0
    let admitted = true
    let pauseAdmissionWhileQueued = false
    let revokeDuringAdmission = false
    let admissionChecks = 0
    vi.spyOn(runtime, 'sendTerminalAgentPrompt').mockImplementation(
      async (handle, prompt, options) => {
        prompts.push({ handle, prompt, options })
        if (simulateStaleBinding) {
          incarnation = 'lab-pty:2'
        }
        const rawIncarnation = incarnation.startsWith(`${authority.ptyId}:`)
          ? incarnation.slice(authority.ptyId.length + 1)
          : incarnation
        if (
          options.expectedBinding &&
          (options.expectedBinding.ptyId !== authority.ptyId ||
            options.expectedBinding.processIncarnation !== rawIncarnation)
        ) {
          throw new Error('terminal_handle_stale')
        }
        if (refuseBeforeWrite) {
          authorityVisible = false
        }
        if (pauseAdmissionWhileQueued) {
          admitted = false
        }
        // The runtime contract under test: an already-open dialog stops the send with zero bytes.
        if (dialogBeforeBody) {
          throw new Error('agent_prompt_blocked')
        }
        await options.beforeWrite?.(authority.ptyId)
        // The runtime contract under test: the write-ahead mark lands right before the first body write.
        options.onBeforeFirstWrite?.()
        if (loseWriteSettlement) {
          // The uncertainty hook fires before the failure surfaces, so the DB is marked first.
          options.onDeliveryUncertain?.()
          throw new Error('terminal_not_writable')
        }
        if (sendError) {
          // A proven zero-byte refusal clears the write-ahead mark before the failure surfaces.
          options.onFirstWriteRefused?.()
          throw sendError
        }
        pastedBodies += 1
        if (unverifiableResubmit) {
          // The resubmit Enter could not be proven: no clean receipt leaves the send.
          options.onDeliveryUncertain?.()
          throw new Error('terminal delivery is uncertain')
        }
        if (staleReceipt) {
          // Receipt construction dies after both writes landed; no catch ran to re-mark.
          throw new Error('terminal_handle_stale')
        }
        return reply(handle, options.requestId ?? 'req')
      }
    )
    const mail = createHwRunJobMail(runtime)
    const actor = { issuer: 'https://example.invalid', subject: 'lab' }
    let bound: string | undefined
    const journal = {
      recipientKey: (jobId: string) => (jobId === 'job_mail' ? bound : undefined),
      bindRecipient: (jobId: string, key: string) => {
        if (jobId !== 'job_mail') {
          return false
        }
        bound ??= key
        return bound === key
      }
    }
    const request = {
      actor,
      jobId: 'job_mail',
      receipt,
      requestKey: 'send-one',
      message: 'One message'
    }
    const send = () =>
      mail.send(db, request, journal, async () => {
        if (!admitted) {
          throw new Error('HW-run admission refused: project paused')
        }
        admissionChecks += 1
        if (revokeDuringAdmission && admissionChecks >= 2) {
          // The dispatch is revoked while beforeWrite's admission check awaits: the write must not follow.
          authorityVisible = false
        }
      })
    const mailMessageId = () =>
      db.db.prepare('SELECT message_id FROM fenced_dispatch_mail LIMIT 1').get()?.message_id as
        | string
        | undefined
    const mailColumn = (column: 'offered_at' | 'ambiguous_at') => {
      const id = mailMessageId()
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: reads one named column of the mail row.
      return id
        ? (
            db.db
              .prepare(`SELECT ${column} FROM fenced_dispatch_mail WHERE message_id = ?`)
              .get(id) as Record<string, unknown> | undefined
          )?.[column]
        : null
    }
    return {
      db,
      prompts,
      send,
      request,
      journal,
      capture: () => mail.capture(db, receipt),
      withheld: () => (reply = withheldSend),
      accepted: () => (reply = acceptedSend),
      refuseSend: () => (sendError = new Error('terminal_not_writable')),
      recoverSend: () => (sendError = null),
      showDialog: () => (dialogBeforeBody = true),
      clearDialog: () => (dialogBeforeBody = false),
      loseWriteSettlement: () => (loseWriteSettlement = true),
      crashReceiptConstruction: () => (staleReceipt = true),
      unverifiableResubmitEnter: () => (unverifiableResubmit = true),
      forceAmbiguous: () =>
        db.db.prepare("UPDATE fenced_dispatch_mail SET ambiguous_at = datetime('now')").run(),
      goStaleMidSend: () => (simulateStaleBinding = true),
      fenceTargetChanges: () => (refuseBeforeWrite = true),
      pauseAdmissionWhileQueued: () => (pauseAdmissionWhileQueued = true),
      revokeDuringAdmission: () => (revokeDuringAdmission = true),
      pastedBodies: () => pastedBodies,
      bumpGeneration: () => {
        db.db
          .prepare(
            'UPDATE dispatch_contexts SET consumer_generation = consumer_generation + 1 WHERE id = ?'
          )
          .run(receipt.dispatchId)
      },
      offered: () => mailColumn('offered_at'),
      ambiguous: () => mailColumn('ambiguous_at'),
      mailMessageId,
      mailCount: () =>
        db.db.prepare('SELECT count(*) AS count FROM fenced_dispatch_mail').get()?.count
    }
  }

  it('delivers through the binding fence and records offered only after a submitted write', async () => {
    const ctx = setup()
    try {
      const result = await ctx.send()
      expect(result.state).toBe('queued')
      expect(result.message_id).toEqual(ctx.mailMessageId())
      expect(ctx.prompts).toHaveLength(1)
      expect(ctx.prompts[0].prompt).toContain('One message')
      expect(ctx.prompts[0].options.expectedBinding).toEqual({
        ptyId: 'lab-pty',
        processIncarnation: '1'
      })
      expect(ctx.prompts[0].options.withholdSubmitOnDialog).toBe(true)
      // A daemon refusal must fail the send before offered_at is marked, so writes are acknowledged.
      expect(ctx.prompts[0].options.acknowledgeWrite).toBe(true)
      expect(typeof ctx.prompts[0].options.beforeWrite).toBe('function')
      expect(ctx.offered()).toEqual(expect.any(String))
      expect(ctx.ambiguous()).toBeNull()
    } finally {
      ctx.db.close()
    }
  })

  it('reports a proven refusal without bytes and retries it idempotently on the same request key', async () => {
    const ctx = setup()
    try {
      ctx.refuseSend()
      await expect(ctx.send()).rejects.toThrow('terminal_not_writable')
      // A proven zero-byte refusal is cleanly retryable: neither mark is set.
      expect(ctx.offered()).toBeNull()
      expect(ctx.ambiguous()).toBeNull()
      expect(ctx.pastedBodies()).toBe(0)
      expect(ctx.mailCount()).toBe(1)
      const firstMessageId = ctx.mailMessageId()

      ctx.recoverSend()
      const retried = await ctx.send()
      expect(retried).toEqual({ state: 'queued', message_id: firstMessageId })
      expect(ctx.mailCount()).toBe(1)
      expect(ctx.offered()).toEqual(expect.any(String))
      expect(ctx.ambiguous()).toBeNull()
      expect(ctx.pastedBodies()).toBe(1)
      expect(ctx.prompts).toHaveLength(2)
    } finally {
      ctx.db.close()
    }
  })

  it('aborts with zero bytes and no ambiguous mark when a dialog already blocks the worker screen', async () => {
    const ctx = setup()
    try {
      ctx.showDialog()
      await expect(ctx.send()).rejects.toThrow('agent_prompt_blocked')
      // Proven zero bytes: the retry stays clean, no ambiguous dead-end.
      expect(ctx.pastedBodies()).toBe(0)
      expect(ctx.offered()).toBeNull()
      expect(ctx.ambiguous()).toBeNull()
      expect(ctx.mailCount()).toBe(1)

      ctx.clearDialog()
      const retried = await ctx.send()
      expect(retried.state).toBe('queued')
      // The clean retry pastes exactly once and offers.
      expect(ctx.pastedBodies()).toBe(1)
      expect(ctx.prompts).toHaveLength(2)
      expect(ctx.offered()).toEqual(expect.any(String))
      expect(ctx.ambiguous()).toBeNull()
    } finally {
      ctx.db.close()
    }
  })

  it('marks a withheld Enter delivery ambiguous and refuses replay instead of blind-submitting', async () => {
    const ctx = setup()
    try {
      ctx.withheld()
      await expect(ctx.send()).rejects.toThrow('was not delivered')
      // The body was pasted but the dialog swallowed Enter: the attempt is ambiguous.
      expect(ctx.pastedBodies()).toBe(1)
      expect(ctx.offered()).toBeNull()
      expect(ctx.ambiguous()).toEqual(expect.any(String))
      expect(ctx.mailCount()).toBe(1)

      // The exact replay fails closed: zero extra pastes, zero blind Enter.
      await expect(ctx.send()).rejects.toThrow('uncertain; refusing replay')
      expect(ctx.pastedBodies()).toBe(1)
      expect(ctx.prompts).toHaveLength(1)
      expect(ctx.offered()).toBeNull()
    } finally {
      ctx.db.close()
    }
  })

  it('marks the delivery ambiguous when the write settlement is unverifiable, then refuses replay', async () => {
    const ctx = setup()
    try {
      ctx.loseWriteSettlement()
      await expect(ctx.send()).rejects.toThrow('terminal_not_writable')
      // The hook fired before the throw, so the DB already shows the ambiguous state.
      expect(ctx.ambiguous()).toEqual(expect.any(String))
      expect(ctx.offered()).toBeNull()
      expect(ctx.mailCount()).toBe(1)

      // An unverifiable write may have partially landed: replaying would double-paste.
      await expect(ctx.send()).rejects.toThrow('uncertain; refusing replay')
      expect(ctx.pastedBodies()).toBe(0)
      expect(ctx.prompts).toHaveLength(1)
    } finally {
      ctx.db.close()
    }
  })

  it('keeps the write-ahead ambiguity mark when receipt construction crashes after the writes', async () => {
    const ctx = setup()
    try {
      ctx.crashReceiptConstruction()
      await expect(ctx.send()).rejects.toThrow('terminal_handle_stale')
      // Body and Enter landed; the crash between the write and the saved result must keep the mark.
      expect(ctx.pastedBodies()).toBe(1)
      expect(ctx.ambiguous()).toEqual(expect.any(String))
      expect(ctx.offered()).toBeNull()
      expect(ctx.mailCount()).toBe(1)

      // The exact replay fails closed instead of double-pasting.
      await expect(ctx.send()).rejects.toThrow('delivery is uncertain')
      expect(ctx.pastedBodies()).toBe(1)
      expect(ctx.prompts).toHaveLength(1)
      expect(ctx.offered()).toBeNull()
    } finally {
      ctx.db.close()
    }
  })

  it('refuses the delivery when a resubmit Enter is unverifiable, and replay fails closed', async () => {
    const ctx = setup()
    try {
      ctx.unverifiableResubmitEnter()
      await expect(ctx.send()).rejects.toThrow('delivery is uncertain')
      // The first Enter landed, but the unprovable resubmit must not leave a clean receipt.
      expect(ctx.pastedBodies()).toBe(1)
      expect(ctx.ambiguous()).toEqual(expect.any(String))
      expect(ctx.offered()).toBeNull()
      expect(ctx.mailCount()).toBe(1)

      // The call threw instead of marking offered_at; the replay sees the ambiguous row first.
      await expect(ctx.send()).rejects.toThrow('delivery is uncertain')
      expect(ctx.pastedBodies()).toBe(1)
      expect(ctx.prompts).toHaveLength(1)
      expect(ctx.offered()).toBeNull()
    } finally {
      ctx.db.close()
    }
  })

  it('fails closed on replay for a row carrying both offered_at and ambiguous_at', async () => {
    const ctx = setup()
    try {
      await ctx.send()
      expect(ctx.offered()).toEqual(expect.any(String))
      expect(ctx.ambiguous()).toBeNull()

      // The historical bug state: an unverifiable resubmit set ambiguous_at after offered_at.
      ctx.forceAmbiguous()
      await expect(ctx.send()).rejects.toThrow('delivery is uncertain')
      // The ambiguous column wins over offered_at: no second paste, no blind Enter.
      expect(ctx.pastedBodies()).toBe(1)
      expect(ctx.prompts).toHaveLength(1)
    } finally {
      ctx.db.close()
    }
  })

  it('aborts the queued write when the project pauses while the send waits in the PTY queue', async () => {
    const ctx = setup()
    try {
      ctx.pauseAdmissionWhileQueued()
      await expect(ctx.send()).rejects.toThrow('project paused')
      // The write was refused before any body byte reached the worker's terminal.
      expect(ctx.pastedBodies()).toBe(0)
      expect(ctx.offered()).toBeNull()
      expect(ctx.ambiguous()).toBeNull()
      expect(ctx.mailCount()).toBe(1)
    } finally {
      ctx.db.close()
    }
  })

  it('writes zero bytes when the dispatch is revoked while admission is rechecked', async () => {
    const ctx = setup()
    try {
      ctx.revokeDuringAdmission()
      await expect(ctx.send()).rejects.toThrow('target changed')
      // The recipient check ran after the admission await: nothing reached the PTY.
      expect(ctx.pastedBodies()).toBe(0)
      expect(ctx.offered()).toBeNull()
      expect(ctx.ambiguous()).toBeNull()
    } finally {
      ctx.db.close()
    }
  })

  it('refuses delivery when the fenced target changes or the bound process is replaced', async () => {
    const ctx = setup()
    try {
      ctx.fenceTargetChanges()
      await expect(ctx.send()).rejects.toThrow('target changed')
      expect(ctx.offered()).toBeNull()
    } finally {
      ctx.db.close()
    }

    const stale = setup()
    try {
      stale.goStaleMidSend()
      await expect(stale.send()).rejects.toThrow('terminal_handle_stale')
      expect(stale.offered()).toBeNull()
      expect(stale.mailCount()).toBe(1)
    } finally {
      stale.db.close()
    }
  })

  it('surfaces an undelivered mail whose target changed instead of a stale queued receipt', async () => {
    const ctx = setup()
    try {
      ctx.refuseSend()
      await expect(ctx.send()).rejects.toThrow('terminal_not_writable')
      ctx.bumpGeneration()
      await expect(ctx.send()).rejects.toThrow('target changed')
      expect(ctx.offered()).toBeNull()
      expect(ctx.mailCount()).toBe(1)
    } finally {
      ctx.db.close()
    }
  })

  it('delivers exactly once for concurrent duplicate sends', async () => {
    const ctx = setup()
    try {
      const [first, second] = await Promise.all([ctx.send(), ctx.send()])
      expect(first).toEqual(second)
      expect(ctx.prompts).toHaveLength(1)
      expect(ctx.offered()).toEqual(expect.any(String))
      expect(ctx.mailCount()).toBe(1)
    } finally {
      ctx.db.close()
    }
  })

  it('replays an offered mail without delivering again', async () => {
    const ctx = setup()
    try {
      const first = await ctx.send()
      const replay = await ctx.send()
      expect(replay).toEqual(first)
      expect(ctx.prompts).toHaveLength(1)
    } finally {
      ctx.db.close()
    }
  })

  it('migrates a base-schema unoffered mail to ambiguous and refuses its replay with zero dispatches', async () => {
    const ctx = setup()
    try {
      // The base commit 4bd8b319750 schema: the old process inserted the mail and may have
      // pasted its body, but died before offered_at was marked; no pasted_at or ambiguous_at
      // column existed to record either state.
      ctx.db.db.exec(`
        CREATE TABLE fenced_dispatch_mail (
          operation_id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL UNIQUE,
          recipient_key TEXT NOT NULL,
          actor_issuer TEXT NOT NULL,
          actor_subject TEXT NOT NULL,
          actor_label TEXT NOT NULL,
          body TEXT NOT NULL,
          offered_at TEXT,
          acknowledged_at TEXT
        )
      `)
      const key = ctx.capture()
      expect(key).toEqual(expect.any(String))
      // The old operation had already bound the recipient and journaled this request key.
      expect(ctx.journal.bindRecipient('job_mail', key!)).toBe(true)
      const operationId = createHash('sha256')
        .update(
          JSON.stringify([
            'hw-run-mail-v1',
            'https://example.invalid',
            'lab',
            'job_mail',
            'send-one'
          ])
        )
        .digest('hex')
      ctx.db.db
        .prepare(
          `INSERT INTO fenced_dispatch_mail
            (operation_id, message_id, recipient_key, actor_issuer, actor_subject, actor_label, body)
           VALUES (?, 'msg-legacy-base', ?, 'https://example.invalid', 'lab', 'Alfredo', 'One message')`
        )
        .run(operationId, key!)
      // The replay's first mail read runs the migration, which marks the unoffered legacy row
      // ambiguous; the operation then fails closed instead of dispatching the mail a second time.
      await expect(ctx.send()).rejects.toThrow('uncertain; refusing replay')
      expect(ctx.pastedBodies()).toBe(0)
      expect(ctx.prompts).toHaveLength(0)
      expect(ctx.ambiguous()).toEqual(expect.any(String))
      expect(ctx.offered()).toBeNull()
    } finally {
      ctx.db.close()
    }
  })
})
