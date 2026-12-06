import { createHmac, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { serve, requireRole, HttpError } from '../../packages/runtime.ts'

const role = z.enum(['sms', 'whatsapp', 'department']).parse(process.env.ROLE)
const ledger = new DatabaseSync(process.env.VENDOR_DB_FILE ?? '/data/vendor.sqlite')
ledger.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, payload TEXT NOT NULL, state TEXT NOT NULL, visible_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, offline INTEGER NOT NULL, drop_every INTEGER NOT NULL, delay_ms INTEGER NOT NULL);
  INSERT OR IGNORE INTO settings VALUES (1,0,0,0);`)
const changes = z.object({
  offline: z.boolean(),
  dropEvery: z.number().int().nonnegative(),
  delayMs: z.number().int().min(0).max(86400000),
})
const message = z
  .object({
    id: z.string().min(1).max(160),
    recipient: z.string().min(1).max(160),
    revision: z.number().int().positive(),
  })
  .strict()

serve((app) => {
  app.put('/faults', requireRole('operator'), (req, res) => {
    const s = changes.parse(req.body)
    ledger
      .prepare('UPDATE settings SET offline=?,drop_every=?,delay_ms=? WHERE id=1')
      .run(Number(s.offline), s.dropEvery, s.delayMs)
    res.json(s)
  })
  app.post(
    '/deliveries',
    (req, res, next) => {
      if (role !== 'department') return requireRole('operator')(req, res, next)
      const expected = createHmac('sha256', process.env.DEPARTMENT_SECRET!)
        .update(JSON.stringify(req.body))
        .digest()
      const actual = Buffer.from(req.get('x-department-signature') ?? '', 'hex')
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
        throw new HttpError(401, 'Invalid signature')
      next()
    },
    (req, res) => {
      const m = message.parse(req.body)
      const payload = JSON.stringify(m)
      const settings = ledger.prepare('SELECT * FROM settings WHERE id=1').get()!
      if (settings.offline) throw new HttpError(503, 'Endpoint offline')
      const prior = ledger.prepare('SELECT payload FROM receipts WHERE id=?').get(m.id)
      if (prior && prior.payload !== payload) throw new HttpError(409, 'Conflicting delivery ID')
      if (!prior) {
        const now = Date.now()
        if (role === 'sms') {
          const recent = ledger
            .prepare('SELECT count(*) AS n FROM receipts WHERE created_at>?')
            .get(now - 1000)!
          if (Number(recent.n) >= 100) throw new HttpError(429, 'Vendor throughput exceeded')
        }
        const next = Number(ledger.prepare('SELECT count(*) AS n FROM receipts').get()!.n) + 1
        const lost =
          role === 'sms' && Number(settings.drop_every) > 0 && next % Number(settings.drop_every) === 0
        ledger
          .prepare('INSERT INTO receipts VALUES(?,?,?,?,?)')
          .run(m.id, payload, lost ? 'unconfirmed' : 'delivered', now + Number(settings.delay_ms), now)
      }
      res.status(202).json({ id: m.id })
    },
  )
  app.get('/deliveries/:id', requireRole('operator'), (req, res) => {
    const row = ledger.prepare('SELECT state,visible_at FROM receipts WHERE id=?').get(String(req.params.id))
    if (!row) throw new HttpError(404, 'Delivery unknown')
    res.json({ id: req.params.id, state: Date.now() < Number(row.visible_at) ? 'pending' : row.state })
  })
})
