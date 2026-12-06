import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { createClient } from 'redis'
import type { Express, Request } from 'express'
import type { PoolClient } from 'pg'
import {
  actor,
  consume,
  db,
  emit,
  HttpError,
  migrate,
  putObject,
  requireRole,
  serve,
  tx,
} from '../../packages/runtime.ts'
import { normalisationMigration, schema } from './schema.ts'
import { chunkKey, ingest, lockExam } from './ingestion.ts'
import { scorePending } from './result-run.ts'
import { sha256 } from './sheet-image.ts'

const date = z.iso.date()
const seat = z.object({
  candidateId: z.string().min(1).max(150),
  shift: z.number().int().min(1).max(3),
  dob: date,
})
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const examName = z.string().min(1).max(150)
const paper = z
  .array(
    z
      .array(z.enum(['A', 'B', 'C', 'D']))
      .max(4)
      .transform((choices) => [...new Set(choices)].sort()),
  )
  .length(150)
const keys = z.object({
  shifts: z.object({ '1': paper, '2': paper, '3': paper }),
  reason: z.string().trim().min(1).max(500),
  final: z.boolean(),
})
const trace = (req: Request) => req.get('x-correlation-id') ?? randomUUID()

async function openExam(c: PoolClient, exam: string) {
  await lockExam(c, exam)
  if ((await c.query('SELECT 1 FROM publications WHERE exam=$1', [exam])).rowCount)
    throw new HttpError(409, 'Publication has sealed this exam')
}

async function recordSeat(c: PoolClient, exam: string, person: z.infer<typeof seat>) {
  const old = (
    await c.query('SELECT shift,dob::text FROM attendance WHERE exam=$1 AND candidate=$2', [
      exam,
      person.candidateId,
    ])
  ).rows[0]
  if (old) {
    if (old.shift !== person.shift || old.dob !== person.dob)
      throw new HttpError(409, 'Candidate roster entry differs')
    return
  }
  if ((await c.query('SELECT 1 FROM exam_rosters WHERE exam=$1', [exam])).rowCount)
    throw new HttpError(409, 'Roster is frozen')
  await c.query('INSERT INTO attendance VALUES($1,$2,$3,$4)', [
    exam,
    person.candidateId,
    person.shift,
    person.dob,
  ])
}

