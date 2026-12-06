import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'
import { actor, db, HttpError, migrate, putObject, requireRole, serve, tx } from '../../packages/runtime.ts'
import { authenticated, observation, signature } from '../../packages/payment.contract.ts'
import { admissionState, closeAdmissions, startPayment } from './admissions.ts'
import { announceEligibility, observe } from './payment.service.ts'

const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.-]+$/)
const application = z
  .object({
    examId: identifier,
    preferences: z
      .array(identifier)
      .length(3)
      .refine((items) => new Set(items).size === 3, 'District preferences must be distinct'),
    dob: z.string().date(),
    accessible: z.boolean().default(false),
    scribe: z.boolean().default(false),
    photoBase64: z.string().max(96000).optional(),
  })
  .strict()
const portrait = await readFile(new URL('./demo-portrait.png', import.meta.url))
const gateway = process.env.PAYMENT_URL ?? 'http://payment:4201'

async function lockApplication(c: PoolClient, examId: string, candidateId: string) {
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    JSON.stringify([examId, candidateId]),
  ])
}

async function findApplication(examId: string, candidateId: string) {
  const result = await db.query(
    `SELECT a.exam_id AS "examId", a.candidate_id AS "candidateId", a.applied_at AS "appliedAt",
    a.preferences, a.accessible, a.scribe, to_char(a.dob,'YYYY-MM-DD') AS dob,
    f.id AS "intentId", f.amount_paise AS "amountPaise", f.state, f.charge_id AS "chargeId",
    (SELECT count(*)::int FROM payment_evidence e WHERE e.intent_id = f.id) AS "evidenceCount",
    (SELECT count(*)::int FROM runtime_outbox o WHERE o.type='application.eligible'
      AND o.payload->>'examId'=a.exam_id AND o.payload->>'candidateId'=a.candidate_id) AS "eligibilityTransitions"
    FROM applications a JOIN fee_intents f USING(exam_id, candidate_id) WHERE a.exam_id = $1 AND a.candidate_id = $2`,
    [examId, candidateId],
  )
  if (!result.rowCount) throw new HttpError(404, 'Application not found')
  return result.rows[0] as {
    examId: string
    candidateId: string
    intentId: string
    state: string
    chargeId: string | null
    amountPaise: number
    evidenceCount: number
  }
}

