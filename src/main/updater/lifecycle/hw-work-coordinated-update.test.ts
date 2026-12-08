import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { HwWorkCoordinatedUpdate } from './hw-work-coordinated-update'

const from = '1.4.274'
const target = '1.4.285'
const sha256 = 'a'.repeat(64)

let root: string
let journal: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orca-hw-update-'))
  journal = join(root, 'update.json')
})

afterEach(async () => {
  await rm(root, { force: true, recursive: true })
})

function adapter() {
  let activeVersion = from
  let cutovers = 0
  let request: string[] | undefined
  let workPreserved = true
  let staged = true
  let offlineAfterSwitch = false
  let offlineBeforeSwitch = false
  const create = () =>
    new HwWorkCoordinatedUpdate(journal, async (operation, args) => {
      const [deploymentId, version] = args
      if (operation === 'prepare') {
        request = [deploymentId, version, sha256, from]
      } else {
        expect(args).toEqual(request)
      }
      if (operation === 'activate') {
        if (offlineBeforeSwitch) {
          throw new Error('connection closed before activation')
        }
        expect(JSON.parse(await readFile(journal, 'utf8'))).toMatchObject({
          id: deploymentId,
          version: target,
          sha256,
          serverFrom: from
        })
        cutovers++
        activeVersion = version
        if (offlineAfterSwitch) {
          throw new Error('connection closed after activation')
        }
      }
      return {
        target: 'HW-work',
        deploymentId,
        version,
        sha256,
        staged,
        prepared: activeVersion === from,
        activeVersion,
        healthy: true,
        oldServiceExited: activeVersion !== from,
        restartBlockHeldThroughVerification: activeVersion !== from,
        workPreserved
      }
    })
  return {
    create,
    cutovers: () => cutovers,
    refuseStaging: () => (staged = false),
    omitWorkProof: () => (workPreserved = false),
    disconnectAfterSwitch: () => (offlineAfterSwitch = true),
    setOfflineBeforeSwitch: (offline: boolean) => (offlineBeforeSwitch = offline)
  }
}

