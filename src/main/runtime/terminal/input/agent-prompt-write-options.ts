import type { RuntimeTerminalWriteOptions } from './runtime-terminal-writer'
import type { TerminalInputKind } from '../../../../shared/terminal/input/terminal-input-kind'
import type { RuntimeTerminalSend } from '../../../../shared/terminal/runtime/runtime-terminal-send-contract'

/** Agent-prompt writes add the correlation inputs a queued-acceptance receipt needs. */
export type RuntimeAgentPromptWriteOptions = Omit<
  RuntimeTerminalWriteOptions,
  'inputKind' | 'bypassPluginHooks'
> & {
  /** `launch` for the prompt an agent starts with; `driving` for any prompt sent to a running one. */
  inputKind: Exclude<TerminalInputKind, 'query-reply'>
  /** Caller observation may end without cancelling a paste already accepted by the host. */
  observationSignal?: AbortSignal
  /** Raw prompt text for submit scheduling; not written, only used for line-aware delays. */
  promptForSchedule?: string
  /** Caller observed composer input acceptance; schedule Enter using desktop draft-paste timing instead of render settlement. */
  composerReady?: boolean
  /** See buildAgentPromptPasteBytes. */
  leadLine?: string
  /** Return an accepted receipt as soon as input lands, instead of waiting for the turn. */
  acceptQueued?: boolean
  observationTimeoutMs?: number
  requestId?: string
  onInputAccepted?: (send: RuntimeTerminalSend) => void
  /** Wait through agent_prompt_blocked permissions until answer, exit, binding change or abort. */
  onPermission?: 'refuse' | 'wait'
  /** Refuse binding changes with terminal_handle_stale; never send admitted prompt text to a replacement process. */
  expectedBinding?: AgentPromptExpectedBinding
  /** Prove every body/Enter write reached the live PTY (an acknowledged provider write) before it counts as delivered. */
  acknowledgeWrite?: true
  /** Fires right before this send throws with bytes already written or delivery otherwise unprovable,
   *  so the caller can persist the ambiguous state before the failure surfaces. */
  onDeliveryUncertain?: () => void
  /** Synchronous recipient recheck run with zero awaits left before the write dispatch, after every
   *  async gate (including `beforeWrite`) has settled; throws to refuse the write. */
  recheckBeforeWrite?: () => void
  /** Fires synchronously immediately before the first body write is dispatched, after all pre-write
   *  checks passed, so a crash after the dispatch leaves a durably recorded ambiguous attempt. */
  onBeforeFirstWrite?: () => void
  /** Fires only when the first body write is proven refused with zero bytes written, so the caller
   *  can clear the write-ahead ambiguity mark; accepted or unverifiable writes never fire it. */
  onFirstWriteRefused?: () => void
  /** Leave the paste unsent when a dialog shows after it, rather than answer the dialog with Enter. */
  withholdSubmitOnDialog?: boolean
  /** Run on accepted Enter write, including OMP paste framing; later abort cannot undo submitted text. */
  onSubmitWritten?: () => void
  /** Receives the held-paste retry an OpenCode send leaves running after it resolves; keep
   *  `beforeWrite` valid until the retry settles. */
  onHeldPromptRetry?: (retry: Promise<void>) => void
}

export type AgentPromptExpectedBinding = { ptyId: string; processIncarnation: string }
