import type {
  AgentPromptActivity,
  AgentPromptWaitTextCache
} from './agent-prompt-submission-verification'
import {
  buildAcceptedAgentPromptDelivery,
  resolveAgentPromptEffectTimeoutMs,
  verifyAgentPromptSubmission
} from './agent-prompt-submission-verification'
import type { RuntimeAgentPromptWriteOptions } from './agent-prompt-write-options'
import { OrcaRuntimeWithAgentPromptSubmitDelay } from './terminal-agent-prompt-submit-delay'
import type {
  RuntimeTerminalPromptDelivery,
  RuntimeTerminalPromptSubmit,
  RuntimeTerminalPromptSubmitHold
} from '../../../../shared/terminal/runtime/runtime-terminal-send-contract'

/** What a completed prompt write reports back to its caller. */
export type AgentPromptWriteResult = {
  submits: number
  bytesWritten: number
  prompt?: RuntimeTerminalPromptDelivery
}

/** The verified submission and receipt a finished prompt send settles into. */
type AgentPromptSettlementArgs = {
  handle: string
  ptyId: string
  generation: number
  options: RuntimeAgentPromptWriteOptions
  observationSignal: AbortSignal | undefined
  waitTextCache: AgentPromptWaitTextCache
  baseline: AgentPromptActivity
  withheldFor: RuntimeTerminalPromptSubmitHold | null
  pastedAt: number
  enteredAt: number
  renderWait: RuntimeTerminalPromptSubmit['renderWait']
  submits: number
  pasteByteLength: number
  stagedFilePath: string | null
}

/** The receipt layer of a prompt send: proves the submission and builds the delivery receipt. */
export abstract class OrcaRuntimeWithAgentPromptSettlement extends OrcaRuntimeWithAgentPromptSubmitDelay {
  protected async settleAgentPromptDelivery(
    args: AgentPromptSettlementArgs
  ): Promise<AgentPromptWriteResult> {
    const { baseline, options, pastedAt, ptyId, renderWait, submits, withheldFor } = args
    const bytesWritten = args.pasteByteLength + submits
    const effectTimeoutMs = resolveAgentPromptEffectTimeoutMs(this.getPtyAgent(ptyId))
    if (!options.acceptQueued || !options.requestId) {
      await verifyAgentPromptSubmission({
        baseline,
        readActivity: () => this.getAgentPromptActivity(args.handle, ptyId, args.waitTextCache),
        timeoutMs: effectTimeoutMs,
        signal: args.observationSignal
      })
      const turnStarted = !withheldFor && baseline.status !== 'working'
      this.windowsAntigravityPromptFiles.markTurnStarted(args.stagedFilePath, turnStarted)
      return { submits, bytesWritten }
    }
    const binding = this.getTerminalPromptRequestBinding(args.handle)
    const currentPty = this.ptysById.get(ptyId)
    const { settlementAgent, inputAccepted } = buildAcceptedAgentPromptDelivery({
      requestId: options.requestId,
      foregroundAgent: currentPty?.foregroundAgent,
      launchAgent: currentPty?.launchAgent,
      processIncarnation: binding.processIncarnation,
      generation: args.generation,
      baseline,
      submit: withheldFor
        ? { pastedAt, renderWait, withheldFor }
        : { pastedAt, renderWait, enteredAt: args.enteredAt }
    })
    options.onInputAccepted?.({
      handle: args.handle,
      accepted: true,
      bytesWritten,
      prompt: inputAccepted
    })
    // Without a lifecycle verifier, report accepted input; inability to prove submission must not fail Dispatch.
    if (!settlementAgent || withheldFor) {
      return { submits, bytesWritten, prompt: inputAccepted }
    }
    this.registerAgentPromptRequest(
      ptyId,
      args.generation,
      options.requestId,
      baseline.workingSequence,
      baseline.explicitWorkingStartedAt
    )
    try {
      await verifyAgentPromptSubmission({
        baseline,
        readActivity: () => this.getAgentPromptActivity(args.handle, ptyId, args.waitTextCache),
        acceptTurnStart: (evidence) =>
          this.acceptAgentPromptTurnStart(
            ptyId,
            args.generation,
            options.requestId!,
            baseline.workingSequence,
            baseline.explicitWorkingStartedAt,
            evidence
          ),
        allowOutputEvidence: false,
        signal: args.observationSignal,
        timeoutMs: options.observationTimeoutMs ?? effectTimeoutMs
      })
      this.forgetAgentPromptRequest(ptyId, args.generation, options.requestId)
      this.windowsAntigravityPromptFiles.markTurnStarted(args.stagedFilePath)
      return {
        submits,
        bytesWritten,
        prompt: {
          ...inputAccepted,
          stages: ['input_accepted', 'turn_started']
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'agent_prompt_stalled') {
        return { submits, bytesWritten, prompt: inputAccepted }
      }
      if (error instanceof Error && error.message === 'agent_prompt_blocked') {
        this.forgetAgentPromptRequest(ptyId, args.generation, options.requestId)
        return {
          submits,
          bytesWritten,
          prompt: { ...inputAccepted, observation: 'permission' }
        }
      }
      throw error
    }
  }
}
