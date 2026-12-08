import type { AgentPromptActivity } from './agent-prompt-submission-verification'
import { isHeldAgentPromptDraft } from '../../../../shared/agent-launch/startup/agent-prompt-injection'
import type { TerminalAgent } from '../../../../shared/agent-status/identity/terminal-agent'
import { readAgentComposerDraftFromScreen } from './agent-composer-draft-reader'
import type { TerminalCursorContext } from '../../../../shared/terminal/input/terminal-composer-draft'
import type { RuntimeVisibleTerminalState } from '../records/runtime-terminal-state-records'
import {
  projectTerminalVisibleLines,
  restoreProjectedComposerDraft
} from '../../../daemon/emulation/terminal-screen-projection'
import { detectTerminalWaitBlockedReason } from '../wait/terminal-wait-detection'
import { OrcaRuntimeWithAcknowledgedAgentPromptInput } from './terminal-agent-prompt-acknowledged-write'

export type HeldAgentPrompt = {
  baseline: AgentPromptActivity
  readActivity: () => AgentPromptActivity
  /** Synchronous writability recheck run after the last await, immediately before retry Enter. */
  assertWritable?: () => void
  prompt: string | undefined
  heldBudgetMs: number
}

/** The zero-await gate a held-prompt retry Enter must pass: the admission hook is the last await
 *  before the write dispatch, so everything after it judges the live in-memory state only. */
export abstract class OrcaRuntimeWithHeldPromptRetryEnterGate extends OrcaRuntimeWithAcknowledgedAgentPromptInput {
  /** The zero-timeout settled verdict with no await: a permission prompt, a replaced handle or
   *  a turn that already started makes another Enter unsafe, so the retry stops instead. */
  protected agentPromptUnsafeForRetryEnter(held: HeldAgentPrompt): boolean {
    let current: AgentPromptActivity
    try {
      current = held.readActivity()
    } catch {
      return true
    }
    return (
      current.generation !== held.baseline.generation ||
      current.status === 'permission' ||
      current.permissionSequence > held.baseline.permissionSequence ||
      current.workingSequence > held.baseline.workingSequence ||
      (current.explicitWorkingStartedAt !== null &&
        current.explicitWorkingStartedAt > (held.baseline.explicitWorkingStartedAt ?? 0)) ||
      (held.baseline.status === 'working' && current.outputSequence > held.baseline.outputSequence)
    )
  }

  /** The retry Enter's zero-await screen gate: after the admission hook, only the synchronous
   *  in-memory grid may judge what Enter would reach. A dialog that replaced the composer, a grid
   *  that has not applied the latest bytes (those bytes may be the dialog the hook's await let in),
   *  or a composer that no longer holds our prompt each stop the Enter instead of answering it. */
  protected heldPromptHoldsForRetryEnter(
    ptyId: string,
    agent: TerminalAgent | null,
    prompt: string | undefined,
    resubmits: number
  ): boolean {
    if (prompt === undefined) {
      return false
    }
    const isAntigravity = agent === 'antigravity' || this.isAntigravityMailGuardTarget(ptyId)
    let screen: Pick<RuntimeVisibleTerminalState, 'lines' | 'draft'> | null
    let cursorContext: TerminalCursorContext | null = null
    if (this.providerSnapshotPreferredPtys.has(ptyId)) {
      // The cached provider frame is the only synchronous form; a missing cache means the screen
      // moved under the hook's await, which must not read as dialog-free.
      screen = this.readCurrentProviderVisibleState(ptyId)
    } else {
      const state = this.readWholeScreenModel(ptyId)
      if (state === null) {
        // No synchronous grid exists, so what Enter would reach is unknown: a model that vanished
        // under the hook's await (e.g. a data-gap clear) must not read as dialog-free. Fail closed.
        return false
      }
      if (
        state.unrepaintedReflowGrid !== undefined ||
        state.emulator.isSynchronizedOutput ||
        state.outputSequence < this.getPtyOutputSequence(ptyId)
      ) {
        return false
      }
      screen = projectTerminalVisibleLines(state.emulator)
      cursorContext = state.emulator.getCursorLineContext()
    }
    if (screen === null || !screen.lines.some((line) => line.trim() !== '')) {
      return false
    }
    const draft = readAgentComposerDraftFromScreen(screen, cursorContext, agent, isAntigravity)
    const holdsBrief = isHeldAgentPromptDraft(draft, prompt, 1 + resubmits)
    const lines = holdsBrief
      ? screen.lines
      : restoreProjectedComposerDraft(screen.lines, screen.draft)
    return detectTerminalWaitBlockedReason(lines.join('\n')) === null && holdsBrief
  }
}
