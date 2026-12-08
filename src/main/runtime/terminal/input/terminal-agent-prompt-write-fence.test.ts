import { expect, it } from 'vitest'
import { OrcaRuntimeService } from '../../orca-runtime'
import { AGENT_PROMPT_BRACKETED_PASTE_END } from '../../../../shared/agent-launch/startup/agent-prompt-injection'
import { TerminalInputPausedError } from './terminal-input-admission'
import type { RuntimeTerminalDriverState } from '../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import {
  WRITE_ACCEPTED,
  writeRefused,
  writeUnverifiable
} from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'

const RULE = '─'.repeat(80)
const AGY_IDLE_COMPOSER = `${RULE}\r\n>\r\n${RULE}\r\n? for shortcuts  Gemini 4 Neon · high\r\n`
const AGY_PROMPT = 'Protected message from Alfredo: act on it.'
const AGY_BINDING = { ptyId: 'pty-agy', processIncarnation: 'inc-agy' }

type PromptOptions = Parameters<OrcaRuntimeService['sendTerminalAgentPrompt']>[2]

type AcknowledgedWrite = NonNullable<
  NonNullable<
    Parameters<typeof OrcaRuntimeService.prototype.setPtyController>[0]
  >['writeAcknowledged']
>

type RuntimeInternals = {
  registerPty: (ptyId: string, worktreeId: string) => void
  issuePtyHandle: (pty: unknown) => void
  ptysById: Map<string, { launchAgent?: string; incarnationId?: string | null }>
  handles: Map<string, unknown>
  headlessTerminals: Map<string, { writeChain: Promise<void> }>
  readCurrentTerminalWaitScreen: (ptyId: string) => Promise<unknown>
  readWholeScreenModel: (ptyId: string) => unknown
  recordAgentPromptPermissionObservation: (ptyId: string) => void
}