test('allows the desktop only after the same release is verified and clears on restart', async () => {
  const server = adapter()
  await server.create().allowDesktopInstall(from, target)
  await expect(server.create().reconcile(from)).rejects.toThrow('incomplete')
  await server.create().reconcile(target)
  expect(server.cutovers()).toBe(1)
  await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('refuses an unavailable package before activation and never blesses an unproven cutover', async () => {
  const unavailable = adapter()
  unavailable.refuseStaging()
  await expect(unavailable.create().allowDesktopInstall(from, target)).rejects.toThrow(
    'not prepared'
  )
  expect(unavailable.cutovers()).toBe(0)
  await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' })

  const unproven = adapter()
  unproven.omitWorkProof()
  await expect(unproven.create().allowDesktopInstall(from, target)).rejects.toThrow('safe update')
  await expect(unproven.create().allowDesktopInstall(from, target)).rejects.toThrow('not resolved')
  expect(unproven.cutovers()).toBe(1)
})

test('retries the exact verified release after losing the activation response without reactivating', async () => {
  const server = adapter()
  server.disconnectAfterSwitch()
  await expect(server.create().allowDesktopInstall(from, target)).rejects.toThrow(
    'connection closed'
  )
  await expect(server.create().pendingDesktopVersion(from)).resolves.toBe(target)
  await expect(server.create().allowDesktopInstall(from, '1.4.286')).rejects.toThrow(target)
  await server.create().allowDesktopInstall(from, target)
  await server.create().reconcile(target)
  expect(server.cutovers()).toBe(1)
})

test('aligns HW-work to an already current desktop without selecting another release after interruption', async () => {
  const server = adapter()
  server.setOfflineBeforeSwitch(true)
  await expect(server.create().alignRunningDesktop(target)).rejects.toThrow('before activation')
  expect(server.cutovers()).toBe(0)
  await expect(server.create().alignRunningDesktop('1.4.286')).rejects.toThrow(target)
  server.setOfflineBeforeSwitch(false)
  await server.create().alignRunningDesktop(target)
  expect(server.cutovers()).toBe(1)
  await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('activates a prepared update when the desktop already runs the release it upgrades to', async () => {
  const server = adapter()
  server.setOfflineBeforeSwitch(true)
  await expect(server.create().allowDesktopInstall(from, target)).rejects.toThrow(
    'before activation'
  )
  expect(server.cutovers()).toBe(0)
  server.setOfflineBeforeSwitch(false)
  // The desktop now runs target, so aligning it must finish the prepared cutover, not refuse it.
  await server.create().alignRunningDesktop(target)
  await server.create().reconcile(target)
  expect(server.cutovers()).toBe(1)
  await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('records the attempt atomically without leaving a temporary file behind', async () => {
  const server = adapter()
  server.disconnectAfterSwitch()
  await expect(server.create().allowDesktopInstall(from, target)).rejects.toThrow(
    'connection closed'
  )
  await expect(JSON.parse(await readFile(journal, 'utf8'))).toMatchObject({
    version: target,
    sha256
  })
  expect(await readdir(root)).toEqual(['update.json'])
})

test('a journal write that cannot start leaves neither journal nor temporary file', async () => {
  journal = join(root, 'absent', 'update.json')
  const server = adapter()
  await expect(server.create().allowDesktopInstall(from, target)).rejects.toThrow()
  await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readdir(root)).toEqual([])
})

test('a second recordAttempt cannot clobber the first journal and fails with EEXIST', async () => {
  const update = new HwWorkCoordinatedUpdate(journal, async () => ({}))
  const attempt = {
    id: randomUUID(),
    version: target,
    desktopFrom: from,
    serverFrom: from,
    sha256
  }
  type JournalAttempt = typeof attempt
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the private journal writer under test.
  const writer = update as unknown as { recordAttempt: (entry: JournalAttempt) => Promise<void> }
  await writer.recordAttempt(attempt)
  await expect(writer.recordAttempt({ ...attempt, id: randomUUID() })).rejects.toMatchObject({
    code: 'EEXIST'
  })
  // The first journal is intact and no temporary file remains.
  expect(JSON.parse(await readFile(journal, 'utf8'))).toEqual(attempt)
  expect(await readdir(root)).toEqual(['update.json'])
})

test('a journal whose directory sync fails is unlinked so no unsynced journal survives', async () => {
  const update = new HwWorkCoordinatedUpdate(journal, async () => ({}))
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the private directory sync under test.
  const internals = update as unknown as { fsyncJournalDirectory: () => Promise<void> }
  internals.fsyncJournalDirectory = async () => {
    throw new Error('directory sync refused')
  }
  const attempt = {
    id: randomUUID(),
    version: target,
    desktopFrom: from,
    serverFrom: from,
    sha256
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the private journal writer under test.
  const writer = update as unknown as { recordAttempt: (entry: typeof attempt) => Promise<void> }
  await expect(writer.recordAttempt(attempt)).rejects.toThrow('directory sync refused')
  // The published-but-unsynced journal was best-effort removed; no temporary file remains.
  await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readdir(root)).toEqual([])
})

test('a prepared update is activated only after its journal directory is synced', async () => {
  const server = adapter()
  server.setOfflineBeforeSwitch(true)
  await expect(server.create().allowDesktopInstall(from, target)).rejects.toThrow(
    'before activation'
  )
  server.setOfflineBeforeSwitch(false)
  const update = server.create()
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the private directory sync under test.
  const internals = update as unknown as { fsyncJournalDirectory: () => Promise<void> }
  internals.fsyncJournalDirectory = async () => {
    throw new Error('directory sync refused')
  }
  // An unsynced journal must not drive a cutover: the activation is refused before it begins.
  await expect(update.alignRunningDesktop(target)).rejects.toThrow('directory sync refused')
  expect(server.cutovers()).toBe(0)
  // The prepared journal stays, so a later run whose sync succeeds can still finish it.
  await expect(JSON.parse(await readFile(journal, 'utf8'))).toMatchObject({
    version: target,
    sha256
  })
})
