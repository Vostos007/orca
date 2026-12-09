import { projectTerminalVisibleLines } from '../../../daemon/emulation/terminal-screen-projection'

export type SyncPromptGuardScreen = { lines: string[]; draft?: string }

export type SyncPromptGuardHeadlessState = {
  emulator: Parameters<typeof projectTerminalVisibleLines>[0] & {
    isSynchronizedOutput?: boolean
  }
  unrepaintedReflowGrid?: unknown
  outputSequence: number
}

export type SyncPromptGuardScreenHost = {
  readProviderCached: () => SyncPromptGuardScreen | null
  preferProvider: boolean
  providerInMainBuffer: boolean
  readWholeScreenModel: () => SyncPromptGuardHeadlessState | null
  outputSequence: number
}

/** Synchronously resolves the live screen for pre-write / pre-Enter guards, failing closed on missing or lagging state. */
export function readSyncPromptGuardScreen(
  host: SyncPromptGuardScreenHost
): SyncPromptGuardScreen | null {
  const cached = host.preferProvider ? host.readProviderCached() : null
  if (cached !== null) {
    return cached
  }
  if (host.preferProvider && !host.providerInMainBuffer) {
    return null
  }
  const state = host.readWholeScreenModel()
  if (
    state === null ||
    state.unrepaintedReflowGrid !== undefined ||
    state.emulator.isSynchronizedOutput ||
    state.outputSequence < host.outputSequence
  ) {
    return null
  }
  return projectTerminalVisibleLines(state.emulator)
}
