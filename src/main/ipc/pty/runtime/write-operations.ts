import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { ptyOwnership } from '../provider/ownership-state'
import { getProviderForPty } from '../provider/registry'
import type { IPtyProvider } from '../../../providers/pty/provider-contract'
import type { PtyRuntimeControllerDeps } from './controller-deps'
import {
  isDrivingInputKind,
  type TerminalInputKind
} from '../../../../shared/terminal/input/terminal-input-kind'
import {
  isSettledWrite,
  writeRefused,
  writeUnverifiable,
  type WriteSettlement
} from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'

type RuntimeWriteDeps = Pick<PtyRuntimeControllerDeps, 'runtime'>

function observeAcceptedPtyInput(
  deps: RuntimeWriteDeps,
  ptyId: string,
  inputKind: TerminalInputKind,
  data: string
): void {
  if (isDrivingInputKind(inputKind) && ptyOwnership.get(ptyId) === LOCAL_EXECUTION_HOST_ID) {
    deps.runtime?.observeClaudeTerminalEvidence?.(ptyId, { kind: 'input', data })
    deps.runtime?.noteRuntimeTerminalInput?.(ptyId)
  }
}

/** A settlement is observed through the same accepted-input facts a fire-and-forget write records. */
function settleObservedWrite(
  deps: RuntimeWriteDeps,
  ptyId: string,
  inputKind: TerminalInputKind,
  data: string,
  write: WriteSettlement | Promise<WriteSettlement>
): WriteSettlement | Promise<WriteSettlement> {
  const observe = (settlement: WriteSettlement): WriteSettlement => {
    if (settlement.outcome === 'accepted') {
      observeAcceptedPtyInput(deps, ptyId, inputKind, data)
    }
    return settlement
  }
  return isSettledWrite(write) ? observe(write) : (write as Promise<WriteSettlement>).then(observe)
}

export function writePtyFromRuntimeController(
  deps: RuntimeWriteDeps,
  ptyId: string,
  data: string,
  inputKind: TerminalInputKind
): boolean
export function writePtyFromRuntimeController(
  deps: RuntimeWriteDeps,
  ptyId: string,
  data: string,
  inputKind: TerminalInputKind,
  options: { waitForSettlement: true }
): WriteSettlement | Promise<WriteSettlement>
export function writePtyFromRuntimeController(
  deps: RuntimeWriteDeps,
  ptyId: string,
  data: string,
  inputKind: TerminalInputKind,
  options?: { waitForSettlement: true }
): boolean | WriteSettlement | Promise<WriteSettlement> {
  const observeAcceptedInput = (): void => observeAcceptedPtyInput(deps, ptyId, inputKind, data)
  let provider: IPtyProvider
  try {
    provider = getProviderForPty(ptyId)
  } catch {
    return options?.waitForSettlement ? writeRefused('provider_unavailable') : false
  }
  if (options?.waitForSettlement) {
    // Refuse unsupported settlement before effects; fire-and-forget acceptance cannot clear durable mailbox reservations.
    if (!provider.writeWithSettlement) {
      return writeRefused('provider_cannot_settle')
    }
    deps.runtime?.terminalRunFacts?.recordInput(ptyId, inputKind, data)
    try {
      const result = provider.writeWithSettlement(ptyId, data)
      const observe = (settlement: WriteSettlement): WriteSettlement => {
        if (settlement.outcome === 'accepted') {
          observeAcceptedInput()
        }
        return settlement
      }
      return isSettledWrite(result) ? observe(result) : result.then(observe)
    } catch {
      // A synchronous throw cannot prove the transport took nothing.
      return writeUnverifiable('provider_threw_after_handoff', true)
    }
  }
  deps.runtime?.terminalRunFacts?.recordInput(ptyId, inputKind, data)
  try {
    const accepted = provider.write(ptyId, data) !== false
    if (accepted) {
      observeAcceptedInput()
    }
    return accepted
  } catch {
    return false
  }
}

/** A fenced prompt needs its bytes proven delivered (or refused) by the provider itself; the
 *  provider (or its daemon) answers only after the bytes landed, refusing a replaced session. */
export function writeAcknowledgedPtyFromRuntimeController(
  deps: RuntimeWriteDeps,
  ptyId: string,
  data: string,
  inputKind: TerminalInputKind,
  options?: { expectedIncarnationId?: string }
): WriteSettlement | Promise<WriteSettlement> {
  let provider: IPtyProvider
  try {
    provider = getProviderForPty(ptyId)
  } catch {
    return writeRefused('provider_unavailable')
  }
  // Record before the provider write so an accepted settlement reads as this write's own input.
  deps.runtime?.terminalRunFacts?.recordInput(ptyId, inputKind, data)
  try {
    // Providers without an acknowledged write still settle through their existing settlement path.
    const write =
      provider.writeAcknowledged?.(ptyId, data, options) ??
      provider.writeWithSettlement(ptyId, data)
    return settleObservedWrite(deps, ptyId, inputKind, data, write)
  } catch {
    // A synchronous throw cannot prove the transport took nothing.
    return writeUnverifiable('provider_threw_after_handoff', true)
  }
}
