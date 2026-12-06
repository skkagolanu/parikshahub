import type { PoolClient } from 'pg'
import { emit, HttpError, tx } from '../../packages/runtime.ts'

export async function admissionState(client: PoolClient, examId: string) {
  await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1))', [examId])
  const result = await client.query('SELECT state FROM admission_closures WHERE exam_id=$1', [examId])
  return (result.rows[0]?.state ?? 'open') as 'open' | 'closing' | 'closed'
}

export async function startPayment(examId: string, intentId: string) {
  await tx(async (client) => {
    const admissions = await admissionState(client, examId)
    const result = await client.query(
      'SELECT state,payment_started FROM fee_intents WHERE id=$1 FOR UPDATE',
      [intentId],
    )
    const fee = result.rows[0]
    if (fee.state !== 'pending') return
    if (admissions === 'closed' || (admissions === 'closing' && !fee.payment_started)) {
      throw new HttpError(409, 'Admissions have closed to new payments')
    }
    if (!fee.payment_started)
      await client.query('UPDATE fee_intents SET payment_started=true WHERE id=$1', [intentId])
  })
}

export async function closeAdmissions(examId: string, correlationId: string) {
  return tx(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [examId])
    const existing = await client.query(
      'SELECT state,eligible_count FROM admission_closures WHERE exam_id=$1',
      [examId],
    )
    if (existing.rows[0]?.state === 'closed') {
      return { examId, state: 'closed', eligibleCount: existing.rows[0].eligible_count as number }
    }
    const pending = await client.query(
      `SELECT count(*)::int AS count FROM fee_intents
      WHERE exam_id=$1 AND payment_started AND state='pending'`,
      [examId],
    )
    if (pending.rows[0].count > 0) {
      await client.query(
        "INSERT INTO admission_closures(exam_id,state) VALUES ($1,'closing') ON CONFLICT DO NOTHING",
        [examId],
      )
      return { examId, state: 'closing', unsettledPayments: pending.rows[0].count as number }
    }
    const roster = await client.query(
      "SELECT count(*)::int AS count FROM fee_intents WHERE exam_id=$1 AND state IN ('paid','waived')",
      [examId],
    )
    const eligibleCount = roster.rows[0].count as number
    await client.query(
      `INSERT INTO admission_closures(exam_id,state,eligible_count) VALUES ($1,'closed',$2)
      ON CONFLICT (exam_id) DO UPDATE SET state='closed',eligible_count=excluded.eligible_count`,
      [examId, eligibleCount],
    )
    await emit(client, 'admissions.closed', { examId, eligibleCount }, correlationId)
    return { examId, state: 'closed', eligibleCount }
  })
}
