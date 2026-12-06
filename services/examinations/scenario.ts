import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { demoToken } from '../../packages/runtime.ts'
import type { Assignment, Seat } from './allocation.ts'

const applications = process.env.APPLICATIONS_URL ?? 'http://localhost:4101'
const exams = process.env.EXAMINATIONS_URL ?? 'http://localhost:4102'
const operator = () => demoToken('operator', 'operator')
const candidate = (id: string) => demoToken('candidate', id)

async function request(url: string, token: string, method = 'GET', body?: unknown) {
  return fetch(url, {
    method,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  })
}

async function json(url: string, token: string, method = 'GET', body?: unknown) {
  const response = await request(url, token, method, body)
  if (!response.ok)
    throw new Error(method + ' ' + url + ' returned ' + response.status + ' ' + (await response.text()))
  return response.json()
}

async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string) {
  const deadline = Date.now() + 180000
  do {
    const value = await read()
    if (accept(value)) return value
    await delay(125)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

export async function run(number: number, seed: string) {
  if (![2, 4].includes(number)) throw new Error('Expected scenario 2 or 4')
  const seedBytes = createHash('sha256').update(seed).digest()
  const examId = 's' + number + '-' + seedBytes.toString('hex', 0, 4) + '-' + randomUUID().slice(0, 8)
  const base = exams + '/exams/' + examId
  const districts = ['Chittoor', 'Nellore', 'Anantapur']
  const seats: Seat[] = []
  const people = []
  const size = Number(process.env.ALLOCATION_FIXTURE_SIZE ?? 30)
  if (!Number.isSafeInteger(size) || size < 6 || size > 3000)
    throw new Error('ALLOCATION_FIXTURE_SIZE must be between 6 and 3000')
  for (let i = 0; i < size; i++) {
    const district = (i + seedBytes[0]!) % 3
    const preferences = [districts[district]!, districts[(district + 1) % 3]!, districts[(district + 2) % 3]!]
    const accessible = i % 5 === 0
    const scribe = i % 10 === 0
    const candidateId = 'roll-' + String(i + 1).padStart(4, '0')
    people.push({ candidateId, preferences, accessible, scribe })
    seats.push({
      centre: 'Hall-' + district,
      district: preferences[0]!,
      shift: (i % 3) + 1,
      number: i + 1,
      accessible,
      scribe,
    })
  }
  const candidates = new Map(people.map((p) => [p.candidateId, p]))
  for (const person of people) {
    await json(applications + '/waivers/' + examId + '/' + person.candidateId, operator(), 'PUT')
    await json(applications + '/applications', candidate(person.candidateId), 'POST', {
      examId,
      preferences: person.preferences,
      accessible: person.accessible,
      scribe: person.scribe,
      dob: '2001-01-12',
    })
  }
  await json(applications + '/exams/' + examId + '/admissions/close', operator(), 'POST')
  await until(
    () => json(base + '/eligibility', operator()),
    (data) => data.count === size && data.closedCount === size,
    'closed eligibility projection',
  )
  await json(base + '/inventory', operator(), 'PUT', {
    seats: number === 2 ? seats.slice(1) : [...seats].reverse(),
  })
  if (number === 4)
    await json(base + '/faults/card-crash', operator(), 'POST', { afterReady: Math.floor(size / 2) })
  const start = () => json(base + '/allocation', operator(), 'POST', { expectedCandidates: size })
  await Promise.all([start(), start()])
  const allocation = () => json(base + '/allocation', operator())
  if (number === 2) {
    const shortage = await until(allocation, (d) => d.state === 'shortage', 'capacity shortage')
    assert.equal(shortage.assignments.length, 0)
    await json(base + '/inventory', operator(), 'PUT', { seats: [...seats].reverse() })
  }
  const first = await until(allocation, (d) => d.state !== 'queued', 'allocation')
  assert.equal(first.state, 'allocated')
  const assignments = first.assignments as Assignment[]
  assert.equal(assignments.length, size)
  assert.equal(new Set(assignments.map((a) => a.candidateId)).size, size)
  assert.equal(
    new Set(assignments.map((a) => JSON.stringify([a.seat.centre, a.seat.shift, a.seat.number]))).size,
    size,
  )
  for (const { candidateId, seat } of assignments) {
    const person = candidates.get(candidateId)!
    assert(person.preferences.includes(seat.district))
    assert(!person.accessible || seat.accessible)
    assert(!person.scribe || seat.scribe)
    assert(
      seats.some(
        (s) =>
          s.centre === seat.centre &&
          s.shift === seat.shift &&
          s.number === seat.number &&
          s.district === seat.district,
      ),
    )
  }
  await start()
  const replay = await until(allocation, (d) => d.replays > first.replays, 'frozen-input replay')
  assert.equal(replay.digest, first.digest)
  assert.deepEqual(replay.assignments, assignments)
  if (number === 2) return { examId, candidates: size, digest: replay.digest, replays: replay.replays }

  const crash = await until(
    () => json(base + '/faults/card-crash', operator()),
    (d) => !d.armed,
    'card worker SIGKILL',
  )
  assert(candidates.has(crash.candidateId))
  assert(crash.worker && crash.firedAt)
  const tokens = new Set<string>()
  for (const { candidateId, seat } of assignments) {
    const cardUrl = base + '/cards/' + candidateId
    const card = await until(
      () => json(cardUrl, candidate(candidateId)),
      (c) => c.state === 'ready',
      'card for ' + candidateId,
    )
    assert.equal(card.candidateId, candidateId)
    assert.equal(card.centre, seat.centre)
    assert.equal(card.shift, seat.shift)
    assert.equal(card.number, seat.number)
    tokens.add(card.token)
    const response = await request(cardUrl + '/pdf', candidate(candidateId))
    assert.equal(response.status, 200)
    const bytes = Buffer.from(await response.arrayBuffer())
    assert(bytes.subarray(0, 5).equals(Buffer.from('%PDF-')))
    assert(bytes.subarray(-20).includes(Buffer.from('%%EOF')))
    assert(bytes.includes(Buffer.from(candidateId)))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), card.sha256)
    assert.deepEqual(await (await fetch(exams + '/verify/' + card.token)).json(), { valid: true })
  }
  assert.equal(tokens.size, size)
  assert.equal(
    (await request(base + '/cards/' + people[0]!.candidateId + '/pdf', candidate(people[1]!.candidateId)))
      .status,
    403,
  )
  return {
    examId,
    candidates: size,
    cards: tokens.size,
    killedWorker: crash.worker,
    recoveredCandidate: crash.candidateId,
  }
}