async function createAgyRuntime(writeAcknowledged: AcknowledgedWrite) {
  const runtime = new OrcaRuntimeService()
  const writes: string[] = []
  const acknowledged: { data: string; expectedIncarnationId?: string }[] = []
  runtime.setPtyController({
    write: (_ptyId: string, data: string) => {
      writes.push(data)
      return true
    },
    writeAcknowledged: (ptyId, data, inputKind, options) => {
      acknowledged.push({ data, expectedIncarnationId: options?.expectedIncarnationId })
      return writeAcknowledged(ptyId, data, inputKind, options)
    },
    kill: () => true,
    getForegroundProcess: async () => 'agy',
    getSize: () => ({ cols: 100, rows: 30 })
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the protected registration a spawned worker terminal goes through; no public seam exists.
  const internals = runtime as unknown as RuntimeInternals
  internals.registerPty('pty-agy', 'wt-agy')
  runtime.onPtyData('pty-agy', AGY_IDLE_COMPOSER, 1)
  const pty = internals.ptysById.get('pty-agy')!
  pty.launchAgent = 'antigravity'
  pty.incarnationId = 'inc-agy'
  internals.issuePtyHandle(pty)
  const [handle] = [...internals.handles.keys()]
  return {
    runtime,
    internals,
    handle,
    writes,
    acknowledged,
    send: (options: PromptOptions) => runtime.sendTerminalAgentPrompt(handle, AGY_PROMPT, options)
  }
}

/** Intercepts a caught-up screen read, running `duringRead` while it is in flight; `skip`
 *  selects which read after arming fires (0 = the next one). */
function interceptNextRead(internals: RuntimeInternals, duringRead: () => void, skip = 0): void {
  const original = internals.readCurrentTerminalWaitScreen.bind(internals)
  let seen = 0
  let fired = false
  internals.readCurrentTerminalWaitScreen = async (ptyId: string) => {
    const result = original(ptyId)
    if (!fired) {
      seen += 1
      if (seen > skip) {
        fired = true
        duringRead()
      }
    }
    return await result
  }
}

const AGY_MAIL_OPTIONS: PromptOptions = {
  inputKind: 'driving',
  acceptQueued: true,
  observationTimeoutMs: 0,
  requestId: 'req-fence',
  acknowledgeWrite: true,
  withholdSubmitOnDialog: true,
  expectedBinding: AGY_BINDING
}

it('writes zero body bytes when the fenced recipient is revoked under the admission await', async () => {
  const ctx = await createAgyRuntime(() => WRITE_ACCEPTED)
  try {
    let recipientValid = true
    const refuseIfRevoked = (): void => {
      if (!recipientValid) {
        throw new Error('fenced target changed')
      }
    }
    let marked = 0
    await expect(
      ctx.send({
        ...AGY_MAIL_OPTIONS,
        // The hook's own checks pass; the revocation lands under its await, before any recheck.
        beforeWrite: async () => {
          refuseIfRevoked()
          setTimeout(() => {
            recipientValid = false
          }, 0)
          await new Promise((resolve) => setTimeout(resolve, 10))
        },
        recheckBeforeWrite: refuseIfRevoked,
        onBeforeFirstWrite: () => {
          marked += 1
        }
      })
    ).rejects.toThrow('fenced target changed')
    // Nothing reached the PTY and no write-ahead mark was recorded for a zero-byte refusal.
    expect(ctx.acknowledged).toHaveLength(0)
    expect(ctx.writes).toEqual([])
    expect(marked).toBe(0)
  } finally {
    await ctx.runtime.onPtyExit('pty-agy', 0)
  }
})

it('refuses the paste with zero bytes when the pre-write dialog screen stays unreadable', async () => {
  const ctx = await createAgyRuntime(() => WRITE_ACCEPTED)
  try {
    // Every caught-up screen read fails: an unknown screen must not read as "no dialog".
    ctx.internals.readCurrentTerminalWaitScreen = async () => null
    await expect(ctx.send(AGY_MAIL_OPTIONS)).rejects.toThrow('agent_prompt_blocked')
    expect(ctx.acknowledged).toHaveLength(0)
    expect(ctx.writes).toEqual([])
  } finally {
    await ctx.runtime.onPtyExit('pty-agy', 0)
  }
})

it('refuses the paste with zero bytes when no screen model exists and the read returns the synthetic empty fallback', async () => {
  const ctx = await createAgyRuntime(() => WRITE_ACCEPTED)
  try {
    // A provider-snapshot PTY without a readable screen model answers `{ lines: [] }`: the unknown
    // grid must not read as a dialog-free screen the body paste may proceed on.
    ctx.internals.readCurrentTerminalWaitScreen = async () => ({
      lines: [],
      isAlternateScreen: false,
      sequence: 1,
      generation: 1
    })
    ctx.internals.readWholeScreenModel = () => null
    let markedAmbiguous = 0
    let uncertainMarks = 0
    await expect(
      ctx.send({
        ...AGY_MAIL_OPTIONS,
        onBeforeFirstWrite: () => {
          markedAmbiguous += 1
        },
        onDeliveryUncertain: () => {
          uncertainMarks += 1
        }
      })
    ).rejects.toThrow('agent_prompt_blocked')
    // Zero bytes written and ambiguous_at stays NULL: no write-ahead mark, no uncertainty.
    expect(ctx.acknowledged).toHaveLength(0)
    expect(ctx.writes).toEqual([])
    expect(markedAmbiguous).toBe(0)
    expect(uncertainMarks).toBe(0)
  } finally {
    await ctx.runtime.onPtyExit('pty-agy', 0)
  }
})

it('marks the write-ahead ambiguity right before the first body write, after every check', async () => {
  const order: string[] = []
  const ctx = await createAgyRuntime((_ptyId, data) => {
    order.push(data.includes(AGY_PROMPT) ? 'write-body' : 'write-enter')
    return WRITE_ACCEPTED
  })
  try {
    await ctx.send({
      ...AGY_MAIL_OPTIONS,
      beforeWrite: () => {
        order.push('admission')
      },
      onBeforeFirstWrite: () => {
        order.push('mark-ambiguous')
      }
    })
    expect(order).toEqual(['admission', 'mark-ambiguous', 'write-body', 'admission', 'write-enter'])
  } finally {
    await ctx.runtime.onPtyExit('pty-agy', 0)
  }
})

it('clears the write-ahead mark when the first body write is proven refused with zero bytes', async () => {
  let refusalCleared = false
  const ctx = await createAgyRuntime(() => writeRefused('provider_refused_write'))
  try {
    await expect(
      ctx.send({
        ...AGY_MAIL_OPTIONS,
        onBeforeFirstWrite: () => undefined,
        onFirstWriteRefused: () => {
          refusalCleared = true
        }
      })
    ).rejects.toThrow('terminal_not_writable')
    expect(refusalCleared).toBe(true)
    expect(ctx.acknowledged).toHaveLength(1)
    expect(ctx.writes).toEqual([])
  } finally {
    await ctx.runtime.onPtyExit('pty-agy', 0)
  }
})

it('withholds Enter when a permission signal arrives during the async admission hook', async () => {
  const ctx = await createAgyRuntime(() => WRITE_ACCEPTED)
  try {
    let beforeWriteCalls = 0
    const sent = await ctx.send({
      ...AGY_MAIL_OPTIONS,
      beforeWrite: () => {
        beforeWriteCalls += 1
        if (beforeWriteCalls === 2) {
          // The permission prompt paints while the pre-Enter admission hook awaits.
          ctx.internals.recordAgentPromptPermissionObservation('pty-agy')
        }
      }
    })
    expect(beforeWriteCalls).toBe(2)
    expect(sent.prompt?.submit).toMatchObject({ withheldFor: 'agent-approval-prompt' })
    // The body paste landed; the Enter must not answer the permission prompt.
    expect(ctx.acknowledged.filter((w) => w.data.includes(AGY_PROMPT))).toHaveLength(1)
    expect(ctx.acknowledged.some((w) => w.data === '\r')).toBe(false)
  } finally {
    await ctx.runtime.onPtyExit('pty-agy', 0)
  }
})

it('writes no Enter when the fenced recipient is revoked under the pre-Enter admission hook', async () => {
  const ctx = await createAgyRuntime(() => WRITE_ACCEPTED)
  try {
    let recipientValid = true
    const refuseIfRevoked = (): void => {
      if (!recipientValid) {
        throw new Error('fenced target changed')
      }
    }
    let beforeWriteCalls = 0
    let uncertainMarks = 0
    await expect(
      ctx.send({
        ...AGY_MAIL_OPTIONS,
        beforeWrite: async () => {
          beforeWriteCalls += 1
          refuseIfRevoked()
          if (beforeWriteCalls === 2) {
            // The pre-Enter hook's own checks pass; the revocation lands under its await, before
            // the Enter write that must recheck the recipient synchronously.
            setTimeout(() => {
              recipientValid = false
            }, 0)
            await new Promise((resolve) => setTimeout(resolve, 10))
          }
        },
        recheckBeforeWrite: refuseIfRevoked,
        onDeliveryUncertain: () => {
          uncertainMarks += 1
        }
      })
    ).rejects.toThrow('fenced target changed')
    // The body paste landed; the revoked recipient never received the Enter.
    expect(ctx.acknowledged.filter((w) => w.data.includes(AGY_PROMPT))).toHaveLength(1)
    expect(ctx.acknowledged.some((w) => w.data === '\r')).toBe(false)
    // The landed body keeps the attempt ambiguous instead of a clean retry.
    expect(uncertainMarks).toBeGreaterThan(0)
  } finally {
    await ctx.runtime.onPtyExit('pty-agy', 0)
  }
})

it('refuses the desktop paste with zero bytes when a mobile client takes the input floor during beforeWrite', async () => {
  const ctx = await createAgyRuntime(() => WRITE_ACCEPTED)
  try {
    let mobileHasFloor = false
    const originalGetDriver = ctx.runtime.getDriver.bind(ctx.runtime)
    ctx.runtime.getDriver = (ptyId: string): RuntimeTerminalDriverState =>
      mobileHasFloor ? { kind: 'mobile', clientId: 'phone-1' } : originalGetDriver(ptyId)
    let beforeWriteCalls = 0
    await expect(
      ctx.send({
        ...AGY_MAIL_OPTIONS,
        inputSource: 'desktop',
        beforeWrite: async () => {
          beforeWriteCalls += 1
          // The phone claims the input floor while the hook awaits, after admission passed.
          setTimeout(() => {
            mobileHasFloor = true
          }, 0)
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      })
    ).rejects.toThrow(TerminalInputPausedError)
    // The desktop paste never reached the phone-driven composer.
    expect(beforeWriteCalls).toBe(1)
    expect(ctx.acknowledged).toHaveLength(0)
    expect(ctx.writes).toEqual([])
  } finally {
    await ctx.runtime.onPtyExit('pty-agy', 0)
  }
})

/** A dsh composer that keeps holding the pasted draft, so the send's resubmit loop retries Enter. */
function paintDsh(draft: string): string {
  const frame = '─'.repeat(56)
  const inactive = '\x1b[38;2;102;102;102m'
  const reset = '\x1b[39m'
  return `\x1b[2J\x1b[1;1H  ⏺ OK\x1b[3;1H  ╭${frame}╮\x1b[4;1H  ${inactive}⌸ ${reset}❯ ${draft}\x1b[58G${inactive}⛶${reset}\x1b[5;1H  ╰${frame}╯\x1b[4;${7 + draft.length}H`
}

const DSH_PROMPT = 'Retry draft'
const DSH_BINDING = { ptyId: 'pty-dsh', processIncarnation: 'inc-dsh' }

async function createDshRuntime(settle: AcknowledgedWrite) {
  let now = 10_000
  const runtime = new OrcaRuntimeService()
  const writes: string[] = []
  const acknowledged: { data: string }[] = []
  runtime.setPtyController({
    write: (_ptyId: string, data: string) => {
      writes.push(data)
      return true
    },
    writeAcknowledged: (ptyId, data, inputKind, options) => {
      acknowledged.push({ data })
      if (data.includes(AGENT_PROMPT_BRACKETED_PASTE_END)) {
        // The paste lands; the composer keeps showing the draft so the send retries Enter.
        runtime.onPtyData('pty-dsh', paintDsh(DSH_PROMPT), ++now)
      }
      return settle(ptyId, data, inputKind, options)
    },
    kill: () => true,
    getForegroundProcess: async () => 'dsh',
    getSize: () => ({ cols: 120, rows: 40 })
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the protected registration a spawned worker terminal goes through; no public seam exists.
  const internals = runtime as unknown as RuntimeInternals
  internals.registerPty('pty-dsh', 'wt-dsh')
  runtime.onPtyData('pty-dsh', `\x1b[?2004h\x1b[?1049h${paintDsh('')}`, ++now)
  const pty = internals.ptysById.get('pty-dsh')!
  pty.launchAgent = 'dsh'
  pty.incarnationId = 'inc-dsh'
  internals.issuePtyHandle(pty)
  await internals.headlessTerminals.get('pty-dsh')!.writeChain
  const [handle] = [...internals.handles.keys()]
  return {
    runtime,
    internals,
    handle,
    writes,
    acknowledged,
    send: (options: PromptOptions) => runtime.sendTerminalAgentPrompt(handle, DSH_PROMPT, options)
  }
}

it('writes no retry Enter when the fenced recipient is revoked during the resubmit screen read', async () => {
  const ctx = await createDshRuntime(() => WRITE_ACCEPTED)
  try {
    let recipientValid = true
    const refuseIfRevoked = (): void => {
      if (!recipientValid) {
        throw new Error('fenced target changed')
      }
    }
    let beforeWriteCalls = 0
    const sent = await ctx.send({
      inputKind: 'driving',
      composerReady: true,
      acceptQueued: true,
      observationTimeoutMs: 0,
      requestId: 'req-dsh-revoke',
      acknowledgeWrite: true,
      expectedBinding: DSH_BINDING,
      beforeWrite: () => {
        beforeWriteCalls += 1
        refuseIfRevoked()
        if (beforeWriteCalls === 2) {
          // Arm on the pre-Enter hook: the read that follows is the resubmit's single screen read,
          // which now runs BEFORE the retry's admission hook; the revocation that lands during it
          // must be caught by that hook instead of an async re-read between the hook and Enter.
          interceptNextRead(
            ctx.internals,
            () => {
              recipientValid = false
            },
            0
          )
        }
      },
      recheckBeforeWrite: refuseIfRevoked
    })
    // The retry's admission hook was invoked and refused the revoked recipient.
    expect(beforeWriteCalls).toBe(3)
    // The first Enter landed; the revoked recipient never received the retry Enter.
    expect(ctx.acknowledged.filter((w) => w.data === '\r')).toHaveLength(1)
    expect(ctx.writes).toEqual([])
    expect(sent.accepted).toBe(true)
  } finally {
    await ctx.runtime.onPtyExit('pty-dsh', 0)
  }
})

it('writes no retry Enter when a dialog replaces the held draft during the retry admission hook', async () => {
  const ctx = await createDshRuntime(() => WRITE_ACCEPTED)
  try {
    const dialog =
      '\x1b[2J\x1bHDsh needs your choice before it can run\r\n  1. Trust and run\r\n  2. Skip\r\n'
    let beforeWriteCalls = 0
    const sent = await ctx.send({
      inputKind: 'driving',
      composerReady: true,
      acceptQueued: true,
      observationTimeoutMs: 0,
      requestId: 'req-dsh-dialog',
      acknowledgeWrite: true,
      expectedBinding: DSH_BINDING,
      beforeWrite: () => {
        beforeWriteCalls += 1
        if (beforeWriteCalls === 3) {
          // The retry's admission hook: the draft it had already read holds, then a dialog
          // replaces the composer while the hook runs; the re-read after it must stop Enter.
          ctx.runtime.onPtyData('pty-dsh', dialog, Date.now())
        }
      }
    })
    expect(beforeWriteCalls).toBe(3)
    // The first Enter landed; no retry Enter was written to answer the dialog.
    expect(ctx.acknowledged.filter((w) => w.data === '\r')).toHaveLength(1)
    expect(ctx.writes).toEqual([])
    expect(sent.accepted).toBe(true)
  } finally {
    await ctx.runtime.onPtyExit('pty-dsh', 0)
  }
})

it('fails the send closed when the resubmit Enter is unverifiable, keeping no clean receipt', async () => {
  let uncertainMarks = 0
  let enterSettlements = 0
  const ctx = await createDshRuntime((_ptyId, data) => {
    if (data === '\r') {
      enterSettlements += 1
      // The first Enter settles; the resubmit Enter's settlement is lost.
      return enterSettlements === 1 ? WRITE_ACCEPTED : writeUnverifiable('settlement_timeout', true)
    }
    return WRITE_ACCEPTED
  })
  try {
    await expect(
      ctx.send({
        inputKind: 'driving',
        composerReady: true,
        acknowledgeWrite: true,
        expectedBinding: DSH_BINDING,
        onDeliveryUncertain: () => {
          uncertainMarks += 1
        }
      })
    ).rejects.toThrow('terminal delivery is uncertain')
    // The caller could persist the ambiguity before the failure surfaced.
    expect(uncertainMarks).toBeGreaterThan(0)
    // Body and first Enter are the only proven writes: the unprovable retry claims no receipt.
    expect(ctx.acknowledged.filter((w) => w.data.includes(DSH_PROMPT))).toHaveLength(1)
    expect(ctx.acknowledged.filter((w) => w.data === '\r')).toHaveLength(2)
  } finally {
    await ctx.runtime.onPtyExit('pty-dsh', 0)
  }
})
