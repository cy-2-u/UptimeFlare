import test from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../src/engine'
import { settings } from '../src/config'
import { stateKey, type State } from '../src/types'
import { Kernel, Network } from './kernel'

const monitor = { id: 'site', name: '站点', target: 'https://example.com', group: '核心服务', timeout: 3000, intervalMinutes: 10 }

test('a redirected endpoint spends the budget per hop and retries on HTTP failure', async t => {
  const storage = new Kernel(); t.after(() => storage.close())
  const network = new Network()
  const requests: string[] = []
  network.fetch = async input => {
    requests.push(String(input))
    return String(input).endsWith('/ok') ? new Response('ok') : new Response(null, { status: 302, headers: { location: '/ok' } })
  }
  await storage.put({ monitors: [monitor] })
  const engine = new Engine(storage, network, settings)
  await engine.run()
  assert.deepEqual(requests, ['https://example.com', 'https://example.com/ok'])
  assert.equal((await storage.get<State>(stateKey('site')))!.up, true)
})

test('budget exhaustion defers work instead of manufacturing an outage', async t => {
  const storage = new Kernel(); t.after(() => storage.close())
  const network = new Network()
  await storage.put({ monitors: Array.from({ length: 45 }, (_, i) => ({ ...monitor, id: `m${i}` })) })
  const engine = new Engine(storage, network, settings)
  await engine.run()
  assert.equal(network.checks.length, 40)
  assert.equal((await engine.snapshot()).monitors.filter(m => m.up === null).length, 5)
  assert.equal(network.notices.length, 0)
  assert.equal(storage.alarm, network.now() + 1000)
  await engine.run()
  assert.equal(network.checks.length, 45)
  assert.equal((await engine.snapshot()).up, 45)
})

test('outage storms batch persistent notifications below the per-invocation limit', async t => {
  const storage = new Kernel(); t.after(() => storage.close())
  const network = new Network()
  await storage.put({ monitors: Array.from({ length: 25 }, (_, i) => ({ ...monitor, id: `m${i}` })) })
  const engine = new Engine(storage, network, settings)
  let batches = 0
  do {
    network.statuses = Array(80).fill(503)
    const before = network.requests.length
    await engine.run()
    assert.ok(network.requests.length - before <= 50)
    batches++
  } while ((await engine.snapshot()).down < 25 || (await storage.get<any[]>('notices'))?.length)
  assert.equal(network.notices.length, 25)
  assert.ok(batches >= 3)
})

test('a queued backlog drains without new events: 25 old notices leave in 10/10/5', async t => {
  const storage = new Kernel(); t.after(() => storage.close())
  const network = new Network()
  const engine = new Engine(storage, network, settings)
  // Seed the queue with 25 stale notices; no monitor ever produces a new one.
  // Zero-padded ids keep the per-URL assertion free of prefix collisions.
  const stale = Array.from({ length: 25 }, (_, i) => ({ monitor, up: false, start: 1, time: i, reason: `stale-${String(i).padStart(2, '0')}` }))
  await storage.put({ notices: stale })
  const remaining: number[] = [25]
  let round = 0
  while ((await storage.get<any[]>('notices'))!.length > 0) {
    network.statuses = [200] // monitors stay healthy: zero new notices
    await engine.run()
    const queue = ((await storage.get<any[]>('notices')) ?? []).length
    remaining.push(queue)
    if (++round > 5) throw new Error('backlog did not drain: ' + JSON.stringify(remaining))
  }
  // Exactly three sending rounds; the persisted queue shrinks 25 → 15 → 5 → 0.
  assert.equal(round, 3)
  assert.deepEqual(remaining, [25, 15, 5, 0])
  // Each of the 25 distinct events went out exactly once (URLs carry the reason).
  assert.equal(network.notices.length, 25)
  for (let i = 0; i < 25; i++) assert.equal(network.notices.filter(url => url.includes(`stale-${String(i).padStart(2, '0')}`)).length, 1)
})

test('a paused (blank-webhook) queue must not re-arm the alarm every second', async t => {
  const storage = new Kernel(); t.after(() => storage.close())
  const network = new Network()
  // Zero monitors: the only work in every round is the queued notice.
  await storage.put({ monitors: [], notices: [{ monitor, up: false, start: 1, time: 1, reason: 'paused' }] })
  const blank = new Engine(storage, network, { ...settings, webhook: '' })
  // Round 1: nothing sent, queue intact, and the alarm lands on the next 10-min
  // tick — not 1 second away. The buggy condition armed +1000ms here.
  await blank.run()
  assert.equal(((await storage.get<any[]>('notices')) ?? []).length, 1)
  assert.ok(storage.alarm! >= network.now() + 600000, 'blank-webhook backlog must not continue at 1s (alarm: ' + storage.alarm + ')')
  assert.equal(network.notices.length, 0)
  // Once a webhook is configured, the backlog drains immediately.
  const live = new Engine(storage, network, settings)
  await live.run()
  assert.deepEqual(await storage.get<any[]>('notices'), [])
  assert.equal(network.notices.length, 1)
})

