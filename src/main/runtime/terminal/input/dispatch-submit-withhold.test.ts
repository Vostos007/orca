import { expect, it } from 'vitest'
import { OrcaRuntimeService } from '../../orca-runtime'
import { sendRestartContinuePrompt } from '../../construction/orca-runtime-terminal-worker-restart-resume'

const COMPOSER = '\x1b[?2004h\x1b[?1049h› Ask Codex to do anything\r\n'
// Codex's hooks review, opening over a brief that was already pasted.
const DIALOG =
  '\x1b[2J\x1b[HCodex found new hooks in this project.\r\n› 1. Trust and run them\r\n  2. Skip\r\nPress enter to continue\r\n\x1b[?25h'

// Codex turns on any-motion mouse tracking, so a hover over its pane sends this as the user's input.
const HOVER_REPORT = '\x1b[<35;40;12M'

it.each([
  { prompt: 'brief', dialog: false, input: null, enter: true },
  { prompt: 'brief', dialog: true, input: null, enter: false },
  { prompt: 'brief', dialog: false, input: HOVER_REPORT, enter: true },
  { prompt: 'brief', dialog: false, input: 'x', enter: false },
  { prompt: 'restart continue', dialog: false, input: null, enter: true },
  { prompt: 'restart continue', dialog: true, input: null, enter: false }
])(
  'a worker $prompt presses Enter only into its own composer (dialog=$dialog, input=$input)',
  async ({ prompt, dialog, input, enter }) => {
    const runtime = new OrcaRuntimeService()
    const writes: string[] = []
    let seq = 1
    runtime.setPtyController({
      write: (_ptyId: string, data: string) => {
        writes.push(data)
        if (data.startsWith('\x1b[200~')) {
          if (dialog) {
            queueMicrotask(() => runtime.onPtyData('pty-1', DIALOG, ++seq))
          }
          if (input !== null) {
            // Right after the write dispatches (before ACK resolves), so competing input lands in-flight.
            queueMicrotask(() => runtime.terminalRunFacts.recordInput('pty-1', 'driving', input))
          }
        }
        return true
      },
      kill: () => true,
      getForegroundProcess: async () => 'codex',
      getSize: () => ({ cols: 100, rows: 30 })
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the protected registration a spawned worker terminal goes through; no public seam exists.
    const internals = runtime as unknown as {
      registerPty: (ptyId: string, worktreeId: string) => void
      issuePtyHandle: (pty: unknown) => void
      ptysById: Map<string, unknown>
      handles: Map<string, unknown>
    }
    internals.registerPty('pty-1', 'wt-1')
    runtime.onPtyData('pty-1', COMPOSER, seq)
    internals.issuePtyHandle(internals.ptysById.get('pty-1'))
    const [handle] = internals.handles.keys()
    try {
      const hold = dialog ? 'agent-interactive-prompt' : 'terminal-input'
      if (prompt === 'restart continue') {
        const sent = await sendRestartContinuePrompt(
          runtime,
          handle,
          'Continue.',
          'd-1:restart-continue'
        )
        expect(writes.includes('\r')).toBe(enter)
        expect(sent).toEqual(enter ? true : { withheldFor: hold })
        return
      }
      const sent = await runtime.sendTerminalAgentPrompt(
        handle,
        'Carry out the task. '.repeat(100),
        {
          inputKind: 'orchestration',
          acceptQueued: true,
          observationTimeoutMs: 0,
          requestId: 'req-1',
          withholdSubmitOnDialog: true
        }
      )
      expect(writes.includes('\r')).toBe(enter)
      expect(sent.prompt?.submit).toMatchObject(
        enter ? { enteredAt: expect.any(Number) } : { withheldFor: hold }
      )
    } finally {
      await runtime.onPtyExit('pty-1', 0)
    }
  }
)

function setupCodexWorkerPty(onWrite: (data: string) => boolean) {
  const runtime = new OrcaRuntimeService()
  runtime.setPtyController({
    write: (_ptyId: string, data: string) => onWrite(data),
    kill: () => true,
    getForegroundProcess: async () => 'codex',
    getSize: () => ({ cols: 100, rows: 30 })
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the protected registration a spawned worker terminal goes through; no public seam exists.
  const internals = runtime as unknown as {
    registerPty: (ptyId: string, worktreeId: string) => void
    issuePtyHandle: (pty: unknown) => void
    ptysById: Map<string, unknown>
    handles: Map<string, unknown>
  }
  internals.registerPty('pty-1', 'wt-1')
  runtime.onPtyData('pty-1', COMPOSER, 1)
  internals.issuePtyHandle(internals.ptysById.get('pty-1'))
  const [handle] = internals.handles.keys()
  return { runtime, handle }
}

it('withholds the first Enter when the screen model vanishes under the pre-Enter admission hook', async () => {
  const writes: string[] = []
  let beforeWriteCalls = 0
  const { runtime, handle } = setupCodexWorkerPty((data) => {
    writes.push(data)
    return true
  })
  try {
    const sent = await runtime.sendTerminalAgentPrompt(handle, 'Carry out the task. '.repeat(100), {
      inputKind: 'orchestration',
      acceptQueued: true,
      observationTimeoutMs: 0,
      requestId: 'req-vanished-model',
      withholdSubmitOnDialog: true,
      beforeWrite: () => {
        beforeWriteCalls += 1
        if (beforeWriteCalls === 2) {
          // A stream break (data-gap clear) drops the in-memory grid right where the pre-Enter
          // hook awaits: the unknown screen must hold Enter, not send it blind into a dialog.
          runtime.notePtyDataGap('pty-1')
        }
      }
    })
    // The paste landed; the first Enter never left, and the receipt reports the hold.
    expect(writes.some((data) => data.includes('Carry out the task.'))).toBe(true)
    expect(writes.includes('\r')).toBe(false)
    expect(sent.prompt?.submit).toMatchObject({ withheldFor: 'agent-interactive-prompt' })
  } finally {
    await runtime.onPtyExit('pty-1', 0)
  }
})

it('writes the plain first Enter synchronously after the final check, with zero microtask yields', async () => {
  const order: string[] = []
  const { runtime, handle } = setupCodexWorkerPty((data) => {
    order.push(data === '\r' ? 'write-enter' : 'write-body')
    return true
  })
  try {
    const sent = await runtime.sendTerminalAgentPrompt(handle, 'Carry out the task. '.repeat(100), {
      inputKind: 'orchestration',
      acceptQueued: true,
      observationTimeoutMs: 0,
      requestId: 'req-plain-sync',
      withholdSubmitOnDialog: true,
      recheckBeforeWrite: () => {
        order.push('recheck')
        // Any await between the final check and the write dispatch lets this microtask win.
        void Promise.resolve().then(() => order.push('microtask-yield'))
      }
    })
    expect(sent.prompt?.submit).toMatchObject({ enteredAt: expect.any(Number) })
    const enterIndex = order.indexOf('write-enter')
    expect(enterIndex).toBeGreaterThan(0)
    // The final synchronous check and the Enter write share one tick; the microtask the check
    // queued ran only after the write dispatched. Old behavior awaited the settlement helper
    // even for a null settlement and yielded here first, letting state go stale before Enter.
    expect(order[enterIndex - 1]).toBe('recheck')
    expect(order[enterIndex + 1]).toBe('microtask-yield')
  } finally {
    await runtime.onPtyExit('pty-1', 0)
  }
})

it('does not treat an orchestration paste write itself as competing user input that blocks Enter', async () => {
  const writes: string[] = []
  let runtimeRef: OrcaRuntimeService | null = null
  const { runtime, handle } = setupCodexWorkerPty((data) => {
    writes.push(data)
    // Real PTY write-operations records orchestration writes synchronously with their inputKind.
    runtimeRef?.terminalRunFacts.recordInput('pty-1', 'orchestration', data)
    return true
  })
  runtimeRef = runtime
  try {
    const sent = await runtime.sendTerminalAgentPrompt(handle, 'Carry out the task. '.repeat(100), {
      inputKind: 'orchestration',
      acceptQueued: true,
      observationTimeoutMs: 0,
      requestId: 'req-orchestration-self-paste',
      withholdSubmitOnDialog: true
    })
    expect(writes.includes('\r')).toBe(true)
    expect(sent.prompt?.submit).toMatchObject({ enteredAt: expect.any(Number) })
  } finally {
    await runtime.onPtyExit('pty-1', 0)
  }
})

it('withholds the first Enter when the local screen model lags behind newer PTY bytes', async () => {
  const writes: string[] = []
  const { runtime, handle } = setupCodexWorkerPty((data) => {
    writes.push(data)
    return true
  })
  try {
    let beforeWriteCalls = 0
    const sent = await runtime.sendTerminalAgentPrompt(handle, 'Carry out the task. '.repeat(100), {
      inputKind: 'orchestration',
      acceptQueued: true,
      observationTimeoutMs: 0,
      requestId: 'req-lagging-screen',
      withholdSubmitOnDialog: true,
      beforeWrite: () => {
        beforeWriteCalls += 1
        if (beforeWriteCalls === 2) {
          // Newer PTY bytes arrived than the emulator has applied (outputSequence < receivedSeq).
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: private output sequence bump simulates unapplied PTY bytes.
          const internals = runtime as unknown as {
            getPtyOutputSequence: (ptyId: string) => number
          }
          const orig = internals.getPtyOutputSequence.bind(runtime)
          internals.getPtyOutputSequence = (id: string) => orig(id) + 1
        }
      }
    })
    expect(writes.some((data) => data.includes('Carry out the task.'))).toBe(true)
    expect(writes.includes('\r')).toBe(false)
    expect(sent.prompt?.submit).toMatchObject({ withheldFor: 'agent-interactive-prompt' })
  } finally {
    await runtime.onPtyExit('pty-1', 0)
  }
})

it('blocks body paste when the screen lags behind newer PTY bytes during the first beforeWrite hook', async () => {
  const writes: string[] = []
  const { runtime, handle } = setupCodexWorkerPty((data) => {
    writes.push(data)
    return true
  })
  try {
    await expect(
      runtime.sendTerminalAgentPrompt(handle, 'Protected body', {
        inputKind: 'orchestration',
        acceptQueued: true,
        observationTimeoutMs: 0,
        requestId: 'req-pre-body-lag',
        acknowledgeWrite: true,
        withholdSubmitOnDialog: true,
        beforeWrite: () => {
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: private output sequence bump simulates unapplied PTY bytes during the pre-body hook.
          const internals = runtime as unknown as {
            getPtyOutputSequence: (ptyId: string) => number
          }
          const orig = internals.getPtyOutputSequence.bind(runtime)
          internals.getPtyOutputSequence = (id: string) => orig(id) + 1
        }
      })
    ).rejects.toThrow('agent_prompt_blocked')
    expect(writes).toEqual([])
  } finally {
    await runtime.onPtyExit('pty-1', 0)
  }
})
