import { dirname, isAbsolute, normalize } from 'node:path'

/** The stat facts the administrator ownership rule reads; lstat facts so links never pass as the file. */
export type AdministratorFileStat = {
  uid: number
  mode: number
  nlink: number
  isFile(): boolean
  isDirectory(): boolean
}

export function administratorPathViolation(path: string): string | undefined {
  return process.platform !== 'linux' || !isAbsolute(path) || normalize(path) !== path
    ? 'HW-run policy requires a canonical absolute Linux path.'
    : undefined
}

export function administratorStatViolation(
  info: AdministratorFileStat,
  isLeaf: boolean
): string | undefined {
  return info.uid !== 0 ||
    (info.mode & 0o022) !== 0 ||
    (isLeaf ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())
    ? 'HW-run policy must be administrator-controlled.'
    : undefined
}

/** The synchronous walk a worker thread uses; the stat reader is injected so no fs call lives here. */
export function requireAdministratorPolicy(
  path: string,
  statOf: (path: string) => AdministratorFileStat
): void {
  const pathViolation = administratorPathViolation(path)
  if (pathViolation) {
    throw new Error(pathViolation)
  }
  for (let current = path; ; current = dirname(current)) {
    const violation = administratorStatViolation(statOf(current), current === path)
    if (violation) {
      throw new Error(violation)
    }
    if (dirname(current) === current) {
      break
    }
  }
}
