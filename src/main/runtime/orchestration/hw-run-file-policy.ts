import { lstatSync } from 'node:fs'
import { requireAdministratorPolicy } from './hw-run-administrator-policy'
import Database from '../../sqlite/sync-database'
import type { HwRunPrincipal, HwRunProjectState } from './hw-run-admission'

function requireAdministratorPolicySync(path: string): void {
  requireAdministratorPolicy(path, lstatSync)
}

export function readHwRunProjectState(
  path: string,
  principal: HwRunPrincipal,
  nativeRepoId: string
): HwRunProjectState | undefined {
  try {
    requireAdministratorPolicySync(path)
    const policy = new Database(path, { readonly: true, fileMustExist: true, timeout: 0 })
    try {
      policy.pragma('trusted_schema = OFF')
      const state = policy
        .prepare(
          `SELECT p.state FROM approved_projects p CROSS JOIN orchestrator_roles r
           WHERE p.repo_id = ? AND r.issuer = ? AND r.subject = ? AND r.active = 1`
        )
        .get(nativeRepoId, principal.issuer, principal.subject)?.state
      return state === 'active' || state === 'paused' || state === 'revoked' ? state : undefined
    } finally {
      policy.close()
    }
  } catch {
    return undefined
  }
}
