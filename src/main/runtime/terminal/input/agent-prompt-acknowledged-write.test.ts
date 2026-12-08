import { expect, it } from 'vitest'
import { OrcaRuntimeService } from '../../orca-runtime'
import {
  WRITE_ACCEPTED,
  writeRefused
} from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'

const RULE = '─'.repeat(80)
const AGY_IDLE_COMPOSER = `${RULE}\r\n>\r\n${RULE}\r\n? for shortcuts  Gemini 4 Neon · high\r\n`
// Codex's hooks review, opening over a brief that was already pasted.
const DIALOG =
  '\x1b[2J\x1b[HCodex found new hooks in this project.\r\n› 1. Trust and run them\r\n  2. Skip\r\nPress enter to continue\r\n\x1b[?25h'
const MAIL_OPTIONS = {
  inputKind: 'driving' as const,
  acceptQueued: true,
  observationTimeoutMs: 0,
  requestId: 'req-mail',
  acknowledgeWrite: true as const,
  withholdSubmitOnDialog: true
}

type PromptOptions = Parameters<OrcaRuntimeService['sendTerminalAgentPrompt']>[2]

type AcknowledgedWrite = NonNullable<
  NonNullable<
    Parameters<typeof OrcaRuntimeService.prototype.setPtyController>[0]
  >['writeAcknowledged']
>

async function createMailRuntime(controller: {
  writeAcknowledged: AcknowledgedWrite
  onPaste?: (feed: (chunk: string) => void) => void
}) {
  const runtime = new OrcaRuntimeService()
  const writes: string[] = []
  const acknowledged: { data: string; expectedIncarnationId?: string }[] = []
  runtime.setPtyController({
    write: (_ptyId: string, data: string) => {
      writes.push(data)
      return true
    },
    writeAcknowledged: (ptyId, data, _inputKind, options) => {
      acknowledged.push({ data, expectedIncarnationId: options?.expectedIncarnationId })
      controller.onPaste?.((chunk) => runtime.onPtyData('pty-1', chunk, Date.now()))
      return controller.writeAcknowledged(ptyId, data, _inputKind, options)
    },
    kill: () => true,
    getForegroundProcess: async () => 'agy',
    getSize: () => ({ cols: 100, rows: 30 })
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the protected registration a spawned worker terminal goes through; no public seam exists.
  const internals = runtime as unknown as {
    registerPty: (ptyId: string, worktreeId: string) => void
    issuePtyHandle: (pty: unknown) => void
    ptysById: Map<string, { launchAgent?: string; incarnationId?: string | null }>
    handles: Map<string, unknown>
    headlessTerminals: Map<string, { writeChain: Promise<void> }>
  }
  internals.registerPty('pty-1', 'wt-1')
  runtime.onPtyData('pty-1', AGY_IDLE_COMPOSER, 1)
  const pty = internals.ptysById.get('pty-1')!
  pty.launchAgent = 'antigravity'
  pty.incarnationId = 'inc-1'
  internals.issuePtyHandle(pty)
  const [handle] = [...internals.handles.keys()]
  const send = (prompt: string, options: PromptOptions) =>
    runtime.sendTerminalAgentPrompt(handle, prompt, options)
  const feed = async (chunk: string) => {
    runtime.onPtyData('pty-1', chunk, Date.now())
    await internals.headlessTerminals.get('pty-1')?.writeChain
  }
  return { runtime, handle, send, writes, acknowledged, feed }
}

it('fails the send when the daemon refuses the acknowledged write, so no delivery is claimed', async () => {
  // The old bug: a fire-and-forget write returns true, Enter is "confirmed" and the mail is marked offered.
  const ctx = await createMailRuntime({
    writeAcknowledged: async () => writeRefused('provider_refused_write')
  })
  try {
    await expect(
      ctx.send('Protected message from Alfredo: act on it.', MAIL_OPTIONS)
    ).rejects.toThrow('terminal_not_writable')
    // The refused write never fell back to the fire-and-forget path.
    expect(ctx.writes).toEqual([])
    expect(ctx.acknowledged).toHaveLength(1)
  } finally {
    await ctx.runtime.onPtyExit('pty-1', 0)
  }
})

it('threads the expected binding incarnation into the daemon-side write fence', async () => {
  const ctx = await createMailRuntime({
    // The daemon answers only for the incarnation the dispatch fenced; a replaced session refuses.
    writeAcknowledged: (_ptyId, _data, _inputKind, options) =>
      options?.expectedIncarnationId === 'inc-1'
        ? WRITE_ACCEPTED
        : writeRefused('provider_refused_write')
  })
  try {
    const sent = await ctx.send('Protected message from Alfredo: act on it.', {
      ...MAIL_OPTIONS,
      expectedBinding: { ptyId: 'pty-1', processIncarnation: 'inc-1' }
    })
    expect(sent.accepted).toBe(true)
    // Every chunk (body and Enter) carries the fence.
    expect(ctx.acknowledged.every((w) => w.expectedIncarnationId === 'inc-1')).toBe(true)
  } finally {
    await ctx.runtime.onPtyExit('pty-1', 0)
  }
})

it('withholds the Enter when a dialog opens after the paste, leaving exactly one paste landed', async () => {
  let dialog = true
  const ctx = await createMailRuntime({
    writeAcknowledged: () => WRITE_ACCEPTED,
    onPaste: (feed) => {
      if (dialog) {
        queueMicrotask(() => feed(DIALOG))
      }
    }
  })
  const prompt = 'Protected message from Alfredo: act on it.'
  const options: PromptOptions = {
    ...MAIL_OPTIONS,
    expectedBinding: { ptyId: 'pty-1', processIncarnation: 'inc-1' }
  }
  try {
    const withheld = await ctx.send(prompt, options)
    expect(withheld.prompt?.submit).toMatchObject({ withheldFor: 'agent-interactive-prompt' })
    // Exactly one paste landed; the dialog swallowed the Enter.
    expect(ctx.acknowledged.filter((w) => w.data.includes(prompt))).toHaveLength(1)
    expect(ctx.acknowledged.some((w) => w.data === '\r')).toBe(false)
    expect(ctx.writes).toEqual([])
  } finally {
    await ctx.runtime.onPtyExit('pty-1', 0)
  }
})

it('refuses with zero bytes when a dialog is already open before the paste, then delivers once it clears', async () => {
  const ctx = await createMailRuntime({ writeAcknowledged: () => WRITE_ACCEPTED })
  const prompt = 'Protected message from Alfredo: act on it.'
  const options: PromptOptions = {
    ...MAIL_OPTIONS,
    expectedBinding: { ptyId: 'pty-1', processIncarnation: 'inc-1' }
  }
  try {
    // The dialog predates the send: the paste must never land, let alone an Enter.
    await ctx.feed(DIALOG)
    await expect(ctx.send(prompt, options)).rejects.toThrow('agent_prompt_blocked')
    expect(ctx.acknowledged).toHaveLength(0)
    expect(ctx.writes).toEqual([])

    // The dialog clears; the clean retry pastes exactly once and submits.
    await ctx.feed(`\x1b[2J\x1b[H${AGY_IDLE_COMPOSER}`)
    const submitted = await ctx.send(prompt, options)
    expect(submitted.prompt?.submit).toMatchObject({ enteredAt: expect.any(Number) })
    expect(ctx.acknowledged.filter((w) => w.data.includes(prompt))).toHaveLength(1)
    expect(ctx.acknowledged.filter((w) => w.data === '\r')).toHaveLength(1)
    expect(ctx.writes).toEqual([])
  } finally {
    await ctx.runtime.onPtyExit('pty-1', 0)
  }
})