async function gatewayOperation(
  route: 'charges' | 'status',
  examId: string,
  candidateId: string,
  correlationId: string,
) {
  const current = await findApplication(examId, candidateId)
  if (current.state === 'waived' || (route === 'charges' && current.state === 'paid')) return current
  if (route === 'charges') await startPayment(examId, current.intentId)
  const body =
    route === 'charges'
      ? { intentId: current.intentId, amountPaise: 50000, currency: 'INR' }
      : { intentId: current.intentId }
  let response: Response
  try {
    response = await fetch(gateway + '/' + route, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gateway-signature': signature(body),
        'x-correlation-id': correlationId,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
  } catch {
    return findApplication(examId, candidateId)
  }
  if (route === 'status' && response.status === 404) return findApplication(examId, candidateId)
  if (!response.ok) throw new HttpError(502, 'Gateway rejected request')
  const report = observation.parse(await response.json())
  if (report.intentId !== current.intentId) throw new HttpError(502, 'Gateway returned a different intent')
  await observe(route === 'charges' ? 'charge' : 'query', report, correlationId)
  return findApplication(examId, candidateId)
}

await migrate(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
await migrate(await readFile(new URL('./admissions.sql', import.meta.url), 'utf8'))
await serve((app) => {
  app.post('/exams/:examId/admissions/close', requireRole('operator'), async (req, res) => {
    const result = await closeAdmissions(
      identifier.parse(req.params.examId),
      req.get('x-correlation-id') ?? randomUUID(),
    )
    res.status(result.state === 'closing' ? 409 : 200).json(result)
  })
  app.put('/waivers/:examId/:candidateId', requireRole('operator'), async (req, res) => {
    const examId = identifier.parse(req.params.examId)
    const candidateId = identifier.parse(req.params.candidateId)
    await tx(async (c) => {
      if ((await admissionState(c, examId)) !== 'open')
        throw new HttpError(409, 'Admissions are closed to waivers')
      await lockApplication(c, examId, candidateId)
      const existing = await c.query('SELECT state FROM fee_intents WHERE exam_id=$1 AND candidate_id=$2', [
        examId,
        candidateId,
      ])
      if (existing.rowCount && existing.rows[0].state !== 'waived')
        throw new HttpError(409, 'Fee intent already issued')
      await c.query('INSERT INTO fee_waivers VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [
        examId,
        candidateId,
        actor(req).id,
      ])
    })
    res.json({ examId, candidateId, waived: true })
  })
  app.post('/applications', requireRole('candidate'), async (req, res) => {
    const input = application.parse(req.body)
    const id = actor(req).id
    let photo: Buffer = portrait
    if (input.photoBase64 !== undefined) {
      const bytes = Buffer.from(input.photoBase64, 'base64')
      try {
        const png = bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
        if (png && (bytes.readUInt32BE(16) > 1024 || bytes.readUInt32BE(20) > 1024))
          throw new Error('Image dimensions exceed limit')
        const decoded = png
          ? PNG.sync.read(bytes)
          : jpeg.decode(bytes, { maxResolutionInMP: 1, maxMemoryUsageInMB: 16 })
        if (decoded.width < 1 || decoded.height < 1 || decoded.width > 1024 || decoded.height > 1024)
          throw new Error('Image dimensions exceed limit')
        const image = new PNG({ width: decoded.width, height: decoded.height })
        image.data = decoded.data
        photo = PNG.sync.write(image)
      } catch {
        throw new HttpError(422, 'Expected a readable PNG or JPEG no larger than 1024 × 1024')
      }
    }
    const photoKey = 'photos/' + createHash('sha256').update(photo).digest('hex')
    await putObject(photoKey, photo, 'image/png')
    const created = await tx(async (c) => {
      const admissions = await admissionState(c, input.examId)
      await lockApplication(c, input.examId, id)
      const record = await c.query(
        `INSERT INTO applications
        (exam_id,candidate_id,preferences,accessible,scribe,dob,photo_key) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT DO NOTHING RETURNING candidate_id`,
        [
          input.examId,
          id,
          input.preferences,
          input.accessible || input.scribe,
          input.scribe,
          input.dob,
          photoKey,
        ],
      )
      if (!record.rowCount) {
        const same = await c.query(
          `SELECT 1 FROM applications WHERE exam_id=$1 AND candidate_id=$2
          AND preferences=$3 AND accessible=$4 AND scribe=$5 AND dob=$6 AND photo_key=$7`,
          [
            input.examId,
            id,
            input.preferences,
            input.accessible || input.scribe,
            input.scribe,
            input.dob,
            photoKey,
          ],
        )
        if (!same.rowCount) throw new HttpError(409, 'An application with different details already exists')
        return false
      }
      if (admissions !== 'open') throw new HttpError(409, 'Admissions are closed to new applications')
      const waiver = await c.query('SELECT 1 FROM fee_waivers WHERE exam_id=$1 AND candidate_id=$2', [
        input.examId,
        id,
      ])
      await c.query(
        'INSERT INTO fee_intents(id,exam_id,candidate_id,amount_paise,state) VALUES ($1,$2,$3,$4,$5)',
        [randomUUID(), input.examId, id, waiver.rowCount ? 0 : 50000, waiver.rowCount ? 'waived' : 'pending'],
      )
      if (waiver.rowCount)
        await announceEligibility(c, input.examId, id, req.get('x-correlation-id') ?? randomUUID())
      return true
    })
    res.status(created ? 201 : 200).json(await findApplication(input.examId, id))
  })
  app.get('/applications/:examId', requireRole('candidate'), async (req, res) => {
    res.json(await findApplication(identifier.parse(req.params.examId), actor(req).id))
  })
  for (const [action, route] of [
    ['pay', 'charges'],
    ['reconcile', 'status'],
  ] as const) {
    app.post('/applications/:examId/' + action, requireRole('candidate'), async (req, res) => {
      const current = await gatewayOperation(
        route,
        identifier.parse(req.params.examId),
        actor(req).id,
        req.get('x-correlation-id') ?? randomUUID(),
      )
      res.status(current.state === 'pending' ? 202 : 200).json(current)
    })
  }
  app.post('/gateway/callback', async (req, res) => {
    if (!authenticated(req.body, req.get('x-gateway-signature')))
      throw new HttpError(403, 'Invalid gateway signature')
    await observe('callback', observation.parse(req.body), req.get('x-correlation-id') ?? randomUUID())
    res.sendStatus(204)
  })
})
