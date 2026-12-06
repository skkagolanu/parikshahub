import type { PoolClient } from 'pg'
import { emit, HttpError, tx } from '../../packages/runtime.ts'
import { admissionState } from './admissions.ts'
import type { Observation } from '../../packages/payment.contract.ts'

export async function announceEligibility(
  client: PoolClient,
  examId: string,
  candidateId: string,
  correlationId: string,
) {
  const row = await client.query(
    `SELECT exam_id AS "examId", candidate_id AS "candidateId", to_char(applied_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "appliedAt",
    preferences, accessible, scribe, to_char(dob,'YYYY-MM-DD') AS dob, photo_key AS "photoKey"
    FROM applications WHERE exam_id=$1 AND candidate_id=$2`,
    [examId, candidateId],
  )
  if (!row.rowCount) throw new HttpError(404, 'Application not found')
  await emit(client, 'application.eligible', row.rows[0], correlationId)
}

export async function observe(
  source: 'charge' | 'query' | 'callback',
  report: Observation,
  correlationId: string,
) {
  await tx(async (client) => {
    const result = await client.query(
      `SELECT exam_id,candidate_id,state,amount_paise,charge_id
      FROM fee_intents WHERE id=$1 FOR UPDATE`,
      [report.intentId],
    )
    const intent = result.rows[0]
    if (!intent) throw new HttpError(404, 'Payment intent not found')
    if (
      intent.amount_paise !== report.amountPaise ||
      (intent.charge_id && intent.charge_id !== report.chargeId)
    ) {
      throw new HttpError(409, 'Gateway evidence conflicts with fee intent')
    }
    const inserted = await client.query(
      `INSERT INTO payment_evidence
      (intent_id,evidence_id,source,reported_state,charge_id,occurred_at)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING evidence_id`,
      [report.intentId, report.evidenceId, source, report.status, report.chargeId, report.occurredAt],
    )
    if (!inserted.rowCount) {
      const match = await client.query(
        `SELECT 1 FROM payment_evidence WHERE intent_id=$1 AND evidence_id=$2
        AND source=$3 AND reported_state=$4 AND charge_id=$5 AND occurred_at=$6`,
        [report.intentId, report.evidenceId, source, report.status, report.chargeId, report.occurredAt],
      )
      if (!match.rowCount) throw new HttpError(409, 'Evidence ID reused with a different report')
      return
    }
    if (intent.state === 'pending' && report.status === 'paid') {
      if ((await admissionState(client, intent.exam_id)) === 'closed')
        throw new HttpError(409, 'Admissions already closed')
      await client.query("UPDATE fee_intents SET state='paid',charge_id=$2 WHERE id=$1", [
        report.intentId,
        report.chargeId,
      ])
      await announceEligibility(client, intent.exam_id, intent.candidate_id, correlationId)
    }
  })
}
