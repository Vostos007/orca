#!/usr/bin/env node
import { constants } from 'node:fs'
import { copyFile, link, lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { runProcess } from '@orca/process-host'
import { sha256File } from './deployment-adapters.mjs'

const USAGE =
  'Usage: node hw-work-package-stage.mjs <prepare|revalidate> <private-stage-directory> <version> <sha256> [source.deb]'

async function output(program, args) {
  const result = await runProcess({
    program,
    args,
    timeoutMs: 30_000,
    maxOutputBytes: 8_192,
    killOnOutputLimit: true,
    terminationBarrier: true
  })
  if (result.code !== 0 || result.timedOut || result.outputTruncated) {
    throw new Error(`${program} could not verify the Debian package`)
  }
  return result.stdout.trim()
}

async function verifyPackage(path, version, sha256, architecture) {
  if (!(await lstat(path)).isFile() || (await sha256File(path)) !== sha256) {
    throw new Error('Staged archive does not match the pinned SHA-256')
  }
  const fields = await output('/usr/bin/dpkg-deb', [
    '--show',
    '--showformat=${Package}\\n${Version}\\n${Architecture}\\n',
    path
  ])
  if (fields !== `orca-ide\n${version}\n${architecture}`) {
    throw new Error(
      'Archive does not contain the expected orca-ide package, version and architecture'
    )
  }
}

async function sync(path) {
  const file = await open(path, 'r')
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}

async function main(args) {
  const [operation, requestedDirectory, version, sha256, source] = args
  if (
    !['prepare', 'revalidate'].includes(operation) ||
    args.length !== (operation === 'prepare' ? 5 : 4) ||
    !isAbsolute(requestedDirectory) ||
    (source !== undefined && !isAbsolute(source)) ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
    !/^[0-9a-f]{64}$/.test(sha256)
  ) {
    throw new Error(USAGE)
  }
  if (process.platform !== 'linux') {
    throw new Error('HW-work package staging requires Debian-compatible Linux')
  }
  const directory = await realpath(requestedDirectory)
  const info = await lstat(directory)
  const fromLive = relative('/opt/orca-ide', directory)
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o077) !== 0 ||
    (fromLive !== '..' && !fromLive.startsWith('../'))
  ) {
    throw new Error('Use an owner-only staging directory outside /opt/orca-ide')
  }

  const architecture = await output('/usr/bin/dpkg', ['--print-architecture'])
  if (!['amd64', 'arm64'].includes(architecture)) {
    throw new Error('Unsupported Orca Debian package architecture')
  }
  const archive = join(directory, `orca-ide-${version}-${architecture}-${sha256}.deb`)
  if (operation === 'prepare') {
    const temporaryDirectory = await mkdtemp(join(directory, '.incoming-'))
    try {
      const copy = join(temporaryDirectory, 'candidate.deb')
      await copyFile(source, copy, constants.COPYFILE_EXCL)
      await verifyPackage(copy, version, sha256, architecture)
      await sync(copy)
      try {
        await link(copy, archive)
      } catch (error) {
        if (error.code !== 'EEXIST') {
          throw error
        }
      }
      await sync(directory)
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true })
    }
  }
  await verifyPackage(archive, version, sha256, architecture)
  console.log(JSON.stringify({ archive, version, architecture, sha256 }))
}

try {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--help') {
    console.log(USAGE)
  } else {
    await main(args)
  }
} catch (error) {
  console.error(`HW-work package staging refused: ${error.message}`)
  process.exitCode = 1
}
