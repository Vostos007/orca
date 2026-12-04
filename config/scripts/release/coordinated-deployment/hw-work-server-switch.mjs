#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { runProcess } from '@orca/process-host'
import { isReleaseVersion, sha256File } from './deployment-adapters.mjs'
import { requireSwitch, switchTransaction } from './hw-work-server-switch-transaction.mjs'

const SCRIPT = import.meta.filename
const STAGER = join(import.meta.dirname, 'hw-work-package-stage.mjs')
const USAGE =
  'Usage: node hw-work-server-switch.mjs <switch|recover|rollback> /absolute/config.json <deployment-id>'
const SHA256 = /^[a-f0-9]{64}$/
const ENV = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }

async function trusted(path, directory) {
  requireSwitch(
    typeof path === 'string' && isAbsolute(path) && resolve(path) === path,
    'Use canonical absolute paths in the switch configuration'
  )
  for (let entry = path; ; entry = dirname(entry)) {
    const info = await lstat(entry)
    requireSwitch(
      (entry !== path || directory ? info.isDirectory() : info.isFile()) &&
        info.uid === 0 &&
        (info.mode & 0o022) === 0,
      `Unprotected switch path: ${entry}`
    )
    if (dirname(entry) === entry) {
      return
    }
  }
}

async function invoke(program, args, options) {
  return runProcess({
    program,
    args,
    env: ENV,
    cwd: '/',
    maxOutputBytes: 16_384,
    killOnOutputLimit: true,
    terminationBarrier: true,
    ...options
  })
}

async function main(args) {
  const locked = args[0] === '--locked'
  const [operation, configPath, id] = locked ? args.slice(2) : args
  requireSwitch(
    args.length === (locked ? 5 : 3) &&
      ['switch', 'recover', 'rollback'].includes(operation) &&
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id ?? ''),
    USAGE
  )
  requireSwitch(
    process.platform === 'linux' && process.getuid() === 0,
    'The HW-work server switch requires Debian-compatible Linux and root-owned state'
  )
  await trusted(configPath, false)
  const bytes = await readFile(configPath)
  const config = JSON.parse(bytes)
  requireSwitch(
    typeof config.pointer === 'string' &&
      resolve(config.pointer) === config.pointer &&
      isReleaseVersion(config.version) &&
      SHA256.test(config.sha256 ?? '') &&
      SHA256.test(config.serverSha256 ?? '') &&
      Array.isArray(config.workloads) &&
      config.workloads.every((name) => typeof name === 'string' && name.trim() === name && name),
    'Configure a protected release pointer, pinned package and server digests, and enrolled workloads'
  )
  const directory = dirname(config.pointer)
  requireSwitch(!locked || args[1] === directory, 'Release directory changed while taking the lock')
  await trusted(directory, true)
  await trusted(config.stageDirectory, true)
  await trusted(config.authority, false)
  const configHash = createHash('sha256')
    .update(bytes)
    .update(await sha256File(config.authority))
    .digest('hex')
  if (!locked) {
    const result = await invoke(
      '/usr/bin/flock',
      [
        '--nonblock',
        '--conflict-exit-code',
        '75',
        '--no-fork',
        directory,
        process.execPath,
        SCRIPT,
        '--locked',
        directory,
        ...args
      ],
      { timeoutMs: 600_000 }
    )
    if (result.stdout) {
      process.stdout.write(result.stdout)
    }
    if (result.stderr) {
      process.stderr.write(result.stderr)
    }
    requireSwitch(result.code !== 75, 'Another server switch holds the release-directory lock')
    requireSwitch(
      result.code === 0 && !result.timedOut && !result.outputTruncated,
      'Switch did not complete; preserve the journal and use the original deployment ID'
    )
    return
  }
  const record = await switchTransaction({
    operation,
    id,
    configHash,
    journal: join(directory, '.orca-server-switch.json'),
    pointer: config.pointer,
    workloads: config.workloads,
    candidate: async () => {
      const result = await invoke(
        process.execPath,
        [
          STAGER,
          'stage-slot',
          config.stageDirectory,
          config.version,
          config.sha256,
          config.serverSha256
        ],
        { timeoutMs: 210_000 }
      )
      requireSwitch(
        result.code === 0 && !result.timedOut && !result.outputTruncated,
        `Pinned package verification failed${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`
      )
      const receipt = JSON.parse(result.stdout)
      await trusted(receipt.slot, true)
      return receipt
    },
    authority: async (action, request) => {
      const result = await invoke(config.authority, [action], {
        input: JSON.stringify(request),
        timeoutMs: 45_000
      })
      requireSwitch(
        result.code === 0 && !result.timedOut && !result.outputTruncated,
        `Host authority did not confirm ${action}`
      )
      return JSON.parse(result.stdout)
    }
  })
  console.log(JSON.stringify(record))
}

try {
  if (process.argv.length === 3 && process.argv[2] === '--help') {
    console.log(USAGE)
  } else {
    await main(process.argv.slice(2))
  }
} catch (error) {
  console.error(`HW-work server switch refused: ${error.message}`)
  process.exitCode = 1
}
