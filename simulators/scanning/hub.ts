import { createHash } from 'node:crypto'
import { HttpError, requireRole, serve } from '../../packages/runtime.ts'
import { z } from 'zod'
import { encodeSheet } from './image.ts'

const results = process.env.RESULTS_URL ?? 'http://localhost:4103'
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

await serve((app) => {
  app.post('/batches', requireRole('hub'), async (req, res) => {
    const batch = z
      .object({
        examId: z.string().min(1).max(150),
        sheets: z
          .array(z.object({ candidateId: z.string().min(1), answers: z.string().regex(/^[ABCD-]{150}$/) }))
          .min(1)
          .max(3000),
        stopAfterBytes: z.number().int().min(1).optional(),
      })
      .parse(req.body)
    const headers = {
      authorization: req.get('authorization')!,
      'content-type': 'application/json',
      'x-correlation-id': req.get('x-correlation-id') ?? crypto.randomUUID(),
    }
    async function api(path: string, method: string, body?: unknown) {
      const result = await fetch(results + path, { method, headers, body: JSON.stringify(body) })
      if (!result.ok) throw new HttpError(result.status, `Results intake: ${await result.text()}`)
      return result.json()
    }
    const data = Buffer.from(
      JSON.stringify(
        batch.sheets.map((s) => ({
          candidateId: s.candidateId,
          image: encodeSheet(s.answers).toString('base64'),
        })),
      ),
    )
    const session = await api(`/exams/${encodeURIComponent(batch.examId)}/uploads`, 'POST', {
      sha256: digest(data),
      size: data.length,
    })
    const resumedFrom = session.received as number
    let offset = resumedFrom
    const limit = Math.min(data.length, batch.stopAfterBytes ?? data.length)
    while (offset < limit) {
      const chunk = data.subarray(offset, Math.min(offset + 32 * 1024, limit))
      offset = (
        await api(`/uploads/${session.id}/chunks/${offset}`, 'PUT', {
          sha256: digest(chunk),
          data: chunk.toString('base64'),
        })
      ).received
    }
    if (offset === data.length) await api(`/uploads/${session.id}/complete`, 'POST')
    res.json({ id: session.id, resumedFrom, received: offset, size: data.length })
  })
})
