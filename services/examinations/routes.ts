import type { Express, Request } from 'express'
import { z } from 'zod'
import { actor, db, emit, getObject, HttpError, requireRole, tx } from '../../packages/runtime.ts'
import type { PoolClient } from 'pg'

const seat = z
  .object({
    centre: z.string().trim().min(1).max(128),
    district: z.string().trim().min(1).max(128),
    shift: z.number().int().min(1).max(3),
    number: z.number().int().positive(),
    accessible: z.boolean(),
    scribe: z.boolean(),
  })
  .refine((s) => !s.scribe || s.accessible, 'Scribe seats must be on the ground floor')

function exam(req: Request): string {
  return z.string().min(1).max(128).parse(req.params.examId)
}

async function lockExam(c: PoolClient, examId: string) {
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [examId])
}

function mayReadCard(req: Request) {
  const principal = actor(req)
  if (
    principal.role !== 'operator' &&
    !(principal.role === 'candidate' && principal.id === req.params.candidateId)
  )
    throw new HttpError(403, 'Card access denied')
}

export function examinationRoutes(app: Express) {
  const operator = requireRole('operator')
  app.put('/exams/:examId/inventory', operator, async (req, res) => {
    const { seats } = z.object({ seats: z.array(seat).min(1) }).parse(req.body)
    const examId = exam(req)
    const ids = new Set(seats.map((s) => JSON.stringify([s.centre, s.shift, s.number])))
    if (ids.size !== seats.length) throw new HttpError(422, 'Duplicate seat in inventory')
    await tx(async (c) => {
      await lockExam(c, examId)
      const allocation = await c.query('SELECT state FROM allocations WHERE exam_id=$1 FOR UPDATE', [examId])
      if (allocation.rowCount && allocation.rows[0].state !== 'shortage')
        throw new HttpError(409, 'Allocation inventory is frozen')
      await c.query('DELETE FROM seat_inventory WHERE exam_id=$1', [examId])
      await c.query(
        `INSERT INTO seat_inventory (exam_id,centre,shift,number,seat)
        SELECT $1,s->>'centre',(s->>'shift')::integer,(s->>'number')::integer,s
        FROM jsonb_array_elements($2::jsonb) s`,
        [examId, JSON.stringify(seats)],
      )
      if (allocation.rowCount) {
        await c.query(
          "UPDATE allocations SET seats=$2::jsonb,state='queued',shortage='[]' WHERE exam_id=$1",
          [examId, JSON.stringify(seats)],
        )
        await emit(c, 'allocation.requested', { examId }, String(res.getHeader('x-correlation-id') ?? examId))
      }
    })
    res.json({ count: seats.length })
  })
  app.get('/exams/:examId/eligibility', operator, async (req, res) => {
    const { rows } = await db.query(
      `SELECT count(*)::integer AS count,
      (SELECT eligible_count FROM closed_admissions WHERE exam_id=$1) AS "closedCount"
      FROM eligible_applicants WHERE exam_id=$1`,
      [exam(req)],
    )
    res.json(rows[0])
  })
  app.post('/exams/:examId/allocation', operator, async (req, res) => {
    const examId = exam(req)
    const { expectedCandidates } = z
      .object({ expectedCandidates: z.number().int().positive() })
      .parse(req.body)
    await tx(async (c) => {
      await lockExam(c, examId)
      const previous = await c.query('SELECT expected FROM allocations WHERE exam_id=$1', [examId])
      if (previous.rowCount) {
        if (previous.rows[0].expected !== expectedCandidates)
          throw new HttpError(409, 'Roster size differs from frozen allocation')
        await emit(
          c,
          'allocation.replay.requested',
          { examId },
          String(res.getHeader('x-correlation-id') ?? examId),
        )
        return
      }
      const closure = await c.query('SELECT eligible_count FROM closed_admissions WHERE exam_id=$1', [examId])
      if (!closure.rowCount) throw new HttpError(409, 'Admissions close has not reached Examinations')
      if (closure.rows[0].eligible_count !== expectedCandidates)
        throw new HttpError(409, 'Count differs from the closed admissions roster')
      const inputs = await c.query(
        `SELECT
        (SELECT jsonb_agg(applicant) FROM eligible_applicants WHERE exam_id=$1) AS applicants,
        (SELECT jsonb_agg(seat) FROM seat_inventory WHERE exam_id=$1) AS seats`,
        [examId],
      )
      const { applicants, seats } = inputs.rows[0]
      if (applicants?.length !== expectedCandidates || !seats?.length)
        throw new HttpError(409, 'Eligible roster or seat inventory incomplete')
      await c.query(
        `INSERT INTO allocations (exam_id,expected,state,applicants,seats)
        VALUES ($1,$2,'queued',$3::jsonb,$4::jsonb)`,
        [examId, expectedCandidates, JSON.stringify(applicants), JSON.stringify(seats)],
      )
      await emit(c, 'allocation.requested', { examId }, String(res.getHeader('x-correlation-id') ?? examId))
    })
    res.status(202).json({ jobId: examId })
  })
  app.get('/exams/:examId/allocation', operator, async (req, res) => {
    const examId = exam(req)
    const { rows } = await db.query(
      `SELECT l.state,l.digest,l.shortage,l.replays,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('candidateId',a.candidate_id,'seat',s.seat) ORDER BY a.candidate_id)
      FROM assignments a JOIN seat_inventory s USING (exam_id,centre,shift,number)
      WHERE a.exam_id=l.exam_id),'[]'::jsonb) AS assignments FROM allocations l WHERE l.exam_id=$1`,
      [examId],
    )
    if (!rows.length) throw new HttpError(404, 'Allocation missing')
    res.json(rows[0])
  })
  app.get('/exams/:examId/cards/:candidateId', async (req, res) => {
    mayReadCard(req)
    const { rows } = await db.query(
      `SELECT candidate_id AS "candidateId",centre,shift,number,token,object_hash AS "sha256",
      CASE WHEN object_key IS NULL THEN 'pending' ELSE 'ready' END AS state
      FROM assignments WHERE exam_id=$1 AND candidate_id=$2`,
      [exam(req), req.params.candidateId],
    )
    if (!rows.length) throw new HttpError(404, 'Assignment missing')
    res.setHeader('Cache-Control', 'private, no-store')
    res.json(rows[0])
  })
  app.get('/exams/:examId/cards/:candidateId/pdf', async (req, res) => {
    mayReadCard(req)
    const { rows } = await db.query(
      'SELECT object_key FROM assignments WHERE exam_id=$1 AND candidate_id=$2',
      [exam(req), req.params.candidateId],
    )
    if (!rows.length) throw new HttpError(404, 'Assignment missing')
    if (!rows[0].object_key) throw new HttpError(409, 'Card pending')
    res.setHeader('Cache-Control', 'private, no-store')
    res.type('application/pdf').send(await getObject(rows[0].object_key))
  })
  app.get('/verify/:token', async (req, res) => {
    const token = z.uuid().safeParse(req.params.token)
    const found =
      token.success &&
      (await db.query(`SELECT 1 FROM assignments WHERE token=$1 AND object_key IS NOT NULL`, [token.data]))
        .rowCount === 1
    res.setHeader('Cache-Control', 'no-store')
    res.json({ valid: found })
  })
  if (process.env.ENABLE_FAULTS === '1') {
    app.post('/exams/:examId/faults/card-crash', operator, async (req, res) => {
      const { afterReady } = z
        .object({ afterReady: z.number().int().nonnegative().default(0) })
        .parse(req.body ?? {})
      await db.query(
        'INSERT INTO card_crash_faults (exam_id,after_ready) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [exam(req), afterReady],
      )
      res.status(202).json({ armed: true })
    })
    app.get('/exams/:examId/faults/card-crash', operator, async (req, res) => {
      const { rows } = await db.query(
        'SELECT armed,candidate_id AS "candidateId",worker,fired_at AS "firedAt" FROM card_crash_faults WHERE exam_id=$1',
        [exam(req)],
      )
      if (!rows.length) throw new HttpError(404, 'Fault missing')
      res.json(rows[0])
    })
  }
}