test('an overflowing notice queue keeps the newest 200 so one write cannot breach the storage wall', async t => {
  const storage = new Kernel(); t.after(() => storage.close())
  const network = new Network()
  // Queue order is head = newest (the next batch to send), tail = oldest.
  const stale = Array.from({ length: 210 }, (_, i) => {
    const index = 209 - i
    return { monitor, up: false, start: 1, time: index, reason: `old-${String(index).padStart(3, '0')}` }
  })
  await storage.put({ notices: stale, monitors: [monitor] })
  const engine = new Engine(storage, network, { ...settings, webhook: '' })
  await engine.run()
  // The queue keeps its newest 200 from the head; the 10 oldest at the tail
  // are shed, so a later replay still leads with recent events. The round's
  // state writes land even at the cap — an unbounded queue used to breach the
  // DO's 8MB value wall and take state and lastUpdate down with it.
  const queue = (await storage.get<any[]>('notices'))!
  assert.equal(queue.length, 200)
  assert.equal(queue[0].reason, 'old-209')
  assert.equal(queue[199].reason, 'old-010')
  assert.ok(await storage.get('lastUpdate'))
})

test('a fresh outage jumps the queue: new notices send before the stored backlog', async t => {
  const storage = new Kernel(); t.after(() => storage.close())
  const network = new Network()
  // A paused queue holds 200 old notices (head = newest); then a new monitor goes down.
  const stale = Array.from({ length: 200 }, (_, i) => {
    const index = 199 - i
    return { monitor: { ...monitor, id: `old${String(index).padStart(3, '0')}` }, up: false, start: 1, time: index, reason: `old-${String(index).padStart(3, '0')}` }
  })
  const fresh = { ...monitor, id: 'fresh', name: '新站' }
  await storage.put({ notices: stale, monitors: [fresh] })
  const engine = new Engine(storage, network, { ...settings, webhook: '' })
  network.statuses = [503, 503]
  await engine.run() // paused: the fresh notice joins the queue, nothing sends
  const queue = (await storage.get<any[]>('notices'))!
  assert.equal(queue.length, 200)
  assert.equal(queue[0].monitor.id, 'fresh') // the fresh event keeps a head seat
  // The seat comes from the oldest tail (old-000), never the newest stored
  // backlog (old-199) — overflow must not evict the next-most-recent event.
  assert.equal(queue[1].reason, 'old-199')
  assert.equal(queue[199].reason, 'old-001')
  // A replay ships newest-first: the fresh outage must lead batch one, not
  // wait behind 200 stale notices (its value decays by the minute).
  const live = new Engine(storage, network, settings)
  await live.run()
  assert.ok(network.notices[0].includes(encodeURIComponent('新站')), 'fresh notice must lead batch one')
})

test('a dead webhook consumes nothing: the notice stays queued and rides the next tick', async t => {
  const storage = new Kernel(); t.after(() => storage.close())
  const network = new Network()
  network.hookStatuses = [503]
  await storage.put({ monitors: [], notices: [{ monitor, up: false, start: 1, time: 1, reason: 'down' }] })
  const engine = new Engine(storage, network, settings)
  const started = network.now()
  await engine.run()
  // The failed send is not consumed, and the alarm re-anchors to the tick —
  // no 1s continuation churn while the webhook is down.
  assert.equal(network.notices.length, 1)
  assert.equal(((await storage.get<any[]>('notices')) ?? []).length, 1)
  assert.equal(storage.alarm, started + 600000)
  // The moment the webhook recovers, the queued notice delivers.
  network.hookStatuses = []
  await engine.run()
  assert.deepEqual(await storage.get<any[]>('notices'), [])
  assert.equal(network.notices.length, 2)
})

test('a mid-batch webhook failure keeps the failed notice and the tail for the continuation round', async t => {
  const storage = new Kernel(); t.after(() => storage.close())
  const network = new Network()
  const stale = Array.from({ length: 12 }, (_, i) => ({ monitor, up: false, start: 1, time: i, reason: `mid-${String(i).padStart(2, '0')}` }))
  await storage.put({ notices: stale })
  network.hookStatuses = [200, 200, 200, 503]
  const engine = new Engine(storage, network, settings)
  await engine.run()
  // Three deliveries land, the fourth fails, and everything from the failure
  // on — the failed notice included — stays queued for the continuation round.
  const queue = (await storage.get<any[]>('notices'))!
  assert.equal(queue.length, 9)
  assert.equal(queue[0].reason, 'mid-03')
  assert.equal(network.notices.length, 4)
  assert.equal(storage.alarm, network.now() + 1000)
})
