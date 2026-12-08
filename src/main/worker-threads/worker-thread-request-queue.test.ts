import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inProcessWorker } from './in-process-worker.test-fixture'
import { WorkerThreadRequestQueue } from './worker-thread-request-queue'

type Request = { id: number; name: string }
type Response = { id: number; name: string }

describe('WorkerThreadRequestQueue abortWhileQueuedOnly', () => {
  it('withdraws only the queued call; the running one finishes on the same worker', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const { factory, controls } = inProcessWorker<Request>(async (request) => {
      if (request.name === 'running') {
        await gate
      }
      return { id: request.id, name: request.name }
    })
    const queue = new WorkerThreadRequestQueue<Request, Response>({
      factory,
      idleTeardownMs: 60_000,
      maxConsecutiveDeaths: 3,
      createUnavailableError: (message) => new Error(message),
      describeTimeout: (ms) => `timeout ${ms}`,
      describeExit: (code) => `exit ${code}`,
      describeCrashLoop: (last) => `crash loop ${last}`,
      onUnavailable: () => {}
    })
    const deadline = new AbortController()
    const running = queue.dispatch(
      (id) => ({ id, name: 'running' }),
      10_000,
      deadline.signal,
      undefined,
      true
    )
    const queued = queue.dispatch(
      (id) => ({ id, name: 'queued' }),
      10_000,
      deadline.signal,
      undefined,
      true
    )
    const queuedOutcome = queued.then(
      () => 'resolved',
      () => 'rejected'
    )

    deadline.abort(new Error('deadline'))
    expect(await queuedOutcome).toBe('rejected')
    release()
    await expect(running).resolves.toMatchObject({ name: 'running' })

    const after = await queue.dispatch((id) => ({ id, name: 'after' }), 10_000)
    expect(after.name).toBe('after')
    expect(controls.spawned).toBe(1)
    queue.dispose()
  })
})

type ControlledWorkerExit = { release: () => void }

/** A worker whose exit the test holds back, so a retirement is provably still in flight. */
function factoryWithHeldExit(spawned: { count: number }, heldExits: ControlledWorkerExit[]) {
  return () => {
    spawned.count += 1
    const listeners = new Map<string, Set<(arg?: unknown) => void>>()
    return {
      on(event: string, listener: (arg?: unknown) => void) {
        const set = listeners.get(event) ?? new Set()
        set.add(listener)
        listeners.set(event, set)
        return this
      },
      off(event: string, listener: (arg?: unknown) => void) {
        listeners.get(event)?.delete(listener)
        return this
      },
      removeAllListeners() {
        listeners.clear()
      },
      unref() {},
      postMessage(request: { id: number; name: string }) {
        setImmediate(() =>
          listeners.get('message')?.forEach((fn) => fn({ id: request.id, name: request.name }))
        )
      },
      terminate() {
        return new Promise<number>((resolve) => {
          heldExits.push({
            release: () => {
              listeners.get('exit')?.forEach((fn) => fn(1))
              resolve(1)
            }
          })
        })
      }
    }
  }
}

describe('WorkerThreadRequestQueue retiring-worker boundary', () => {
  beforeEach(() => {
    // Only the idle and deadline timers are synthetic: worker replies keep the real event loop.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('waits out a retirement that starts exactly at idleTeardownMs instead of failing the call', async () => {
    const spawned = { count: 0 }
    const heldExits: ControlledWorkerExit[] = []
    const factory = factoryWithHeldExit(spawned, heldExits)
    const queue = new WorkerThreadRequestQueue<Request, Response>({
      factory,
      idleTeardownMs: 100,
      maxConsecutiveDeaths: 3,
      createUnavailableError: (message) => new Error(message),
      describeTimeout: (ms) => `timeout ${ms}`,
      describeExit: (code) => `exit ${code}`,
      describeCrashLoop: (last) => `crash loop ${last}`,
      onUnavailable: () => {},
      awaitRetirement: true
    })
    try {
      const first = await queue.dispatch((id) => ({ id, name: 'first' }), 10_000)
      expect(first.name).toBe('first')
      // The idle timer fires at exactly the boundary and starts the worker's retirement.
      await vi.advanceTimersByTimeAsync(100)
      expect(queue.isRetiring).toBe(true)
      // A call landing in that instant used to fail with "previous worker still exiting".
      const boundary = queue.dispatch((id) => ({ id, name: 'boundary' }), 10_000)
      const outcome = boundary.then(
        (reply) => `resolved:${reply.name}`,
        (error: Error) => `rejected:${error.message}`
      )
      // The retiring worker finally exits; the queued call runs on its replacement.
      heldExits[0]?.release()
      expect(await outcome).toBe('resolved:boundary')
      expect(spawned.count).toBe(2)
    } finally {
      queue.dispose()
      vi.useRealTimers()
      for (const held of heldExits.splice(0)) {
        held.release()
      }
    }
  })
})
