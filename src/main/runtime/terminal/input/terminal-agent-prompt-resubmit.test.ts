import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HeadlessEmulator } from '../../../daemon/emulation/headless-emulator'
import {
  AGENT_PROMPT_SUBMIT,
  buildAgentPromptPasteBytes
} from '../../../../shared/agent-launch/startup/agent-prompt-injection'
import {
  WRITE_ACCEPTED,
  writeRefused
} from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import { OrcaRuntimeService } from '../../orca-runtime'
import type { RuntimeHeadlessTerminal } from '../records/runtime-terminal-state-records'
import type { AgentPromptActivity } from './agent-prompt-submission-verification'
import type { RuntimeAgentPromptWriteOptions } from './agent-prompt-write-options'

const PTY_ID = 'pty_resubmit'
const HANDLE = 'term_resubmit'
const PROMPT =
  'You are a worker started by Orca, the multi-agent IDE you are running in. Get your task from Orca by running `orca orchestration brief --dispatch ctx_7a1e3c9b4d2f`, then follow it.'

class ResubmitTestRuntime extends OrcaRuntimeService {
  draftReads: (string | undefined)[] = []
  renderGateCalls: { pasteIngestMs: number; prompt: string | undefined }[] = []
  hostPlatform: NodeJS.Platform = 'win32'
  /** Fires while the loop's async wait-screen read is in flight. */
  onWaitScreenRead?: () => void
  /** The synchronous in-memory grid the zero-await pre-Enter gate reads; null when absent. */
  screenModel: RuntimeHeadlessTerminal | null = null

  protected override getPtyWriteHostPlatform(): NodeJS.Platform {
    return this.hostPlatform
  }

  protected override async readCurrentTerminalWaitScreen() {
    const screen = {
      lines: [] as string[],
      waitText: '',
      draft: this.draftReads.shift(),
      isAlternateScreen: false,
      sequence: 0,
      generation: 1
    }
    this.onWaitScreenRead?.()
    return screen
  }

  protected override readWholeScreenModel(): RuntimeHeadlessTerminal | null {
    return this.screenModel
  }

  protected override createAgentPromptRenderGate(
    _ptyId: string,
    pasteIngestMs: number,
    prompt?: string
  ) {
    this.renderGateCalls.push({ pasteIngestMs, prompt })
    return {
      arm: () => undefined,
      wait: async () => 'draft' as const,
      dispose: () => undefined
    }
  }

  setupAgentPty(agent: 'codex' | 'antigravity'): void {
    this.registerPty(PTY_ID, 'repo_1::C:\\Users\\alice\\repo', null, {
      tabId: 'tab_1',
      leafId: '11111111-1111-4111-8111-111111111111',
      terminalHandle: HANDLE,
      launchedAgent: agent,
      freshSpawn: true
    })
    const pty = this.ptysById.get(PTY_ID)
    if (pty) {
      pty.launchAgent = agent
      pty.foregroundAgent = agent
    }
  }

  setPtyIncarnation(incarnationId: string): void {
    const pty = this.ptysById.get(PTY_ID)
    if (pty) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the record field is readonly only to outside writers.
      ;(pty as { incarnationId: string | null }).incarnationId = incarnationId
    }
  }

  runResubmit(
    generation: number,
    options: RuntimeAgentPromptWriteOptions,
    held: {
      baseline: AgentPromptActivity
      readActivity: () => AgentPromptActivity
      prompt: string
      heldBudgetMs: number
    }
  ): Promise<number> {
    return this.resubmitHeldAgentPromptForSend(PTY_ID, generation, options, held)
  }

  runWriteTerminalAgentPrompt(
    generation: number,
    pastePayload: string,
    options: RuntimeAgentPromptWriteOptions
  ) {
    return this.writeTerminalAgentPrompt(HANDLE, PTY_ID, generation, pastePayload, options)
  }
}

