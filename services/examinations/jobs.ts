import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { emit } from '../../packages/runtime.ts'
import { allocate, type Applicant } from './allocation.ts'

export async function recordApplicant(c: PoolClient, applicant: Applicant) {
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [applicant.examId])
  const inserted = await c.query(
    `INSERT INTO eligible_applicants (exam_id,candidate_id,applicant)
    SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM allocations WHERE exam_id=$1)
    ON CONFLICT DO NOTHING RETURNING candidate_id`,
    [applicant.examId, applicant.candidateId, applicant],
  )
  if (!inserted.rowCount) {
    const existing = await c.query('SELECT 1 FROM eligible_applicants WHERE exam_id=$1 AND candidate_id=$2', [
      applicant.examId,
      applicant.candidateId,
    ])
    if (!existing.rowCount) throw new Error('Eligibility arrived after roster was frozen')
  }
}

export async function runAllocation(c: PoolClient, examId: string, correlationId: string, replay = false) {
  const { rows } = await c.query('SELECT * FROM allocations WHERE exam_id=$1 FOR UPDATE', [examId])
  const run = rows[0]
  if (!run) throw new Error('Allocation snapshot missing')
  if (run.state !== 'queued' && !replay) return
  const applicants: Applicant[] = run.applicants
  const result = allocate(applicants, run.seats)
  if (run.state !== 'queued') {
    if (run.state === 'allocated' && result.digest !== run.digest)
      throw new Error('Allocation replay differs')
    if (run.state === 'shortage' && JSON.stringify(result.shortage) !== JSON.stringify(run.shortage))
      throw new Error('Allocation shortage differs on replay')
    await c.query('UPDATE allocations SET replays=replays+1 WHERE exam_id=$1', [examId])
    return
  }
  if (result.shortage.length) {
    await c.query("UPDATE allocations SET state='shortage', shortage=$2::jsonb WHERE exam_id=$1", [
      examId,
      JSON.stringify(result.shortage),
    ])
    return
  }
  const roster = new Map(applicants.map((applicant) => [applicant.candidateId, applicant]))
  for (const { candidateId, seat } of result.assignments) {
    await c.query(
      `INSERT INTO assignments (exam_id,candidate_id,centre,shift,number,token)
      VALUES ($1,$2,$3,$4,$5,$6)`,
      [examId, candidateId, seat.centre, seat.shift, seat.number, randomUUID()],
    )
    await emit(
      c,
      'seat.allocated',
      {
        examId,
        candidateId,
        shift: seat.shift,
        dob: roster.get(candidateId)!.dob,
        centre: seat.centre,
        number: seat.number,
      },
      correlationId,
    )
  }
  await c.query("UPDATE allocations SET state='allocated',digest=$2 WHERE exam_id=$1", [
    examId,
    result.digest,
  ])
  await emit(c, 'allocation.completed', { examId, count: result.assignments.length }, correlationId)
}
