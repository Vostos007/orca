import type { RuntimeAgentPromptWriteOptions } from './agent-prompt-write-options'
import type { WriteSettlement } from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import { OrcaRuntimeWithTitlelessPaneAgentIdentity } from '../wait/titleless-pane-agent-identity'

/** The acknowledged prompt-write layer: a fenced or acknowledged send settles each write with the
 *  provider (or its daemon) instead of trusting a fire-and-forget write. */
export abstract class OrcaRuntimeWithAcknowledgedAgentPromptInput extends OrcaRuntimeWithTitlelessPaneAgentIdentity {
  /** One acknowledged prompt write carrying this send's daemon-side incarnation fence; null when
   *  the send is not fenced and the plain write path applies. An unverifiable settlement fires
   *  the send's uncertainty hook before anything throws, so the caller can persist it first. */
  protected async settleAcknowledgedAgentPromptInput(
    ptyId: string,
    data: string,
    options: RuntimeAgentPromptWriteOptions
  ): Promise<WriteSettlement | null> {
    const controller = this.ptyController
    if (
      controller?.writeAcknowledged === undefined ||
      (options.acknowledgeWrite !== true && options.expectedBinding === undefined)
    ) {
      return null
    }
    // Only a runtime-known incarnation can fence the daemon write; a synthetic binding has no daemon match.
    const expectedIncarnationId =
      options.expectedBinding && this.ptysById.get(ptyId)?.incarnationId != null
        ? options.expectedBinding.processIncarnation
        : undefined
    const settlement = await controller.writeAcknowledged(
      ptyId,
      data,
      options.inputKind,
      expectedIncarnationId === undefined ? undefined : { expectedIncarnationId }
    )
    if (settlement.outcome === 'unverifiable') {
      options.onDeliveryUncertain?.()
    }
    return settlement
  }
}