/** A caught-up codex composer grid holding `prompt`: the state the zero-await pre-Enter gate reads. */
async function codexComposerModel(prompt: string): Promise<RuntimeHeadlessTerminal> {
  const emulator = new HeadlessEmulator({ cols: 200, rows: 8 })
  await emulator.write(
    `\x1b[2J\x1b[1;1H\x1b[1m\u203A\x1b[22m ${prompt}\x1b[2;1Hgpt-5.4 \u00B7 high Fast\x1b[1;${prompt.length + 3}H`
  )
  return {
    emulator,
    outputSequence: 0,
    writeChain: Promise.resolve()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the gate reads only emulator, outputSequence and the reflow/sync fields, all defaulted here.
  } as unknown as RuntimeHeadlessTerminal
}

describe('resubmitHeldAgentPrompt single-miss resilience and renderGate ordering', () => {
  const stagedFiles: string[] = []

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    while (stagedFiles.length > 0) {
      const file = stagedFiles.pop()
      if (file) {
        await rm(file, { force: true }).catch(() => undefined)
      }
    }
  })

  it('requires two consecutive gone reads after a gated retry so one repaint miss does not exit early', async () => {
    vi.useFakeTimers()
    const runtime = new ResubmitTestRuntime(null)
    const writes: string[] = []
    runtime.setPtyController({
      write: (_ptyId, data) => {
        writes.push(data)
        return true
      },
      kill: vi.fn(),
      getForegroundProcess: async () => null
    })
    runtime.setupAgentPty('codex')
    // The zero-await gate now fails closed without a live grid, so the loop needs a real composer.
    runtime.screenModel = await codexComposerModel(PROMPT)

    // Sequence of readHeldPromptDraft reads (one per loop iteration; the screen re-read that
    // used to follow the admission hook is gone, replaced by the synchronous pre-Enter gate):
    // Retry 1: holds => writes Enter #1 (gatedResubmits = 1)
    // Check 2: undefined (single transient repaint miss!) => must NOT exit (consecutiveGoneReads = 1)
    // Check 3: holds => resets counter, writes Enter #2 (gatedResubmits = 2)
    // Check 4: undefined (miss #1) -> Check 5: undefined (miss #2) => exits cleanly with resubmits = 2!
    runtime.draftReads = [PROMPT, undefined, PROMPT, undefined, undefined]

    const baseline: AgentPromptActivity = {
      generation: 1,
      permissionSequence: 0,
      workingSequence: 0,
      explicitWorkingStartedAt: null,
      outputSequence: 0,
      status: 'idle'
    }
    const resubmitPromise = runtime.runResubmit(
      1,
      { inputKind: 'orchestration' },
      {
        baseline,
        readActivity: () => baseline,
        prompt: PROMPT,
        heldBudgetMs: 12_000
      }
    )

    await vi.advanceTimersByTimeAsync(15_000)
    const resubmits = await resubmitPromise

    expect(resubmits).toBe(2)
    expect(writes).toEqual([AGENT_PROMPT_SUBMIT, AGENT_PROMPT_SUBMIT])
    expect(runtime.draftReads).toHaveLength(0)
  })

  it('sends a fenced retry Enter through the acknowledged write and stops when the daemon refuses', async () => {
    vi.useFakeTimers()
    const runtime = new ResubmitTestRuntime(null)
    const plainWrites: string[] = []
    const acknowledged: { data: string; expectedIncarnationId?: string }[] = []
    runtime.setPtyController({
      write: (_ptyId, data) => {
        plainWrites.push(data)
        return true
      },
      writeAcknowledged: (_ptyId, data, _inputKind, options) => {
        acknowledged.push({ data, expectedIncarnationId: options?.expectedIncarnationId })
        return writeRefused('provider_refused_write')
      },
      kill: vi.fn(),
      getForegroundProcess: async () => null
    })
    runtime.setupAgentPty('codex')
    runtime.setPtyIncarnation('inc-r')
    // The zero-await gate now fails closed without a live grid, so the loop needs a real composer.
    runtime.screenModel = await codexComposerModel(PROMPT)

    // The composer still holds the prompt on the loop's single screen read, so one gated retry
    // attempts Enter through the acknowledged write.
    runtime.draftReads = [PROMPT]

    const baseline: AgentPromptActivity = {
      generation: 1,
      permissionSequence: 0,
      workingSequence: 0,
      explicitWorkingStartedAt: null,
      outputSequence: 0,
      status: 'idle'
    }
    const resubmitPromise = runtime.runResubmit(
      1,
      {
        inputKind: 'orchestration',
        acknowledgeWrite: true,
        expectedBinding: { ptyId: PTY_ID, processIncarnation: 'inc-r' }
      },
      {
        baseline,
        readActivity: () => baseline,
        prompt: PROMPT,
        heldBudgetMs: 12_000
      }
    )

    await vi.advanceTimersByTimeAsync(15_000)
    const resubmits = await resubmitPromise

    // The daemon refused the fenced retry: it stops immediately instead of a blind plain write.
    expect(resubmits).toBe(0)
    expect(acknowledged).toEqual([{ data: AGENT_PROMPT_SUBMIT, expectedIncarnationId: 'inc-r' }])
    expect(plainWrites).toEqual([])
    expect(runtime.draftReads).toHaveLength(0)
  })

  it('revoking project admission during the resubmit screen read prevents every retry Enter', async () => {
    vi.useFakeTimers()
    const runtime = new ResubmitTestRuntime(null)
    const writes: string[] = []
    runtime.setPtyController({
      write: (_ptyId, data) => {
        writes.push(data)
        return true
      },
      kill: vi.fn(),
      getForegroundProcess: async () => null
    })
    runtime.setupAgentPty('codex')

    // The revocation lands while the loop's own async screen read is in flight; the admission
    // hook that follows is the last async gate before Enter, so it must refuse the revoked send.
    let admitted = true
    runtime.onWaitScreenRead = () => {
      admitted = false
    }
    runtime.draftReads = [PROMPT]

    const baseline: AgentPromptActivity = {
      generation: 1,
      permissionSequence: 0,
      workingSequence: 0,
      explicitWorkingStartedAt: null,
      outputSequence: 0,
      status: 'idle'
    }
    const resubmitPromise = runtime.runResubmit(
      1,
      {
        inputKind: 'orchestration',
        beforeWrite: () => {
          if (!admitted) {
            throw new Error('project admission revoked')
          }
        },
        // Recipient-only recheck: the async admission state is invisible to it.
        recheckBeforeWrite: () => undefined
      },
      {
        baseline,
        readActivity: () => baseline,
        prompt: PROMPT,
        heldBudgetMs: 12_000
      }
    )

    await vi.advanceTimersByTimeAsync(15_000)
    const resubmits = await resubmitPromise

    // The admission hook caught the revocation the read window let in: zero retry Enters.
    expect(resubmits).toBe(0)
    expect(writes).toEqual([])
  })

  it('an acknowledged fresh-Codex retry Enter is gated on the live screen, so a dialog under the admission hook is never answered', async () => {
    vi.useFakeTimers()
    const runtime = new ResubmitTestRuntime(null)
    const writes: string[] = []
    const acknowledged: string[] = []
    runtime.setPtyController({
      write: (_ptyId, data) => {
        writes.push(data)
        return true
      },
      writeAcknowledged: (_ptyId, data) => {
        acknowledged.push(data)
        return WRITE_ACCEPTED
      },
      kill: vi.fn(),
      getForegroundProcess: async () => null
    })
    runtime.setupAgentPty('codex')

    // A real caught-up grid the zero-await pre-Enter gate reads synchronously: the composer holds
    // the prompt, then the admission hook's await repaints it into a non-permission dialog.
    const emulator = new HeadlessEmulator({ cols: 200, rows: 8 })
    await emulator.write(
      `\x1b[2J\x1b[1;1H\x1b[1m\u203A\x1b[22m ${PROMPT}\x1b[2;1Hgpt-5.4 \u00B7 high Fast\x1b[1;${PROMPT.length + 3}H`
    )
    runtime.screenModel = {
      emulator,
      outputSequence: 0,
      writeChain: Promise.resolve()
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the gate reads only emulator, outputSequence and the reflow/sync fields, all defaulted here.
    } as unknown as RuntimeHeadlessTerminal
    const dialog = 'Codex needs your choice: Do you trust this workspace?\r\n  1. Yes, allow  2. No'
    const beforeWrite = async (): Promise<void> => {
      await emulator.write(`\x1b[2J\x1b[1;1H${dialog}`)
    }
    // The wait-screen reads keep reporting the held draft: only the synchronous gate may stop Enter.
    runtime.draftReads = [PROMPT, PROMPT, PROMPT]

    const baseline: AgentPromptActivity = {
      generation: 1,
      permissionSequence: 0,
      workingSequence: 0,
      explicitWorkingStartedAt: null,
      outputSequence: 0,
      status: 'idle'
    }
    const resubmitPromise = runtime.runResubmit(
      1,
      {
        inputKind: 'launch',
        composerReady: true,
        acknowledgeWrite: true,
        beforeWrite
      },
      {
        baseline,
        readActivity: () => baseline,
        prompt: PROMPT,
        heldBudgetMs: 12_000
      }
    )

    await vi.advanceTimersByTimeAsync(15_000)
    const resubmits = await resubmitPromise

    // Old behavior: a blind retry Enter answered the dialog with zero screen reads. The fixed
    // order runs the screen read before the hook and judges the post-hook grid synchronously.
    expect(resubmits).toBe(0)
    expect(writes).toEqual([])
    expect(acknowledged).toEqual([])
  })

  it('a screen model that vanishes under the admission hook stops every retry Enter', async () => {
    vi.useFakeTimers()
    const runtime = new ResubmitTestRuntime(null)
    const writes: string[] = []
    const acknowledged: string[] = []
    runtime.setPtyController({
      write: (_ptyId, data) => {
        writes.push(data)
        return true
      },
      writeAcknowledged: (_ptyId, data) => {
        acknowledged.push(data)
        return WRITE_ACCEPTED
      },
      kill: vi.fn(),
      getForegroundProcess: async () => null
    })
    runtime.setupAgentPty('codex')
    runtime.screenModel = await codexComposerModel(PROMPT)

    // The hook's await is exactly where a data-gap clear (notePtyDataGap) can drop the in-memory
    // grid: the gate that follows must read the missing model as unreadable, never as a
    // dialog-free composer an Enter may answer. Old behavior wrote the retry Enter blind.
    const beforeWrite = async (): Promise<void> => {
      runtime.screenModel = null
    }
    // The wait-screen reads keep reporting the held draft: only the synchronous gate may stop Enter.
    runtime.draftReads = [PROMPT, PROMPT, PROMPT]

    const baseline: AgentPromptActivity = {
      generation: 1,
      permissionSequence: 0,
      workingSequence: 0,
      explicitWorkingStartedAt: null,
      outputSequence: 0,
      status: 'idle'
    }
    const resubmitPromise = runtime.runResubmit(
      1,
      {
        inputKind: 'launch',
        composerReady: true,
        acknowledgeWrite: true,
        beforeWrite
      },
      {
        baseline,
        readActivity: () => baseline,
        prompt: PROMPT,
        heldBudgetMs: 12_000
      }
    )

    await vi.advanceTimersByTimeAsync(15_000)
    const resubmits = await resubmitPromise

    expect(resubmits).toBe(0)
    expect(writes).toEqual([])
    expect(acknowledged).toEqual([])
  })

  it('the plain retry Enter write runs synchronously after the final check with zero microtask yields', async () => {
    vi.useFakeTimers()
    const runtime = new ResubmitTestRuntime(null)
    const order: string[] = []
    const acknowledged: string[] = []
    runtime.setPtyController({
      write: (_ptyId, data) => {
        order.push(data === AGENT_PROMPT_SUBMIT ? 'write-enter' : 'write-other')
        return true
      },
      writeAcknowledged: (_ptyId, data) => {
        acknowledged.push(data)
        return WRITE_ACCEPTED
      },
      kill: vi.fn(),
      getForegroundProcess: async () => null
    })
    runtime.setupAgentPty('codex')
    runtime.screenModel = await codexComposerModel(PROMPT)

    runtime.draftReads = [PROMPT, PROMPT, PROMPT]

    const baseline: AgentPromptActivity = {
      generation: 1,
      permissionSequence: 0,
      workingSequence: 0,
      explicitWorkingStartedAt: null,
      outputSequence: 0,
      status: 'idle'
    }
    const resubmitPromise = runtime.runResubmit(
      1,
      {
        // The startup-brief shape: withheld on dialog but never acknowledged, so the retry Enter
        // rides the plain write path this test proves synchronous.
        inputKind: 'orchestration',
        withholdSubmitOnDialog: true,
        recheckBeforeWrite: () => {
          order.push('recheck')
          // Any await between the final check and the write dispatch lets this microtask win.
          void Promise.resolve().then(() => order.push('microtask-yield'))
        }
      },
      {
        baseline,
        readActivity: () => baseline,
        prompt: PROMPT,
        heldBudgetMs: 12_000
      }
    )

    await vi.advanceTimersByTimeAsync(15_000)
    const resubmits = await resubmitPromise

    expect(resubmits).toBeGreaterThan(0)
    // The plain path dispatched every retry Enter itself, never the acknowledged write.
    expect(acknowledged).toEqual([])
    expect(order.filter((entry) => entry === 'write-enter')).toHaveLength(resubmits)
    // The first Enter dispatch beat the microtask the final synchronous check queued: zero
    // microtask yields between recheckBeforeWrite and the write. Old behavior awaited the
    // async settlement helper even for null settlements and yielded here first.
    expect(order.slice(0, 3)).toEqual(['recheck', 'write-enter', 'microtask-yield'])
  })

  it('creates renderGate after Windows Antigravity prompt-file offload using the rewritten short pointer', async () => {
    const runtime = new ResubmitTestRuntime(null)
    const written: string[] = []
    runtime.setPtyController({
      write: (_ptyId, data) => {
        written.push(data)
        return true
      },
      kill: vi.fn(),
      getForegroundProcess: async () => null
    })
    runtime.setupAgentPty('antigravity')

    const largeDesktopPrompt = 'A'.repeat(4_500)
    const rawPaste = buildAgentPromptPasteBytes(largeDesktopPrompt)

    await runtime.runWriteTerminalAgentPrompt(1, rawPaste, {
      inputKind: 'driving',
      promptForSchedule: largeDesktopPrompt,
      acceptQueued: true,
      requestId: 'req_agy_offload',
      observationTimeoutMs: 0
    })

    // Track the staged prompt file for cleanup.
    const pathMatch = written[0]?.match(/"([^"]+prompt-[^"]+\.md)"/)
    if (pathMatch?.[1]) {
      stagedFiles.push(pathMatch[1])
    }

    expect(runtime.renderGateCalls).toHaveLength(1)
    // renderGate must see the rewritten short pointer, not the original 4,500-char prompt.
    expect(runtime.renderGateCalls[0].prompt).not.toBe(largeDesktopPrompt)
    expect(runtime.renderGateCalls[0].prompt?.length).toBeLessThan(300)
    expect(runtime.renderGateCalls[0].pasteIngestMs).toBeLessThan(20)
  })
})
