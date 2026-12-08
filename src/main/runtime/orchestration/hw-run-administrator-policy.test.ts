import { describe, expect, it } from 'vitest'
import {
  requireAdministratorPolicy,
  type AdministratorFileStat
} from './hw-run-administrator-policy'

const ROOT_FILE = { uid: 0, mode: 0o644, nlink: 1, isFile: () => true, isDirectory: () => false }
const ROOT_DIR = { uid: 0, mode: 0o755, nlink: 2, isFile: () => false, isDirectory: () => true }
const FOREIGN_FILE = { ...ROOT_FILE, uid: 1000 }
const SYMLINK = { uid: 0, mode: 0o777, nlink: 1, isFile: () => false, isDirectory: () => false }

function statTree(entries: Record<string, AdministratorFileStat>) {
  return (path: string): AdministratorFileStat => {
    const entry = entries[path]
    if (!entry) {
      throw new Error(`unexpected stat ${path}`)
    }
    return entry
  }
}

describe.skipIf(process.platform !== 'linux')('administrator-controlled path policy', () => {
  it('accepts a regular root-owned unlinked file under root-owned directories', () => {
    expect(() =>
      requireAdministratorPolicy(
        '/etc/orca/public.pem',
        statTree({
          '/etc/orca/public.pem': ROOT_FILE,
          '/etc/orca': ROOT_DIR,
          '/etc': ROOT_DIR,
          '/': ROOT_DIR
        })
      )
    ).not.toThrow()
  })

  it('rejects a non-root-owned file', () => {
    expect(() =>
      requireAdministratorPolicy(
        '/etc/orca/public.pem',
        statTree({
          '/etc/orca/public.pem': FOREIGN_FILE,
          '/etc/orca': ROOT_DIR,
          '/etc': ROOT_DIR,
          '/': ROOT_DIR
        })
      )
    ).toThrow('administrator-controlled')
  })

  it('rejects a symlinked file even when root owns it', () => {
    expect(() =>
      requireAdministratorPolicy(
        '/etc/orca/public.pem',
        statTree({
          '/etc/orca/public.pem': SYMLINK,
          '/etc/orca': ROOT_DIR,
          '/etc': ROOT_DIR,
          '/': ROOT_DIR
        })
      )
    ).toThrow('administrator-controlled')
  })

  it('rejects group- or world-writable files and directories', () => {
    expect(() =>
      requireAdministratorPolicy(
        '/etc/orca/public.pem',
        statTree({
          '/etc/orca/public.pem': { ...ROOT_FILE, mode: 0o664 },
          '/etc/orca': ROOT_DIR,
          '/etc': ROOT_DIR,
          '/': ROOT_DIR
        })
      )
    ).toThrow('administrator-controlled')
    expect(() =>
      requireAdministratorPolicy(
        '/etc/orca/public.pem',
        statTree({
          '/etc/orca/public.pem': ROOT_FILE,
          '/etc/orca': { ...ROOT_DIR, mode: 0o775 },
          '/etc': ROOT_DIR,
          '/': ROOT_DIR
        })
      )
    ).toThrow('administrator-controlled')
    expect(() =>
      requireAdministratorPolicy(
        '/etc/orca/public.pem',
        statTree({
          '/etc/orca/public.pem': ROOT_FILE,
          '/etc/orca': { ...ROOT_DIR, mode: 0o777 },
          '/etc': ROOT_DIR,
          '/': ROOT_DIR
        })
      )
    ).toThrow('administrator-controlled')
  })

  it('rejects extra hard links, non-regular files and non-directory ancestors', () => {
    expect(() =>
      requireAdministratorPolicy(
        '/etc/orca/public.pem',
        statTree({
          '/etc/orca/public.pem': { ...ROOT_FILE, nlink: 2 },
          '/etc/orca': ROOT_DIR,
          '/etc': ROOT_DIR,
          '/': ROOT_DIR
        })
      )
    ).toThrow('administrator-controlled')
    expect(() =>
      requireAdministratorPolicy(
        '/etc/orca/public.pem',
        statTree({
          '/etc/orca/public.pem': ROOT_DIR,
          '/etc/orca': ROOT_DIR,
          '/etc': ROOT_DIR,
          '/': ROOT_DIR
        })
      )
    ).toThrow('administrator-controlled')
    expect(() =>
      requireAdministratorPolicy(
        '/etc/orca/public.pem',
        statTree({
          '/etc/orca/public.pem': ROOT_FILE,
          '/etc/orca': ROOT_FILE,
          '/etc': ROOT_DIR,
          '/': ROOT_DIR
        })
      )
    ).toThrow('administrator-controlled')
  })

  it('rejects non-canonical or relative paths', () => {
    const statOf = statTree({ '/etc/orca/public.pem': ROOT_FILE })
    expect(() => requireAdministratorPolicy('etc/orca/public.pem', statOf)).toThrow(
      'canonical absolute'
    )
    expect(() => requireAdministratorPolicy('/etc/orca/../orca/public.pem', statOf)).toThrow(
      'canonical absolute'
    )
  })
})
