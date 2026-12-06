import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { demoToken } from '../../packages/runtime.ts'
import { encodeSheet } from '../../simulators/scanning/image.ts'
import { sha256 } from './sheet-image.ts'

const results = process.env.RESULTS_URL ?? 'http://localhost:4103'
const scanner = process.env.SCANNING_URL ?? 'http://localhost:4202'

export async function run(number: number, seed: string) {
  assert.ok(number === 7 || number === 10)
  const exam = `scenario-${number}-${randomUUID()}`
  const prefix = '/exams/' + exam
  const call = async (
    role: string,
    id: string,
    base: string,
    path: string,
    method: string,
    body?: unknown,
    status?: number,
  ) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: 'Bearer ' + demoToken(role, id),
        'content-type': 'application/json',
        'x-correlation-id': exam,
      },
      body: JSON.stringify(body),
    })
    const content = await r.text()
    if (status !== undefined) assert.equal(r.status, status, method + ' ' + path + ' ' + content)
    else assert.ok(r.ok, method + ' ' + path + ' ' + r.status + ' ' + content)
    return content ? JSON.parse(content) : undefined
  }
  const admin = (path: string, method = 'GET', body?: unknown, status?: number) =>
    call('operator', 'board', results, prefix + path, method, body, status)
  const candidate = (id: string, status?: number, requester = id) =>
    call(
      'candidate',
      requester,
      results,
      prefix + '/results/' + encodeURIComponent(id),
      'GET',
      undefined,
      status,
    )
  const count = number === 10 ? 6 : 3
  const roster = Array.from({ length: count }, (_, i) => ({
    candidateId: `s${sha256(Buffer.from(seed)).slice(0, 8)}-${i}`,
    shift: number === 10 ? 1 + Math.floor(i / 2) : i + 1,
    dob: `2000-01-0${i + 1}`,
  }))
  await admin('/attendance', 'PUT', { candidates: roster }, 409)
  await admin('/attendance', 'PUT', { candidates: roster, source: 'external' })
  const answers = ['A', '-', 'A', 'B', 'A', 'C']
  const sheets = roster.map((r, i) => ({ candidateId: r.candidateId, answers: answers[i]!.repeat(150) }))
  const upload = (hub: string, stopAfterBytes?: number) =>
    call('hub', hub, scanner, '/batches', 'POST', { examId: exam, sheets, stopAfterBytes })
  async function waitFor(check: () => Promise<boolean>) {
    const end = Date.now() + 90000
    do {
      if (await check()) return
      await new Promise((resolve) => setTimeout(resolve, 200))
    } while (Date.now() < end)
    throw new Error('Scenario timed out: ' + JSON.stringify(await admin('/progress')))
  }
  async function accepted(hub: string, id: string) {
    await waitFor(async () => {
      const status = await call('hub', hub, results, '/uploads/' + id, 'GET')
      assert.notEqual(status.state, 'rejected', status.error)
      return status.state === 'accepted'
    })
  }
  if (number === 7) {
    const half = await upload('north-hub', 1024)
    assert.equal(half.received, 1024)
    await call('hub', 'south-hub', results, '/uploads/' + half.id, 'GET', undefined, 404)
    await call(
      'hub',
      'north-hub',
      results,
      `/uploads/${half.id}/chunks/1024`,
      'PUT',
      { data: 'QQ==', sha256: '0'.repeat(64) },
      422,
    )
    const resumed = await upload('north-hub')
    assert.equal(resumed.id, half.id)
    assert.equal(resumed.resumedFrom, 1024)
    await accepted('north-hub', resumed.id)
    const replay = await upload('south-hub')
    await accepted('south-hub', replay.id)
    const again = await upload('south-hub')
    assert.equal(again.id, replay.id)
    assert.equal(again.resumedFrom, again.size)
    const manifest = await admin('/sheets')
    assert.deepEqual(
      manifest,
      sheets.map((s) => ({ candidateId: s.candidateId, imageHash: sha256(encodeSheet(s.answers)) })),
    )
    const progress = await admin('/progress')
    assert.equal(progress.conflicts, 0)
    assert.equal(progress.sheets, count)
    return { exam, received: resumed.received, sheets: count }
  }

  const provisional = Object.fromEntries(
    [1, 2, 3].map((shift) => [shift, Array.from({ length: 150 }, () => ['A'])]),
  )
  const revised = structuredClone(provisional)
  revised[1]![0] = ['B']
  revised[1]![1] = ['A', 'B']
  revised[2]![2] = ['D']
  revised[2]![3] = []
  const at = '2030-03-15T04:30:00.000Z'
  await admin('/clock', 'PUT', { at: '2030-03-15T04:29:59.999Z' })
  await admin('/keys/1', 'PUT', { shifts: provisional, reason: 'Provisional', final: false })
  await admin('/publication', 'POST', { at, version: 1, expectedCount: count }, 409)
  await accepted('north-hub', (await upload('north-hub')).id)
  await waitFor(async () => (await admin('/progress')).scored.includes(1))
  await admin('/keys/2', 'PUT', {
    shifts: revised,
    reason: 'Three answers amended, one question dropped',
    final: true,
  })
  await waitFor(async () => (await admin('/progress')).scored.includes(2))
  const progress = await admin('/progress')
  assert.equal(progress.marks, 2 * count)
  await admin('/publication', 'POST', { at, version: 2, expectedCount: count })
  await candidate(roster[0]!.candidateId, 404)
  await admin('/clock', 'PUT', { at })
  const raw = [148.75, 0, 148.75, -36.25, 150, -37.5]
  const old = [150, 0, 150, -37.5, 150, -37.5]
  for (const [i, r] of roster.entries()) {
    const mark = await candidate(r.candidateId)
    assert.equal(mark.version, 2)
    assert.equal(mark.raw, raw[i])
    assert.equal(mark.previous.raw, old[i])
    assert.equal(mark.normalised, i % 2 ? -25.45 : 150.03)
    assert.equal(mark.previous.normalised, i % 2 ? -25.89 : 150.89)
    assert.equal(mark.imageHash, sha256(encodeSheet(sheets[i]!.answers)))
    assert.equal(mark.changes.length, r.shift === 3 ? 0 : 2)
  }
  await candidate(roster[0]!.candidateId, 403, roster[1]!.candidateId)
  return { exam, version: 2, count, candidates: roster.map((r) => r.candidateId) }
}