async function initialiseRoutes(app: Express) {
  const cache = createClient({
    url: process.env.REDIS_URL ?? 'redis://localhost:6379',
    disableOfflineQueue: true,
  })
  cache.on('error', () => {})
  void cache.connect().catch(() => {})
  const operator = requireRole('operator')
  app.get('/exams/:examId/timeline', operator, async (req, res) => {
    const events = await db.query(
      'SELECT kind,body,correlation_id AS "correlationId",recorded_at AS "recordedAt" FROM result_timeline WHERE exam=$1 ORDER BY recorded_at,id',
      [examName.parse(req.params.examId)],
    )
    res.json(events.rows)
  })
  const hub = requireRole('hub')
  app.put('/exams/:examId/attendance', operator, async (req, res) => {
    const exam = examName.parse(req.params.examId)
    const { candidates: people, source } = z
      .object({
        candidates: z.array(seat).min(1).max(10000),
        source: z.enum(['allocation', 'external']).default('allocation'),
      })
      .parse(req.body)
    if (new Set(people.map((s) => s.candidateId)).size !== people.length)
      throw new HttpError(422, 'Duplicate roster entries')
    await tx(async (c) => {
      await openExam(c, exam)
      if (source === 'allocation') {
        const projected = (
          await c.query(
            `SELECT expected_count,
          (SELECT count(*)::int FROM attendance WHERE exam=$1) AS received
          FROM allocated_rosters WHERE exam=$1`,
            [exam],
          )
        ).rows[0]
        if (!projected || projected.expected_count !== people.length || projected.received !== people.length)
          throw new HttpError(409, 'Waiting for the complete allocation roster')
      }
      for (const person of people) await recordSeat(c, exam, person)
      const actual = await c.query('SELECT count(*)::int AS n FROM attendance WHERE exam=$1', [exam])
      if (actual.rows[0].n !== people.length)
        throw new HttpError(409, 'Manifest differs from allocated roster')
      await c.query('INSERT INTO exam_rosters VALUES($1,$2) ON CONFLICT DO NOTHING', [exam, people.length])
      await emit(c, 'attendance.frozen', { examId: exam }, trace(req))
    })
    res.json({ count: people.length })
  })

  app.post('/exams/:examId/uploads', hub, async (req, res) => {
    const exam = examName.parse(req.params.examId)
    const manifest = z
      .object({
        sha256: hash,
        size: z
          .number()
          .int()
          .positive()
          .max(8 * 1024 * 1024),
      })
      .parse(req.body)
    const result = await tx(async (c) => {
      await openExam(c, exam)
      const row = (
        await c.query(
          `INSERT INTO scan_uploads(id,exam,hub,hash,size) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(exam,hub,hash) DO UPDATE SET hash=excluded.hash RETURNING id,size,received,state`,
          [randomUUID(), exam, actor(req).id, manifest.sha256, manifest.size],
        )
      ).rows[0]
      if (row.size !== manifest.size) throw new HttpError(409, 'Size differs from existing manifest')
      return row
    })
    res.status(201).json(result)
  })

  app.get('/uploads/:id', hub, async (req, res) => {
    const row = (
      await db.query(
        'SELECT id,size,received,state,error,sheet_count FROM scan_uploads WHERE id=$1 AND hub=$2',
        [z.uuid().parse(req.params.id), actor(req).id],
      )
    ).rows[0]
    if (!row) throw new HttpError(404, 'Upload not found')
    res.json(row)
  })

  app.put('/uploads/:id/chunks/:offset', hub, async (req, res) => {
    const id = z.uuid().parse(req.params.id)
    const offset = z.coerce.number().int().nonnegative().parse(req.params.offset)
    const body = z.object({ sha256: hash, data: z.string().min(1).max(88000) }).parse(req.body)
    const bytes = Buffer.from(body.data, 'base64')
    if (!bytes.length || bytes.length > 65536 || sha256(bytes) !== body.sha256)
      throw new HttpError(422, 'Chunk checksum or length invalid')
    const received = await tx(async (c) => {
      const upload = (
        await c.query('SELECT * FROM scan_uploads WHERE id=$1 AND hub=$2 FOR UPDATE', [id, actor(req).id])
      ).rows[0]
      if (!upload) throw new HttpError(404, 'Upload not found')
      if (offset < upload.received) {
        const prior = (
          await c.query('SELECT hash FROM scan_chunks WHERE upload=$1 AND position=$2', [id, offset])
        ).rows[0]
        if (prior?.hash === body.sha256) return upload.received
      }
      if (upload.state !== 'open' || offset !== upload.received || bytes.length + offset > upload.size)
        throw new HttpError(409, 'Chunk does not match durable offset or length')
      await putObject(chunkKey(id, offset, body.sha256), bytes, 'application/octet-stream')
      await c.query('INSERT INTO scan_chunks VALUES($1,$2,$3,$4)', [id, offset, bytes.length, body.sha256])
      await c.query('UPDATE scan_uploads SET received=$2 WHERE id=$1', [id, offset + bytes.length])
      return offset + bytes.length
    })
    res.json({ received })
  })

  app.post('/uploads/:id/complete', hub, async (req, res) => {
    const id = z.uuid().parse(req.params.id)
    const state = await tx(async (c) => {
      const upload = (
        await c.query('SELECT * FROM scan_uploads WHERE id=$1 AND hub=$2 FOR UPDATE', [id, actor(req).id])
      ).rows[0]
      if (!upload) throw new HttpError(404, 'Upload not found')
      if (upload.state === 'queued') {
        await emit(c, 'scan.submitted', { examId: upload.exam, uploadId: id }, trace(req))
        return upload.state
      }
      if (upload.state !== 'open') return upload.state
      await openExam(c, upload.exam)
      if (!(await c.query('SELECT 1 FROM exam_rosters WHERE exam=$1', [upload.exam])).rowCount)
        throw new HttpError(409, 'Freeze attendance before submitting the batch')
      if (upload.received !== upload.size) throw new HttpError(409, 'Missing chunks')
      await c.query("UPDATE scan_uploads SET state='queued' WHERE id=$1", [id])
      await emit(c, 'scan.submitted', { examId: upload.exam, uploadId: id }, trace(req))
      return 'queued'
    })
    res.status(202).json({ id, state })
  })

  app.put('/exams/:examId/keys/:version', operator, async (req, res) => {
    const exam = examName.parse(req.params.examId)
    const version = z.coerce.number().int().positive().parse(req.params.version)
    const key = keys.parse(req.body)
    await tx(async (c) => {
      await openExam(c, exam)
      const prior = (await c.query('SELECT * FROM exam_keys WHERE exam=$1 AND version=$2', [exam, version]))
        .rows[0]
      if (prior) {
        if (
          JSON.stringify(prior.paper) !== JSON.stringify(key.shifts) ||
          prior.reason !== key.reason ||
          prior.is_final !== key.final
        )
          throw new HttpError(409, 'Key version is immutable')
        return
      }
      const latest = (
        await c.query('SELECT version,is_final FROM exam_keys WHERE exam=$1 ORDER BY version DESC LIMIT 1', [
          exam,
        ])
      ).rows[0]
      if (version !== (latest?.version ?? 0) + 1 || latest?.is_final)
        throw new HttpError(409, 'Invalid key sequence')
      await c.query('INSERT INTO exam_keys(exam,version,paper,reason,is_final) VALUES($1,$2,$3,$4,$5)', [
        exam,
        version,
        JSON.stringify(key.shifts),
        key.reason,
        key.final,
      ])
      await emit(c, 'key.submitted', { examId: exam, version }, trace(req))
    })
    res.status(202).json({ version })
  })

  app.get('/exams/:examId/sheets', operator, async (req, res) => {
    const exam = examName.parse(req.params.examId)
    const manifest = await db.query(
      'SELECT candidate AS "candidateId", image_hash AS "imageHash" FROM scanned_sheets WHERE exam=$1 ORDER BY candidate',
      [exam],
    )
    res.json(manifest.rows)
  })

  app.get('/exams/:examId/progress', operator, async (req, res) => {
    const exam = examName.parse(req.params.examId)
    const progress = (
      await db.query(
        `SELECT
      (SELECT count(*)::int FROM attendance WHERE exam=$1) AS candidates,
      (SELECT count(*)::int FROM scanned_sheets WHERE exam=$1) AS sheets,
      (SELECT count(*)::int FROM scan_conflicts WHERE exam=$1) AS conflicts,
      (SELECT count(*)::int FROM scored_marks WHERE exam=$1) AS marks,
      (SELECT coalesce(json_agg(version ORDER BY version),'[]') FROM exam_keys WHERE exam=$1 AND scored) AS scored,
      (SELECT json_build_object('version',version,'at',at) FROM publications WHERE exam=$1) AS publication`,
        [exam],
      )
    ).rows[0]
    res.json(progress)
  })

  app.put('/exams/:examId/clock', operator, async (req, res) => {
    const exam = examName.parse(req.params.examId)
    const at = z.iso.datetime({ offset: true }).parse(req.body.at)
    await db.query('INSERT INTO result_clocks VALUES($1,$2) ON CONFLICT(exam) DO UPDATE SET at=excluded.at', [
      exam,
      at,
    ])
    res.json({ at })
  })

  app.post('/exams/:examId/publication', operator, async (req, res) => {
    const exam = examName.parse(req.params.examId)
    const body = z
      .object({
        version: z.number().int().positive(),
        at: z.iso.datetime({ offset: true }),
        expectedCount: z.number().int().positive(),
      })
      .parse(req.body)
    await tx(async (c) => {
      await lockExam(c, exam)
      const old = (
        await c.query(
          'SELECT publications.*,expected_count FROM publications JOIN exam_rosters USING(exam) WHERE exam=$1',
          [exam],
        )
      ).rows[0]
      if (old) {
        if (
          old.version === body.version &&
          old.at.getTime() === Date.parse(body.at) &&
          old.expected_count === body.expectedCount
        )
          return
        throw new HttpError(409, 'Publication is immutable')
      }
      const snapshot = (
        await c.query(
          `SELECT expected_count FROM exam_rosters JOIN exam_keys USING(exam)
        WHERE exam=$1 AND version=$2 AND scored AND is_final AND expected_count=$3
        AND expected_count=(SELECT count(*) FROM scored_marks WHERE exam=$1 AND version=$2)
        AND NOT EXISTS(SELECT 1 FROM scan_conflicts WHERE exam=$1)
        AND NOT EXISTS(SELECT 1 FROM scan_uploads WHERE exam=$1 AND state='queued')`,
          [exam, body.version, body.expectedCount],
        )
      ).rows[0]
      if (!snapshot) throw new HttpError(409, 'Final snapshot incomplete or scans outstanding')
      await c.query('INSERT INTO publications VALUES($1,$2,$3)', [exam, body.version, body.at])
      await emit(c, 'publication.scheduled', { examId: exam, version: body.version, at: body.at }, trace(req))
    })
    res.json(body)
  })

  app.get('/exams/:examId/results/:candidateId', async (req, res) => {
    const user = actor(req)
    const exam = examName.parse(req.params.examId)
    const candidate = z.string().parse(req.params.candidateId)
    if (user.role !== 'operator' && (user.role !== 'candidate' || user.id !== candidate))
      throw new HttpError(403, 'Result access denied')
    const pub = (
      await db.query(
        `SELECT p.version FROM publications p LEFT JOIN result_clocks c USING(exam)
      WHERE exam=$1 AND p.at <= coalesce(c.at,now())`,
        [exam],
      )
    ).rows[0]
    if (!pub) throw new HttpError(404, 'Result unavailable')
    const cacheKey = JSON.stringify(['result', exam, pub.version, candidate])
    if (cache.isReady) {
      const hit = await cache.get(cacheKey).catch(() => null)
      if (hit) {
        res.type('json').send(hit)
        return
      }
    }
    const result = (
      await db.query(
        "SELECT detail - ARRAY['dob','answers','quarters'] AS detail FROM scored_marks WHERE exam=$1 AND candidate=$2 AND version=$3",
        [exam, candidate, pub.version],
      )
    ).rows[0]?.detail
    if (!result) throw new HttpError(404, 'Result unavailable')
    if (cache.isReady) await cache.set(cacheKey, JSON.stringify(result), { EX: 600 }).catch(() => {})
    res.json(result)
  })
}

