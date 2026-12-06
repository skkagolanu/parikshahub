import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { authenticated, observation, signature } from '../../packages/payment.contract.ts'
import { run } from './scenario.ts'

afterEach(() => vi.unstubAllEnvs())
it('binds gateway evidence to the original intent, amount and currency', () => {
  vi.stubEnv('CALLBACK_SECRET', 'fixture-secret')
  const paid = {
    intentId: randomUUID(),
    evidenceId: randomUUID(),
    chargeId: randomUUID(),
    amountPaise: 50000,
    currency: 'INR',
    status: 'paid',
    occurredAt: '2026-12-05T06:00:00.000Z',
  }
  const digest = signature(paid)
  expect(observation.parse(paid)).toEqual(paid)
  expect(authenticated(paid, digest)).toBe(true)
  expect(authenticated({ ...paid, intentId: randomUUID() }, digest)).toBe(false)
  expect(observation.safeParse({ ...paid, amountPaise: 49999 }).success).toBe(false)
})
it.runIf(process.env.LIVE_TESTS === '1')(
  'settles one debit under retries, replay and reordered evidence',
  async () => {
    await run('payment-live-suite')
  },
  120000,
)
