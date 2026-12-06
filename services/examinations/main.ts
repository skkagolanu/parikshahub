import { z } from 'zod'
import { consume, migrate, serve } from '../../packages/runtime.ts'
import { examinationSchema } from './schema.ts'
import { examinationRoutes } from './routes.ts'
import { recordApplicant, runAllocation } from './jobs.ts'
import { buildCard } from './cards.ts'

const eligibleApplicant = z.object({
  examId: z.string(),
  candidateId: z.string(),
  appliedAt: z.string(),
  preferences: z.array(z.string()),
  accessible: z.boolean(),
  scribe: z.boolean(),
  dob: z.string(),
  photoKey: z.string(),
})

await migrate(examinationSchema)
switch (process.env.ROLE ?? 'api') {
  case 'api':
    await serve(examinationRoutes)
    break
  case 'allocation':
    await consume(
      'exam.allocation',
      ['application.eligible', 'admissions.closed', 'allocation.requested', 'allocation.replay.requested'],
      async (c, event) => {
        if (event.type === 'application.eligible')
          await recordApplicant(c, eligibleApplicant.parse(event.payload))
        else if (event.type === 'admissions.closed') {
          await c.query(
            'INSERT INTO closed_admissions (exam_id,eligible_count) VALUES ($1,$2) ON CONFLICT DO NOTHING',
            [event.payload.examId, event.payload.eligibleCount],
          )
        } else
          await runAllocation(
            c,
            z.string().parse(event.payload.examId),
            event.correlationId,
            event.type === 'allocation.replay.requested',
          )
      },
    )
    break
  case 'cards':
    await consume('exam.cards', ['seat.allocated'], async (c, event) => {
      await buildCard(c, z.string().parse(event.payload.examId), z.string().parse(event.payload.candidateId))
    })
    break
  default:
    throw new Error('Unknown examinations role')
}
