import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { requireRole, serve } from '../../packages/runtime.ts'
import { authenticated, signature, type Observation } from '../../packages/payment.contract.ts'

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
  CREATE INDEX IF NOT EXISTS pending_deliveries ON deliveries(intent_id,due_ms) WHERE delivered_ms IS NULL;
  CREATE TABLE IF NOT EXISTS delivery_backoff (
    delivery_id INTEGER PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0, retry_at_ms INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS callback_schedule (intent_id TEXT PRIMARY KEY, delays TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS faults (
    intent_id TEXT PRIMARY KEY, lose_response INTEGER NOT NULL,
    status_override TEXT
  );
`)
const intentId = z.string().uuid()
const charge = z.object({ intentId, amountPaise: z.literal(50000), currency: z.literal('INR') }).strict()
const faults = z
  .object({
    loseResponse: z.boolean().default(false),
    callbackDelaysMs: z.array(z.number().int().min(0).max(86400000)).max(8).default([0]),
    statusOverride: z.enum(['pending', 'failed', 'paid']).nullable().default(null),
  })
  .strict()

function findDebit(id: string) {
  return ledger.prepare('SELECT * FROM debits WHERE intent_id = ?').get(id) as
    { intent_id: string; charge_id: string; amount_paise: 50000; created_at: string } | undefined
}

function latest(id: string, status: Observation['status'] = 'paid'): Observation | undefined {
  const debit = findDebit(id)
  if (!debit) return
  return {
    evidenceId: randomUUID(),
    intentId: id,
    amountPaise: debit.amount_paise,
    currency: 'INR',
    chargeId: debit.charge_id,
    status,
    occurredAt: new Date().toISOString(),
  }
}

function scheduleCallback(id: string, due: number, report: Observation) {
  ledger
    .prepare('INSERT INTO deliveries(intent_id,due_ms,body) VALUES (?,?,?)')
    .run(id, due, JSON.stringify(report))
}

function chargeOnce(id: string, amountPaise: number) {
  ledger.exec('BEGIN IMMEDIATE')
  try {
    const inserted = ledger
      .prepare('INSERT INTO debits VALUES (?, ?, ?, ?) ON CONFLICT(intent_id) DO NOTHING')
      .run(id, randomUUID(), amountPaise, new Date().toISOString())
    const report = latest(id)!
    if (inserted.changes) {
      const configured = ledger.prepare('SELECT delays FROM callback_schedule WHERE intent_id=?').get(id)
      const delays = JSON.parse(String(configured?.delays ?? '[0]')) as number[]
      for (const delay of delays) scheduleCallback(id, delay, report)
    }
    const lost = ledger
      .prepare('UPDATE faults SET lose_response=0 WHERE intent_id=? AND lose_response=1')
      .run(id)
    ledger.exec('COMMIT')
    return { report, lost: !!lost.changes }
  } catch (error) {
    ledger.exec('ROLLBACK')
    throw error
  }
}

async function deliverDue(id: string) {
  const clock = ledger.prepare('SELECT elapsed_ms FROM delivery_clock WHERE intent_id=?').get(id)
  const elapsed = Number(clock?.elapsed_ms ?? 0)
  const due = ledger
    .prepare(
      `SELECT d.id, d.body, coalesce(b.attempts,0) AS attempts FROM deliveries d
    LEFT JOIN delivery_backoff b ON d.id=b.delivery_id
    WHERE d.intent_id=? AND d.delivered_ms IS NULL AND d.due_ms<=? AND coalesce(b.retry_at_ms,0)<=?
    ORDER BY d.due_ms,d.id LIMIT 32`,
    )
    .all(id, elapsed, Date.now())
  let status = 200
  for (const delivery of due) {
    const body = JSON.parse(String(delivery.body)) as Observation
    const response = await fetch(
      `${process.env.APPLICATIONS_URL ?? 'http://applications:4101'}/gateway/callback`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gateway-signature': signature(body) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      },
    ).catch(() => undefined)
    if (response?.ok) {
      ledger
        .prepare('UPDATE deliveries SET delivered_ms=? WHERE id=? AND delivered_ms IS NULL')
        .run(elapsed, delivery.id)
    } else {
      status = response?.status ?? 503
      const attempts = Number(delivery.attempts) + 1
      const retryAt = Date.now() + Math.min(300000, 1000 * 2 ** Math.min(attempts, 9))
      ledger
        .prepare(
          'INSERT INTO delivery_backoff VALUES (?,?,?) ON CONFLICT(delivery_id) DO UPDATE SET attempts=excluded.attempts,retry_at_ms=excluded.retry_at_ms',
        )
        .run(delivery.id, attempts, retryAt)
    }
  }
  return status
}

async function dispatchCallbacks() {
  const due = ledger
    .prepare(
      `SELECT DISTINCT d.intent_id FROM deliveries d
    LEFT JOIN delivery_clock c USING(intent_id) LEFT JOIN delivery_backoff b ON d.id=b.delivery_id
    WHERE d.delivered_ms IS NULL AND d.due_ms<=coalesce(c.elapsed_ms,0) AND coalesce(b.retry_at_ms,0)<=?
    LIMIT 16`,
    )
    .all(Date.now())
  await Promise.all(due.map((row) => deliverDue(String(row.intent_id))))
}

await serve((app) => {
  app.post('/charges', (req, res) => {
    if (!authenticated(req.body, req.get('x-gateway-signature'))) return res.sendStatus(403)
    const { intentId: id, amountPaise } = charge.parse(req.body)
    const { report, lost } = chargeOnce(id, amountPaise)
    if (lost) {
      req.socket.destroy()
      return
    }
    return res.json(report)
  })
  app.post('/status', (req, res) => {
    if (!authenticated(req.body, req.get('x-gateway-signature'))) return res.sendStatus(403)
    const { intentId: id } = z.object({ intentId }).strict().parse(req.body)
    const override = ledger.prepare('SELECT status_override FROM faults WHERE intent_id = ?').get(id)
    const report = latest(id, (override?.status_override ?? 'paid') as Observation['status'])
    return report ? res.json(report) : res.sendStatus(404)
  })
  app.post('/faults/:intentId', requireRole('operator'), (req, res) => {
    const id = intentId.parse(req.params.intentId)
    const config = faults.parse(req.body)
    ledger
      .prepare(
        'INSERT INTO faults VALUES (?, ?, ?) ON CONFLICT(intent_id) DO UPDATE SET lose_response = excluded.lose_response, status_override = excluded.status_override',
      )
      .run(id, Number(config.loseResponse), config.statusOverride)
    ledger
      .prepare(
        'INSERT INTO callback_schedule VALUES (?,?) ON CONFLICT(intent_id) DO UPDATE SET delays=excluded.delays',
      )
      .run(id, JSON.stringify(config.callbackDelaysMs))
    return res.sendStatus(204)
  })
  app.get('/ledger/:intentId', requireRole('operator'), (req, res) => {
    const debit = findDebit(intentId.parse(req.params.intentId))
    const deliveries = ledger
      .prepare('SELECT due_ms,delivered_ms FROM deliveries WHERE intent_id=? ORDER BY id')
      .all(String(req.params.intentId))
    return res.json({ debits: debit ? [debit] : [], deliveries })
  })
  app.post('/callbacks/:intentId', requireRole('operator'), async (req, res) => {
    const { delayMs, ...overrides } = z
      .object({
        evidenceId: z.string().uuid().optional(),
        status: z.enum(['pending', 'failed', 'paid']).optional(),
        occurredAt: z.string().datetime({ offset: true }).optional(),
        delayMs: z.number().int().min(0).max(86400000).default(0),
      })
      .strict()
      .parse(req.body)
    const id = intentId.parse(req.params.intentId)
    const report = latest(id, overrides.status)
    if (!report) return res.sendStatus(404)
    const body = { ...report, ...overrides }
    const elapsed = Number(
      ledger.prepare('SELECT elapsed_ms FROM delivery_clock WHERE intent_id=?').get(id)?.elapsed_ms ?? 0,
    )
    scheduleCallback(id, elapsed + delayMs, body)
    const status = await deliverDue(id)
    return res.status(status === 200 && delayMs ? 202 : status).json({ evidenceId: body.evidenceId })
  })
  app.post('/clock/:intentId/advance', requireRole('operator'), async (req, res) => {
    const id = intentId.parse(req.params.intentId)
    if (!findDebit(id)) return res.sendStatus(404)
    const { milliseconds } = z
      .object({ milliseconds: z.number().int().min(0).max(86400000) })
      .strict()
      .parse(req.body)
    ledger
      .prepare(
        'INSERT INTO delivery_clock VALUES (?,?) ON CONFLICT(intent_id) DO UPDATE SET elapsed_ms=elapsed_ms+excluded.elapsed_ms',
      )
      .run(id, milliseconds)
    res.sendStatus(await deliverDue(id))
  })
})

async function pollCallbacks() {
  try {
    await dispatchCallbacks()
  } catch (error) {
    console.error('Gateway callback dispatch failed', error instanceof Error ? error.message : error)
  } finally {
    setTimeout(pollCallbacks, 500).unref()
  }
}
void pollCallbacks()
