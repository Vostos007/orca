import type { RuntimeAgentPromptWriteOptions } from './agent-prompt-write-options'
import {
  AGENT_PROMPT_POST_PASTE_SUBMIT_DELAY_MS,
  getAgentPromptSubmitDelayMs,
  resolveAgentPromptSubmitDelayForAgent
} from '../../../../shared/agent-launch/startup/agent-prompt-injection'
import type { RuntimeTerminalPromptSubmit } from '../../../../shared/terminal/runtime/runtime-terminal-send-contract'
import { waitForAgentPromptDelay, waitForAgentPromptPromise } from './agent-prompt-signals'
import type { ResolvedTerminalAgentPromptWrite } from './windows-antigravity-prompt-file'
import { OrcaRuntimeWithResubmitHeldAgentPrompt } from './terminal-agent-prompt-resubmit'

/** Waits out paste ingestion (or a fresh launch's composer) before the Enter the send still owes. */
export abstract class OrcaRuntimeWithAgentPromptSubmitDelay extends OrcaRuntimeWithResubmitHeldAgentPrompt {
  protected async waitAgentPromptSubmitDelay(
    ptyId: string,
    options: RuntimeAgentPromptWriteOptions,
    activeWrite: Pick<
      ResolvedTerminalAgentPromptWrite,
      'pasteIngestMs' | 'pasteByteLength' | 'prompt'
    >,
    writeHostPlatform: NodeJS.Platform,
    renderGate: { wait: () => Promise<RuntimeTerminalPromptSubmit['renderWait']> } | null,
    signal: AbortSignal
  ): Promise<RuntimeTerminalPromptSubmit['renderWait']> {
    if (renderGate) {
      return await waitForAgentPromptPromise(renderGate.wait(), signal)
    }
    if (options.composerReady) {
      await waitForAgentPromptDelay(
        AGENT_PROMPT_POST_PASTE_SUBMIT_DELAY_MS + activeWrite.pasteIngestMs,
        signal
      )
      return undefined
    }
    // With no render gate (a flagged `claude --model opus`), a pending launch watch holds Enter until the composer mounts.
    const launchWatch = this.launchComposerReadyByPtyId.get(ptyId) ?? Promise.resolve(true)
    await waitForAgentPromptPromise(launchWatch, signal)
    const agent = this.getPtyAgent(ptyId)
    const submitDelayMs = activeWrite.prompt
      ? resolveAgentPromptSubmitDelayForAgent(writeHostPlatform, activeWrite.prompt, agent)
      : getAgentPromptSubmitDelayMs(writeHostPlatform, activeWrite.pasteByteLength)
    await waitForAgentPromptDelay(submitDelayMs, signal)
    return undefined
  }
}
