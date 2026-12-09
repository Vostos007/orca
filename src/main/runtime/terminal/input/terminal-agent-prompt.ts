import {
  agentPromptObservationSignal,
  assertAgentPromptRequestActive,
  waitForAgentPromptPromise
} from './agent-prompt-signals'
import { assertTerminalInputAdmitted } from './terminal-input-admission'
import type { RuntimeAgentPromptWriteOptions } from './agent-prompt-write-options'
import type {
  RuntimeTerminalPromptSubmit,
  RuntimeTerminalPromptSubmitHold
} from '../../../../shared/terminal/runtime/runtime-terminal-send-contract'

import {
  AGENT_PROMPT_SUBMIT,
  agentPromptSubmitJoinsPasteFrame,
  getAgentPromptHeldSubmitBudgetMs
} from '../../../../shared/agent-launch/startup/agent-prompt-injection'

import type {
  AgentPromptActivity,
  AgentPromptWaitTextCache
} from './agent-prompt-submission-verification'
import { OrcaRuntimeWithAgentPromptWriteGuards } from './terminal-agent-prompt-guards'
import type { OrcaRuntimeWithCreateAgentPromptRenderGate } from './terminal-agent-prompt-render'
import type { AgentPromptWriteResult } from './terminal-agent-prompt-settlement'
import {
  prepareWindowsAntigravityPromptWrite,
  type ResolvedTerminalAgentPromptWrite
} from './windows-antigravity-prompt-file'

export abstract class OrcaRuntimeWithWriteTerminalAgentPrompt extends OrcaRuntimeWithAgentPromptWriteGuards {
  protected abstract createAgentPromptRenderGate(
    ...args: Parameters<OrcaRuntimeWithCreateAgentPromptRenderGate['createAgentPromptRenderGate']>
  ): ReturnType<OrcaRuntimeWithCreateAgentPromptRenderGate['createAgentPromptRenderGate']>

