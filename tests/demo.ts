import { setTimeout as delay } from 'node:timers/promises'
import { demoToken } from '../packages/runtime.ts'

const applications = process.env.APPLICATIONS_URL!
const exams = process.env.EXAMINATIONS_URL!
const results = process.env.RESULTS_URL!
const scanner = process.env.SCANNING_URL!
const operator = demoToken('operator', 'operator')
const examId = process.env.EXAM_ID ?? 'demo'
const size = Number(process.env.DEMO_SIZE ?? 6)
if (!Number.isInteger(size) || size < 3 || size > 3000) throw new Error('Choose 3 to 3000 candidates')
const examPath = '/exams/' + encodeURIComponent(examId)
async function request(url: string, token: string, method = 'GET', body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw new Error(method + ' ' + url + ' ' + res.status + ' ' + (await res.text()))
  return res.json()
}
async function wait(check: () => Promise<boolean>) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return
    await delay(1000)
  }
  throw new Error('Demo workflow timed out for ' + examId)
}
for (const base of [applications, exams, results, scanner, process.env.PAYMENT_URL!]) {
  await wait(async () =>
    fetch(base + '/health')
      .then((r) => r.ok)
      .catch(() => false),
  )
}
const progress = () => request(results + examPath + '/progress', operator)
if (!(await progress()).publication) {
  const candidates = Array.from({ length: size }, (_, i) => (i === 0 ? 'demo-candidate' : 'demo-' + i))
  const dob = '2000-01-01'
  for (const candidate of candidates) {
    const token = demoToken('candidate', candidate)
    await request(applications + '/applications', token, 'POST', {
      examId,
      dob,
      preferences: ['Central', 'North', 'South'],
    })
    await request(applications + '/applications/' + examId + '/pay', token, 'POST')
  }
  await request(applications + examPath + '/admissions/close', operator, 'POST')
  await wait(async () => {
    const eligibility = await request(exams + examPath + '/eligibility', operator)
    return eligibility.count === size && eligibility.closedCount === size
  })
  const existing = await fetch(exams + examPath + '/allocation', {
    headers: { authorization: 'Bearer ' + operator },
  })
  if (existing.status === 404) {
    await request(exams + examPath + '/inventory', operator, 'PUT', {
      seats: candidates.map((_, i) => ({
        centre: 'Board College',
        district: 'Central',
        shift: (i % 3) + 1,
        number: Math.floor(i / 3) + 1,
        accessible: true,
        scribe: false,
      })),
    })
    await request(exams + examPath + '/allocation', operator, 'POST', { expectedCandidates: size })
  }
  await wait(
    async () => (await request(exams + examPath + '/allocation', operator)).assignments.length === size,
  )
  const { assignments } = await request(exams + examPath + '/allocation', operator)
  const manifest = {
    candidates: assignments.map((a: { candidateId: string; seat: { shift: number } }) => ({
      candidateId: a.candidateId,
      shift: a.seat.shift,
      dob,
    })),
  }
  await wait(async () => {
    const reply = await fetch(results + examPath + '/attendance', {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + operator, 'content-type': 'application/json' },
      body: JSON.stringify(manifest),
    })
    if (reply.status === 409) return false
    if (!reply.ok) throw new Error('Attendance failed: ' + (await reply.text()))
    return true
  })
  for (let i = 0; i < size; i += 100) {
    const sheets = candidates
      .slice(i, i + 100)
      .map((candidateId, j) => ({ candidateId, answers: 'A'.repeat(80 + ((i + j) % 71)).padEnd(150, 'B') }))
    await request(scanner + '/batches', demoToken('hub', 'hub'), 'POST', { examId, sheets })
  }
  const key = Array.from({ length: 150 }, () => ['A'])
  if (!(await progress()).scored.includes(1)) {
    await request(results + examPath + '/keys/1', operator, 'PUT', {
      shifts: { 1: key, 2: key, 3: key },
      reason: 'Published board key',
      final: true,
    })
    await wait(async () => (await progress()).scored.includes(1))
  }
  await request(results + examPath + '/publication', operator, 'POST', {
    version: 1,
    expectedCount: size,
    at: '2026-01-01T00:00:00Z',
  })
}
console.log(JSON.stringify({ examId, published: true, candidates: (await progress()).candidates }))
