import { consume, migrate, serve } from '../../packages/runtime.ts'
import { examinationSchema } from './schema.ts'
import { examinationRoutes } from './routes.ts'
import { recordApplicant, runAllocation } from './jobs.ts'
import { buildCard } from './cards.ts'

await migrate(examinationSchema)
switch (process.env.ROLE ?? 'api') {
  case 'api':
    await serve(examinationRoutes)
    break
  case 'allocation':
    await consume('exam.allocation',['application.eligible','allocation.requested','allocation.replay.requested'], async (c,event) => {
      if (event.type === 'application.eligible') await recordApplicant(c,event.payload)
      else await runAllocation(c,event.payload.examId,event.correlationId,event.type === 'allocation.replay.requested')
    })
    break
  case 'cards':
    await consume('exam.cards',['seat.allocated'], async (c,event) => {
      await buildCard(c,event.payload.examId,event.payload.candidateId)
    })
    break
  default:
    throw new Error('Unknown examinations role')
}