  protected async writeTerminalAgentPrompt(
    handle: string,
    ptyId: string,
    generation: number,
    pastePayload: string,
    options: RuntimeAgentPromptWriteOptions
  ): Promise<AgentPromptWriteResult> {
    const observationSignal = agentPromptObservationSignal(options)
    assertAgentPromptRequestActive(observationSignal)
    this.assertAgentPromptGeneration(ptyId, generation)
    const lifecycleSignal = this.getPtyLifecycleSignal(ptyId)
    const deliverySignal = options.signal
      ? AbortSignal.any([options.signal, lifecycleSignal])
      : lifecycleSignal
    const admissionSignal = observationSignal
      ? AbortSignal.any([observationSignal, deliverySignal])
      : deliverySignal
    const incarnationId = this.ptysById.get(ptyId)?.incarnationId
    const permission = await this.createAgentPromptPermissionGuard(
      handle,
      ptyId,
      admissionSignal,
      options.onPermission
    )
    const permissionBaseline = permission.baseline
    const writeHostPlatform = this.getPtyWriteHostPlatform(ptyId)
    const pty = this.ptysById.get(ptyId)
    // OMP needs paste and submit in one write; the foreground consumer wins, with launchAgent only a startup fallback.
    const submitWithPaste = agentPromptSubmitJoinsPasteFrame(
      pty?.foregroundAgent ?? pty?.launchAgent
    )
    const waitTextCache: AgentPromptWaitTextCache = {}
    const preSubmitBaseline = submitWithPaste
      ? this.getAgentPromptActivity(handle, ptyId, waitTextCache)
      : undefined
    const { assertWritable, beforeWrite } = this.createAgentPromptWritabilityGuard(
      handle,
      ptyId,
      generation,
      incarnationId,
      options
    )
    let baseline: AgentPromptActivity
    let pastedAt = 0
    let enteredAt = 0
    let renderWait: RuntimeTerminalPromptSubmit['renderWait']
    let withheldFor: RuntimeTerminalPromptSubmitHold | null = null
    let activeWrite: ResolvedTerminalAgentPromptWrite
    let stagedFilePath: string | null = null
    let renderGate: ReturnType<
      OrcaRuntimeWithCreateAgentPromptRenderGate['createAgentPromptRenderGate']
    > = null
    // Write-ahead and uncertainty tracking: the first body write is durably ambiguous before it
    // is dispatched, and any settlement that cannot be proven keeps the send from reporting a
    // clean receipt behind the first Enter.
    let firstWriteDispatched = false
    let firstWriteProvenRefused = false
    let deliveryUncertain = false
    const acknowledged: RuntimeAgentPromptWriteOptions = {
      ...options,
      onDeliveryUncertain: options.onDeliveryUncertain
        ? () => {
            deliveryUncertain = true
            options.onDeliveryUncertain?.()
          }
        : undefined
    }
    try {
      try {
        assertWritable(admissionSignal)
        const prepCatchUp = permission.checkSafe()
        if (prepCatchUp) {
          await prepCatchUp
          assertWritable(admissionSignal)
          permission.assertSafe()
        }
        activeWrite = await waitForAgentPromptPromise(
          prepareWindowsAntigravityPromptWrite({
            platform: writeHostPlatform,
            pty: this.ptysById.get(ptyId),
            pastePayload,
            prompt: options.promptForSchedule,
            inputKind: options.inputKind,
            signal: admissionSignal
          }),
          admissionSignal
        )
        stagedFilePath = activeWrite.filePath
        assertWritable(admissionSignal)
        const pasteCatchUp = permission.checkSafe()
        if (pasteCatchUp) {
          await pasteCatchUp
          assertWritable(admissionSignal)
          permission.assertSafe()
        }
        // Build renderGate after prompt rewrite so it waits on the actual written bytes and prompt text.
        // A ready Claude composer never settles this gate, adding its full 8s cap; desktop paste submits in about 2s.
        renderGate = options.composerReady
          ? null
          : this.createAgentPromptRenderGate(ptyId, activeWrite.pasteIngestMs, activeWrite.prompt)
        // Claude can lose the start of a large bracketed paste split across writes; send the whole frame together.
        renderGate?.arm()
        const initialWrite = submitWithPaste
          ? activeWrite.pastePayload + AGENT_PROMPT_SUBMIT
          : activeWrite.pastePayload
        await this.assertNoBlockingDialogBeforePromptWrite(
          handle,
          ptyId,
          permissionBaseline,
          options
        )
        // Async gates run before the caller's hook, so no yield opens between its checks and the paste.
        const hookCatchUp = permission.checkSafe()
        if (hookCatchUp) {
          await hookCatchUp
          assertWritable(admissionSignal)
          permission.assertSafe()
        }
        assertTerminalInputAdmitted(this, ptyId, options.inputSource)
        // The caller's hook is the last await: its admission and recipient checks judge the final state.
        await beforeWrite(admissionSignal)
        // A mobile client can claim the input floor while the hook awaits; a desktop paste must not
        // proceed into a phone-driven composer, so admission is re-judged synchronously here.
        assertTerminalInputAdmitted(this, ptyId, options.inputSource)
        // Zero awaits from here to the write dispatch: PTY state, admission and recipients rechecked synchronously.
        assertWritable(admissionSignal)
        permission.assertSafe()
        if (
          options.withholdSubmitOnDialog === true &&
          options.acknowledgeWrite === true &&
          this.readAgentPromptSubmitHoldNow(
            handle,
            ptyId,
            permissionBaseline,
            [],
            Number.POSITIVE_INFINITY
          ) !== null
        ) {
          throw new Error('agent_prompt_blocked')
        }
        options.recheckBeforeWrite?.()
        options.onBeforeFirstWrite?.()
        firstWriteDispatched = true
        const pasteDispatchedAt = Date.now()
        await this.writeAgentPromptInput(
          ptyId,
          initialWrite,
          acknowledged,
          'terminal_not_writable',
          () => {
            firstWriteProvenRefused = true
            options.onFirstWriteRefused?.()
          }
        )
        pastedAt = Date.now()
        this.windowsAntigravityPromptFiles.track(ptyId, stagedFilePath)
        if (submitWithPaste) {
          enteredAt = pastedAt
          options.onSubmitWritten?.()
        }
        let checkSubmitHoldNow:
          | ((current: AgentPromptActivity) => RuntimeTerminalPromptSubmitHold | null)
          | null = null
        if (!submitWithPaste) {
          // Once paste is accepted, only host cancellation can suppress its first Enter.
          renderWait = await this.waitAgentPromptSubmitDelay(
            ptyId,
            options,
            activeWrite,
            writeHostPlatform,
            renderGate,
            deliverySignal
          )
          const submitGuard = await this.guardAgentPromptSubmit(
            handle,
            ptyId,
            { ...options, promptForSchedule: activeWrite.prompt },
            { permissionBaseline, pastedAt: pasteDispatchedAt, signal: deliverySignal }
          )
          withheldFor = submitGuard.held
          checkSubmitHoldNow = submitGuard.checkNow
        }
        assertWritable(deliverySignal)
        baseline = preSubmitBaseline ?? this.getAgentPromptActivity(handle, ptyId, waitTextCache)
        // A withheld Enter leaves the pasted brief for the caller to report, not a failed send.
        if (!submitWithPaste && !withheldFor) {
          const submitCatchUp = permission.catchUpIfLagging(baseline, deliverySignal, waitTextCache)
          if (submitCatchUp) {
            await submitCatchUp
            assertWritable(deliverySignal)
            baseline = this.getAgentPromptActivity(handle, ptyId, waitTextCache)
          }
          // Admission and recipients are rechecked after the last async gate, immediately before Enter.
          await beforeWrite(deliverySignal).catch((error: unknown) => {
            throw options.suffixFailureError ? new Error(options.suffixFailureError) : error
          })
          // A permission signal that arrived inside the async admission hook is re-judged on a
          // fresh read before Enter: a stale baseline would let Enter answer the permission prompt.
          const preEnterActivity = this.getAgentPromptActivity(handle, ptyId, waitTextCache)
          withheldFor = checkSubmitHoldNow?.(preEnterActivity) ?? null
          if (!withheldFor) {
            permission.assertSubmitSafe(preEnterActivity)
            // Recipients are rechecked synchronously right before the Enter write: a revocation that
            // landed under the admission hook's await must not receive the submit.
            options.recheckBeforeWrite?.()
            await this.writeAgentPromptInput(
              ptyId,
              AGENT_PROMPT_SUBMIT,
              acknowledged,
              options.suffixFailureError ?? 'terminal_not_writable'
            )
            enteredAt = Date.now()
            options.onSubmitWritten?.()
          }
        }
      } catch (error) {
        if (
          stagedFilePath &&
          (!firstWriteDispatched || firstWriteProvenRefused || lifecycleSignal.aborted)
        ) {
          void this.windowsAntigravityPromptFiles.discardFile(stagedFilePath)
        }
        this.assertAgentPromptGeneration(ptyId, generation)
        throw error
      } finally {
        renderGate?.dispose()
      }
      const submits = withheldFor
        ? 0
        : submitWithPaste
          ? 1
          : 1 +
            (await this.resubmitHeldAgentPromptForSend(
              ptyId,
              generation,
              {
                ...acknowledged,
                signal: admissionSignal,
                beforeWrite: () => beforeWrite(admissionSignal)
              },
              {
                baseline,
                readActivity: () => this.getAgentPromptActivity(handle, ptyId, waitTextCache),
                assertWritable: () => assertWritable(admissionSignal),
                prompt: activeWrite.prompt,
                heldBudgetMs: getAgentPromptHeldSubmitBudgetMs(
                  writeHostPlatform,
                  this.getPtyAgent(ptyId),
                  activeWrite.pastePayload
                )
              }
            ))
      // A resubmit Enter that could not be proven leaves the first Enter's receipt unprovable too:
      // the send fails closed instead of reporting a clean delivery.
      if (deliveryUncertain) {
        throw new Error('terminal delivery is uncertain')
      }
      return await this.settleAgentPromptDelivery({
        handle,
        ptyId,
        generation,
        options,
        observationSignal,
        waitTextCache,
        baseline,
        withheldFor,
        pastedAt,
        enteredAt,
        renderWait,
        submits,
        pasteByteLength: activeWrite.pasteByteLength,
        stagedFilePath
      })
    } catch (error) {
      // Any failure after the first write dispatch — including receipt building — keeps the
      // attempt ambiguous, except a proven zero-byte refusal of the first body write.
      if (firstWriteDispatched && !firstWriteProvenRefused) {
        options.onDeliveryUncertain?.()
      }
      throw error
    }
  }
}
