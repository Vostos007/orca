import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OrcaRuntimeService } from '../orca-runtime'
import { startConfiguredHwRunRuntime } from './hw-run-startup'

describe.skipIf(process.platform !== 'linux')('HW-run startup public key trust root', () => {
  const publicKeyPem = generateKeyPairSync('ed25519').publicKey.export({
    type: 'spki',
    format: 'pem'
  })
  let root: string
  let cleanups: (() => Promise<void>)[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'orca-hw-startup-'))
    cleanups = []
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  function configureEnv(publicKeyPath: string) {
    const prior = { ...process.env }
    process.env.ORCA_HW_RUN_SOCKET_PATH = join(root, 'run.sock')
    process.env.ORCA_HW_RUN_PUBLIC_KEY = publicKeyPath
    process.env.ORCA_HW_RUN_POLICY_DB = join(root, 'policy.sqlite')
    process.env.ORCA_HW_RUN_JOURNAL_DB = join(root, 'jobs.sqlite')
    process.env.ORCA_HW_RUN_ISSUER = 'https://example.invalid'
    process.env.ORCA_HW_RUN_SUBJECT = 'lab'
    return () => {
      for (const name of Object.keys(prior)) {
        process.env[name] = prior[name]
      }
    }
  }

  async function refusesStartup(publicKeyPath: string) {
    const restoreEnv = configureEnv(publicKeyPath)
    const errors: unknown[] = []
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args)
    })
    try {
      await startConfiguredHwRunRuntime(new OrcaRuntimeService(null), (cleanup) => {
        cleanups.push(cleanup)
      })
      expect(cleanups).toHaveLength(0)
      expect(errors.length).toBeGreaterThan(0)
      expect(String(errors[0])).toContain('Signed HW-run socket did not start')
      expect(String(errors[0])).toContain('administrator-controlled')
    } finally {
      errorSpy.mockRestore()
      restoreEnv()
    }
  }

  it('refuses a public key file the administrator does not own', async () => {
    // Test-process-owned files stand in for any non-root-owned key file.
    const key = join(root, 'public.pem')
    await writeFile(key, publicKeyPem)
    await refusesStartup(key)
  })

  it('refuses a symlinked public key even when the target is readable', async () => {
    const target = join(root, 'actual.pem')
    await writeFile(target, publicKeyPem)
    const key = join(root, 'public.pem')
    await symlink(target, key)
    await refusesStartup(key)
  })
})
