import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { demoToken } from '../../packages/runtime.ts'

const applications = process.env.APPLICATIONS_URL ?? 'http://localhost:4101'
const gateway = process.env.PAYMENT_URL ?? 'http://localhost:4201'
const candidate = 'payment-candidate'
const admin = 'payment-operator'

async function request<T>(
  base: string,
  path: string,
  role: 'operator' | 'candidate',
  id: string,
  method: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(base + path, {
    method,
    headers: {
      authorization: 'Bearer ' + demoToken(role, id),
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  const data = await response.text()
  assert.ok(response.ok, `${method} ${path} returned ${response.status} ${data}`)
  return (
    response.headers.get('content-type')?.includes('application/json') && data ? JSON.parse(data) : undefined
  ) as T
}
type Fee = {
  state: 'pending' | 'paid' | 'waived'
  amountPaise: number
  intentId: string
  chargeId: string | null
  evidenceCount: number
  eligibilityTransitions: number
}
type Ledger = {
  debits: { charge_id: string; amount_paise: number }[]
  deliveries: { due_ms: number; delivered_ms: number | null }[]
}

async function submit(examId: string, id: string) {
  return request<Fee>(applications, '/applications', 'candidate', id, 'POST', {
    examId,
    preferences: ['north', 'east', 'west'],
    dob: '1998-02-14',
  })
}

function api<T>(path: string, method: string, body?: unknown) {
  return request<T>(applications, path, 'candidate', candidate, method, body)
}

function simulator<T>(path: string, method: string, body?: unknown) {
  return request<T>(gateway, path, 'operator', admin, method, body)
}

export async function run(seed: string) {
  const runId = randomUUID()
  const examId = 'payment-' + runId
  const ref = '/applications/' + examId
  const initial = await submit(examId, candidate)
  const intent = initial.intentId
  await simulator('/faults/' + intent, 'POST', {
    loseResponse: true,
    statusOverride: 'pending',
    callbackDelaysMs: [1000, 3601000],
  })
  assert.equal((await api<Fee>(ref + '/pay', 'POST')).state, 'pending')
  assert.equal((await api<Fee>(ref + '/reconcile', 'POST')).state, 'pending')
  const before = await simulator<Ledger>('/ledger/' + intent, 'GET')
  assert.equal(before.debits.length, 1)
  assert.equal(before.debits[0].amount_paise, 50000)

  const first = new Date('2026-12-05T06:00:00Z')
  await Promise.all([
    simulator('/clock/' + intent + '/advance', 'POST', { milliseconds: 1000 }),
    ...Array.from({ length: 6 }, () => api<Fee>(ref + '/pay', 'POST')),
  ])
  const confirmed = await api<Fee>(ref, 'GET')
  assert.equal(confirmed.state, 'paid')
  assert.equal(confirmed.eligibilityTransitions, 1)
  assert.equal(confirmed.chargeId, before.debits[0].charge_id)
  const scheduled = await simulator<Ledger>('/ledger/' + intent, 'GET')
  assert.equal(scheduled.deliveries[0].delivered_ms, 1000)
  assert.equal(scheduled.deliveries[1].delivered_ms, null)
  await simulator('/clock/' + intent + '/advance', 'POST', { milliseconds: 3599999 })
  assert.equal((await simulator<Ledger>('/ledger/' + intent, 'GET')).deliveries[1].delivered_ms, null)
  await simulator('/clock/' + intent + '/advance', 'POST', { milliseconds: 1 })
  assert.equal((await simulator<Ledger>('/ledger/' + intent, 'GET')).deliveries[1].delivered_ms, 3601000)
  assert.equal((await api<Fee>(ref, 'GET')).evidenceCount, confirmed.evidenceCount)
  await simulator('/callbacks/' + intent, 'POST', { status: 'failed', occurredAt: first.toISOString() })
  await api(ref + '/reconcile', 'POST')
  assert.equal((await api<Fee>(ref, 'GET')).state, 'paid')
  assert.equal((await simulator<Ledger>('/ledger/' + intent, 'GET')).debits.length, 1)

  const exempt = 'waived-candidate'
  await request(applications, '/waivers/' + examId + '/' + exempt, 'operator', admin, 'PUT')
  const waived = await submit(examId, exempt)
  assert.equal(waived.state, 'waived')
  assert.equal(waived.amountPaise, 0)
  await request(applications, ref + '/pay', 'candidate', exempt, 'POST')
  assert.equal((await simulator<Ledger>('/ledger/' + waived.intentId, 'GET')).debits.length, 0)

  const numericSeed = createHash('sha256').update(seed).digest().readInt32BE()
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom('pay', 'query', 'duplicate', 'failure', 'lost'), {
        minLength: 3,
        maxLength: 10,
      }),
      async (actions) => {
        const id = 'sequence-' + randomUUID()
        const current = await submit(id, candidate)
        const item = '/applications/' + id
        let debited = false
        let settled = false
        for (const action of actions) {
          if (action === 'pay' || action === 'lost') {
            if (action === 'lost')
              await simulator('/faults/' + current.intentId, 'POST', { loseResponse: true })
            await api(item + '/pay', 'POST')
            debited = true
          } else if (action === 'query') {
            await api(item + '/reconcile', 'POST')
          } else if (debited) {
            const callback = {
              evidenceId: randomUUID(),
              status: action === 'failure' ? 'failed' : 'paid',
              occurredAt: first.toISOString(),
            }
            await simulator('/callbacks/' + current.intentId, 'POST', callback)
            if (action === 'duplicate') await simulator('/callbacks/' + current.intentId, 'POST', callback)
          }
          const [fee, external] = await Promise.all([
            api<Fee>(item, 'GET'),
            simulator<Ledger>('/ledger/' + current.intentId, 'GET'),
          ])
          assert.equal(external.debits.length, Number(debited))
          assert.equal(fee.eligibilityTransitions, Number(fee.state === 'paid'))
          if (settled) assert.equal(fee.state, 'paid')
          if (fee.state === 'paid') {
            settled = true
            assert.equal(fee.chargeId, external.debits[0].charge_id)
          }
        }
      },
    ),
    { seed: numericSeed, numRuns: 16 },
  )
  return { examId, candidateId: candidate, intentId: intent }
}
