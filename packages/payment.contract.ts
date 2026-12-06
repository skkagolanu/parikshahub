import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

export const observation = z
  .object({
    evidenceId: z.string().uuid(),
    intentId: z.string().uuid(),
    amountPaise: z.literal(50000),
    currency: z.literal('INR'),
    status: z.enum(['pending', 'paid', 'failed']),
    chargeId: z.string().uuid(),
    occurredAt: z.string().datetime({ offset: true }),
  })
  .strict()

export type Observation = z.infer<typeof observation>

export function signature(message: unknown): string {
  const secret = process.env.CALLBACK_SECRET
  if (!secret) throw new Error('CALLBACK_SECRET is required')
  return createHmac('sha256', secret).update(JSON.stringify(message)).digest('hex')
}

export function authenticated(message: unknown, received?: string): boolean {
  if (!received || !/^[a-f0-9]{64}$/.test(received)) return false
  return timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(signature(message), 'hex'))
}
