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
    let pastedBodies = 0
    let admitted = true
    let pauseAdmissionWhileQueued = false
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
        await options.beforeWrite?.(authority.ptyId)
        if (sendError) {
          throw sendError
        }
        // The runtime contract under test: a submit-only replay writes Enter, never a second paste.
        if (options.bodyAlreadyPasted !== true) {
          pastedBodies += 1
          options.onBodyWritten?.()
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
      })
    const mailMessageId = () =>
      db.db.prepare('SELECT message_id FROM fenced_dispatch_mail LIMIT 1').get()?.message_id as
        | string
        | undefined
    return {
      db,
      prompts,
      send,
      request,
      journal,
      withheld: () => (reply = withheldSend),
      accepted: () => (reply = acceptedSend),
      refuseSend: () => (sendError = new Error('terminal_not_writable')),
      recoverSend: () => (sendError = null),
      goStaleMidSend: () => (simulateStaleBinding = true),
      fenceTargetChanges: () => (refuseBeforeWrite = true),
      pauseAdmissionWhileQueued: () => (pauseAdmissionWhileQueued = true),
      pastedBodies: () => pastedBodies,
      bumpGeneration: () => {
        db.db
          .prepare(
            'UPDATE dispatch_contexts SET consumer_generation = consumer_generation + 1 WHERE id = ?'
          )
          .run(receipt.dispatchId)
      },
      offered: () => {
        const id = mailMessageId()
        return id
          ? db.db
              .prepare('SELECT offered_at FROM fenced_dispatch_mail WHERE message_id = ?')
              .get(id)?.offered_at
          : null
      },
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
    } finally {
      ctx.db.close()
    }
  })

  it('reports a failed delivery and retries it idempotently on the same request key', async () => {
    const ctx = setup()
    try {
      ctx.refuseSend()
      await expect(ctx.send()).rejects.toThrow('terminal_not_writable')
      expect(ctx.offered()).toBeNull()
      expect(ctx.mailCount()).toBe(1)
      const firstMessageId = ctx.mailMessageId()

      ctx.recoverSend()
      const retried = await ctx.send()
      expect(retried).toEqual({ state: 'queued', message_id: firstMessageId })
      expect(ctx.mailCount()).toBe(1)
      expect(ctx.offered()).toEqual(expect.any(String))
      expect(ctx.prompts).toHaveLength(2)
    } finally {
      ctx.db.close()
    }
  })

  it('does not mark offered when the terminal withholds the submit for a dialog', async () => {
    const ctx = setup()
    try {
      ctx.withheld()
      await expect(ctx.send()).rejects.toThrow('was not delivered')
      expect(ctx.offered()).toBeNull()
      expect(ctx.mailCount()).toBe(1)

      ctx.accepted()
      const retried = await ctx.send()
      expect(retried.state).toBe('queued')
      expect(ctx.offered()).toEqual(expect.any(String))
      expect(ctx.prompts).toHaveLength(2)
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
      expect(ctx.mailCount()).toBe(1)
    } finally {
      ctx.db.close()
    }
  })

  it('replays a withheld message by submitting the pasted draft, never pasting a second copy', async () => {
    const ctx = setup()
    try {
      ctx.withheld()
      await expect(ctx.send()).rejects.toThrow('was not delivered')
      expect(ctx.pastedBodies()).toBe(1)
      expect(ctx.offered()).toBeNull()

      ctx.accepted()
      const retried = await ctx.send()
      expect(retried.state).toBe('queued')
      // The exact replay reuses the draft the dialog held, so the body is pasted exactly once.
      expect(ctx.pastedBodies()).toBe(1)
      expect(ctx.prompts[1].options.bodyAlreadyPasted).toBe(true)
      expect(ctx.offered()).toEqual(expect.any(String))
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
})