await migrate(schema)
await migrate(normalisationMigration)
switch (process.env.ROLE ?? 'api') {
  case 'ingestion':
    await consume('result-ingestion', ['scan.submitted'], async (c, event) => {
      await ingest(c, z.uuid().parse(event.payload.uploadId), event.correlationId)
    })
    break
  case 'scoring':
    await consume(
      'result-scoring',
      ['key.submitted', 'scans.accepted', 'attendance.frozen'],
      async (c, event) => {
        await scorePending(c, examName.parse(event.payload.examId), event.correlationId)
      },
    )
    break
  case 'api':
    await migrate(
      'CREATE TABLE IF NOT EXISTS result_timeline(id uuid PRIMARY KEY,exam text NOT NULL,kind text NOT NULL,body jsonb NOT NULL,correlation_id text NOT NULL,recorded_at timestamptz NOT NULL DEFAULT now())',
    )
    await consume('result-timeline', ['scores.ready', 'publication.scheduled'], async (c, event) => {
      await c.query(
        'INSERT INTO result_timeline(id,exam,kind,body,correlation_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
        [event.id, event.payload.examId, event.type, event.payload, event.correlationId],
      )
    })
    await migrate(
      'CREATE TABLE IF NOT EXISTS allocated_rosters(exam text PRIMARY KEY,expected_count int NOT NULL CHECK(expected_count > 0))',
    )
    await consume('result-eligibility', ['seat.allocated', 'allocation.completed'], async (c, event) => {
      const exam = examName.parse(event.payload.examId)
      await lockExam(c, exam)
      if (event.type === 'allocation.completed') {
        const count = z.number().int().positive().parse(event.payload.count)
        await c.query('INSERT INTO allocated_rosters VALUES($1,$2) ON CONFLICT DO NOTHING', [exam, count])
        return
      }
      await recordSeat(c, exam, seat.parse(event.payload))
    })
    await serve(initialiseRoutes)
    break
  default:
    throw new Error('Unknown results role')
}
