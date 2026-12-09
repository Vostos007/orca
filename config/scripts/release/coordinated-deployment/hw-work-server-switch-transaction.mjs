import { randomUUID } from 'node:crypto'
import { readFile, readlink } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { checkpoint, replacePointer } from './deployment-checkpoint.mjs'
import { assertHwWorkDrained } from './hw-work-drain.mjs'

export function requireSwitch(condition, message) {
  if (!condition) {
    throw new Error(message)
  }
}

async function readHistory(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return {}
  }
}

function healthy(observation, release) {
  return (
    observation.rpcReady === true &&
    observation.hwRunReady === true &&
    typeof observation.incumbentId === 'string' &&
    observation.incumbentId.length > 0 &&
    observation.slot === release.slot &&
    observation.serverSha256 === release.serverSha256
  )
}

export async function switchTransaction({
  operation,
  id,
  configHash,
  journal,
  pointer,
  workloads,
  candidate,
  authority
}) {
  const history = await readHistory(journal)
  const pending = Object.values(history).find((entry) => entry.phase !== 'complete')
  let record = Object.hasOwn(history, id) ? history[id] : null
  const advance = async (phase) => {
    record.phase = phase
    await checkpoint(journal, { ...history, [id]: record })
  }
  const current = async () => resolve(dirname(pointer), await readlink(pointer))
  const inspect = async () => {
    const status = await authority('observe', record)
    requireSwitch(status.quiescent === true, 'Host authority has an unresolved operation')
    requireSwitch(
      status.fenceId === null || status.fenceId === record.leaseId,
      'A different restart fence is held'
    )
    return status
  }
  const fenced = (status) => {
    requireSwitch(
      status.fenceId === record.leaseId,
      'Persistent restart/admission fence is missing'
    )
  }
  const finish = async (status) => {
    const target = record.result === 'switched' ? record.candidate : record.incumbent
    requireSwitch(
      (await current()) === target.slot &&
        healthy(status, target) &&
        (record.result !== 'switched' || status.incumbentId !== record.incumbent.incumbentId) &&
        (record.result !== 'unchanged' || status.incumbentId === record.incumbent.incumbentId),
      'Could not verify the intended serving release and process identity'
    )
    if (record.phase !== 'verified') {
      if (record.phase !== 'intent') {
        fenced(status)
      }
      record.verifiedProcess = status.incumbentId
      await advance('verified')
    }
    requireSwitch(
      record.verifiedProcess === status.incumbentId,
      'Verified process changed during recovery'
    )
    if (status.fenceId !== null) {
      await authority('release', record)
      status = await inspect()
    }
    requireSwitch(
      status.fenceId === null &&
        healthy(status, target) &&
        status.incumbentId === record.verifiedProcess &&
        (await current()) === target.slot,
      'Could not confirm fence release with the same verified process'
    )
    await advance('complete')
    return record
  }

  if (operation !== 'switch') {
    requireSwitch(
      record?.configHash === configHash && (!pending || pending.id === id),
      'Recovery requires the original deployment ID and unchanged configuration'
    )
    if (record.phase === 'complete') {
      requireSwitch(operation === 'recover', 'Completed switches cannot be replayed')
      return record
    }
    const status = await inspect()
    if (record.phase === 'verified') {
      requireSwitch(operation === 'recover', 'Recover the verified transaction instead')
      return finish(status)
    }
    if (operation === 'rollback') {
      fenced(status)
      requireSwitch(
        (record.phase === 'switching' || record.phase === 'rolling-back') &&
          status.incumbentId === null &&
          [record.incumbent.slot, record.candidate.slot].includes(await current()),
        'Rollback requires a fenced, confirmed stopped service; no action was replayed'
      )
      if (record.phase !== 'rolling-back') {
        await advance('rolling-back')
      }
      if ((await current()) !== record.incumbent.slot) {
        await replacePointer(pointer, record.incumbent.slot)
      }
      await authority('start', { ...record, target: record.incumbent })
      record.result = 'rolled-back'
      return finish(await inspect())
    }
    if (
      record.phase === 'intent' ||
      (record.phase === 'switching' && status.incumbentId === record.incumbent.incumbentId)
    ) {
      record.result = 'unchanged'
    } else {
      record.result = record.phase === 'rolling-back' ? 'rolled-back' : 'switched'
    }
    return finish(status)
  }

  requireSwitch(
    !pending && !record,
    'Recover the pending deployment; deployment IDs cannot be reused'
  )
  const target = await candidate()
  const incumbent = await authority('observe', { id })
  requireSwitch(
    incumbent.quiescent === true &&
      incumbent.fenceId === null &&
      isAbsolute(incumbent.slot ?? '') &&
      incumbent.slot === (await current()) &&
      /^[a-f0-9]{64}$/.test(incumbent.serverSha256 ?? '') &&
      healthy(incumbent, incumbent) &&
      incumbent.slot !== target.slot,
    'Could not pin the incumbent release, or a restart fence already exists'
  )
  record = {
    id,
    configHash,
    leaseId: randomUUID(),
    candidate: target,
    incumbent: {
      slot: incumbent.slot,
      serverSha256: incumbent.serverSha256,
      incumbentId: incumbent.incumbentId
    }
  }
  await advance('intent')
  const evidence = await authority('fence', record)
  const held = await inspect()
  fenced(held)
  requireSwitch(
    healthy(held, incumbent) &&
      held.incumbentId === incumbent.incumbentId &&
      (await current()) === incumbent.slot,
    'Incumbent changed under the fence'
  )
  assertHwWorkDrained(
    { deploymentId: id, incumbentId: incumbent.incumbentId, leaseId: record.leaseId, workloads },
    evidence
  )
  await advance('switching')
  await authority('stop', record)
  const stopped = await inspect()
  fenced(stopped)
  requireSwitch(
    stopped.incumbentId === null && (await current()) === incumbent.slot,
    'Incumbent exit or release pointer could not be confirmed'
  )
  await replacePointer(pointer, target.slot)
  await authority('start', { ...record, target })
  record.result = 'switched'
  return finish(await inspect())
}
