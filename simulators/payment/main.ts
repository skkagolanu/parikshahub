import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { requireRole, serve } from '../../packages/runtime.ts'
import { authenticated, signature, type Observation } from './protocol.ts'

const file = process.env.GATEWAY_DB_FILE ?? '/data/payment/gateway.sqlite'
mkdirSync(dirname(file), { recursive: true })
const ledger = new DatabaseSync(file)
ledger.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=FULL;
  CREATE TABLE IF NOT EXISTS debits (
    intent_id TEXT PRIMARY KEY, charge_id TEXT UNIQUE NOT NULL,
    amount_paise INTEGER NOT NULL CHECK(amount_paise = 50000),
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS delivery_clock (intent_id TEXT PRIMARY KEY, elapsed_ms INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS deliveries (
    id INTEGER PRIMARY KEY, intent_id TEXT NOT NULL, due_ms INTEGER NOT NULL,
    body TEXT NOT NULL, delivered_ms INTEGER
  );
  CREATE TABLE IF NOT EXISTS faults (
    intent_id TEXT PRIMARY KEY, lose_response INTEGER NOT NULL,
    status_override TEXT
  );
`)
const intentId = z.string().uuid()
const charge = z.object({ intentId, amountPaise: z.literal(50000), currency: z.literal('INR') }).strict()
const faults = z.object({
  loseResponse: z.boolean().default(false),
  statusOverride: z.enum(['pending','failed','paid']).nullable().default(null),
}).strict()

function findDebit(id: string) {
  return ledger.prepare('SELECT * FROM debits WHERE intent_id = ?').get(id) as
    { intent_id: string, charge_id: string, amount_paise: 50000, created_at: string } | undefined
}

function latest(id: string, status: Observation['status'] = 'paid'): Observation | undefined {
  const debit = findDebit(id)
  if (!debit) return
  return { evidenceId: randomUUID(), intentId: id, amountPaise: debit.amount_paise, currency: 'INR',
    chargeId: debit.charge_id, status, occurredAt: new Date().toISOString() }
}

async function deliverDue(id: string) {
  const clock = ledger.prepare('SELECT elapsed_ms FROM delivery_clock WHERE intent_id=?').get(id)
  const elapsed = Number(clock?.elapsed_ms ?? 0)
  const due = ledger.prepare('SELECT id,body FROM deliveries WHERE intent_id=? AND delivered_ms IS NULL AND due_ms<=? ORDER BY due_ms,id').all(id,elapsed)
  for (const delivery of due) {
    const body = JSON.parse(String(delivery.body)) as Observation
    const response = await fetch(`${process.env.APPLICATIONS_URL ?? 'http://applications:4101'}/gateway/callback`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-gateway-signature': signature(body) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) return response.status
    ledger.prepare('UPDATE deliveries SET delivered_ms=? WHERE id=? AND delivered_ms IS NULL').run(elapsed,delivery.id)
  }
  return 200
}

await serve(app => {
  app.post('/charges', (req, res) => {
    if (!authenticated(req.body, req.get('x-gateway-signature'))) return res.sendStatus(403)
    const { intentId: id, amountPaise } = charge.parse(req.body)
    ledger.prepare('INSERT INTO debits VALUES (?, ?, ?, ?) ON CONFLICT(intent_id) DO NOTHING')
      .run(id, randomUUID(), amountPaise, new Date().toISOString())
    const lost = ledger.prepare('UPDATE faults SET lose_response = 0 WHERE intent_id = ? AND lose_response = 1').run(id)
    if (lost.changes) { req.socket.destroy(); return }
    return res.json(latest(id))
  })
  app.post('/status', (req, res) => {
    if (!authenticated(req.body, req.get('x-gateway-signature'))) return res.sendStatus(403)
    const { intentId: id } = z.object({ intentId }).strict().parse(req.body)
    const override = ledger.prepare('SELECT status_override FROM faults WHERE intent_id = ?').get(id)
    const report = latest(id, (override?.status_override ?? 'paid') as Observation['status'])
    return report ? res.json(report) : res.sendStatus(404)
  })
  app.post('/faults/:intentId', requireRole('operator'), (req,res) => {
    const id = intentId.parse(req.params.intentId)
    const config = faults.parse(req.body)
    ledger.prepare('INSERT INTO faults VALUES (?, ?, ?) ON CONFLICT(intent_id) DO UPDATE SET lose_response = excluded.lose_response, status_override = excluded.status_override')
      .run(id, Number(config.loseResponse), config.statusOverride)
    return res.sendStatus(204)
  })
  app.get('/ledger/:intentId', requireRole('operator'), (req,res) => {
    const debit = findDebit(intentId.parse(req.params.intentId))
    const deliveries = ledger.prepare('SELECT due_ms,delivered_ms FROM deliveries WHERE intent_id=? ORDER BY id').all(String(req.params.intentId))
    return res.json({ debits: debit ? [debit] : [], deliveries })
  })
  app.post('/callbacks/:intentId', requireRole('operator'), async (req,res) => {
    const {delayMs,...overrides} = z.object({ evidenceId: z.string().uuid().optional(), status: z.enum(['pending','failed','paid']).optional(),
      occurredAt: z.string().datetime({ offset: true }).optional(), delayMs:z.number().int().min(0).max(86400000).default(0) }).strict().parse(req.body)
    const id = intentId.parse(req.params.intentId)
    const report = latest(id, overrides.status)
    if (!report) return res.sendStatus(404)
    const body = { ...report, ...overrides }
    const elapsed = Number(ledger.prepare('SELECT elapsed_ms FROM delivery_clock WHERE intent_id=?').get(id)?.elapsed_ms ?? 0)
    ledger.prepare('INSERT INTO deliveries(intent_id,due_ms,body) VALUES (?,?,?)').run(id,elapsed+delayMs,JSON.stringify(body))
    const status = await deliverDue(id)
    return res.status(status === 200 && delayMs ? 202 : status).json({evidenceId:body.evidenceId})
  })
  app.post('/clock/:intentId/advance',requireRole('operator'),async (req,res) => {
    const id = intentId.parse(req.params.intentId)
    if (!findDebit(id)) return res.sendStatus(404)
    const { milliseconds } = z.object({milliseconds:z.number().int().min(0).max(86400000)}).strict().parse(req.body)
    ledger.prepare('INSERT INTO delivery_clock VALUES (?,?) ON CONFLICT(intent_id) DO UPDATE SET elapsed_ms=elapsed_ms+excluded.elapsed_ms').run(id,milliseconds)
    res.sendStatus(await deliverDue(id))
  })
})
