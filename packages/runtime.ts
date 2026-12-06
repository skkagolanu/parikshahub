import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import amqp, { type ConfirmChannel, type ConsumeMessage, type Options } from 'amqplib'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import express, { type ErrorRequestHandler, type Express, type Request, type RequestHandler } from 'express'
import pg, { type PoolClient } from 'pg'
import { ZodError } from 'zod'

type Actor = { id: string; role: string }
type Event = { id: string; type: string; payload: Record<string, unknown>; correlationId: string }
type Handler = (client: PoolClient, event: Event) => Promise<void>
type Broker = {
  channel: ConfirmChannel
  signal: AbortSignal
  close: () => Promise<void>
}

const correlation = new AsyncLocalStorage<string>()
const demoAccounts = new Map([
  ['candidate', 'demo-candidate'],
  ['operator', 'operator'],
  ['hub', 'hub'],
])
const eventExchange = 'parikshahub.events'
const retryDelays = [500, 1_000, 2_000, 4_000]
const pollInterval = 250

export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL })
db.on('error', (error) => console.error('PostgreSQL idle client failed', error.message))

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

function env(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

export async function tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect()
  let discard = false
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      discard = true
    }
    throw error
  } finally {
    client.release(discard)
  }
}

export async function emit(
  client: PoolClient,
  type: string,
  payload: unknown,
  correlationId = correlation.getStore() ?? randomUUID(),
): Promise<void> {
  await client.query(
    'INSERT INTO runtime_outbox (id, type, payload, correlation_id) VALUES ($1, $2, $3, $4)',
    [randomUUID(), type, JSON.stringify(payload ?? null), correlationId],
  )
}

export async function migrate(migration: string): Promise<void> {
  const digest = createHash('sha256').update(migration).digest('hex')
  await tx(async (client) => {
    const database = drizzle(client)
    await database.execute(sql`SELECT pg_advisory_xact_lock(1743602992, 1)`)
    await database.execute(sql`
      CREATE TABLE IF NOT EXISTS runtime_migrations (
        digest text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS runtime_outbox (
        id uuid PRIMARY KEY,
        type text NOT NULL,
        payload jsonb NOT NULL,
        correlation_id text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        published_at timestamptz,
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS runtime_outbox_pending
        ON runtime_outbox (next_attempt_at, created_at, id) WHERE published_at IS NULL;
      CREATE TABLE IF NOT EXISTS runtime_inbox (
        queue text NOT NULL,
        event_id text NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        processed_at timestamptz,
        PRIMARY KEY (queue, event_id)
      );
    `)
    const applied = await database.execute(
      sql`SELECT digest FROM runtime_migrations WHERE digest = ${digest}`,
    )
    if (applied.rows.length) return
    if (migration.trim()) await database.execute(sql.raw(migration))
    await database.execute(sql`INSERT INTO runtime_migrations (digest) VALUES (${digest})`)
  })
  if (!relayStarted) {
    relayStarted = true
    void relay()
  }
}

function signature(body: string): Buffer {
  return createHmac('sha256', env('DEMO_SECRET')).update(body).digest()
}

function sameBytes(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right)
}

export function demoToken(role: string, id: string): string {
  const body = Buffer.from(
    JSON.stringify({
      id,
      role,
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    }),
  ).toString('base64url')
  return `${body}.${signature(body).toString('base64url')}`
}

export function actor(req: Request): Actor {
  const match = /^Bearer ([\w-]+)\.([\w-]{43})$/i.exec(req.get('authorization') ?? '')
  if (match && process.env.DEMO_SECRET) {
    const [, body, mac] = match
    if (sameBytes(Buffer.from(mac), Buffer.from(signature(body).toString('base64url')))) {
      try {
        const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
        if (
          typeof claims?.id === 'string' &&
          claims.id &&
          typeof claims.role === 'string' &&
          claims.role &&
          Number.isSafeInteger(claims.exp) &&
          claims.exp > Math.floor(Date.now() / 1_000)
        ) {
          return { id: claims.id, role: claims.role }
        }
      } catch {
        throw new HttpError(401, 'Invalid bearer token')
      }
    }
  }
  throw new HttpError(401, 'Missing, invalid, or expired bearer token')
}

export function requireRole(role: string): RequestHandler {
  return (req, _res, next) => {
    if (actor(req).role !== role) throw new HttpError(403, 'Forbidden')
    next()
  }
}

export async function serve(register: (app: Express) => void) {
  const app = express()
  app.disable('x-powered-by')
  app.use((req, res, next) => {
    const header = req.get('x-correlation-id')
    const id = header && Buffer.byteLength(header) <= 255 ? header : randomUUID()
    req.headers['x-correlation-id'] = id
    res.set('x-correlation-id', id)
    correlation.run(id, next)
  })
  app.use(express.json({ limit: '20mb' }))
  app.use(express.raw({ type: ['application/octet-stream', 'application/pdf', 'image/*'], limit: '20mb' }))
  app.get('/health', (_req, res) => res.json({ ok: true }))
  app.post('/session', (req, res) => {
    const { role, id, password } = req.body ?? {}
    const accountRole = role ?? [...demoAccounts].find(([, accountId]) => accountId === id)?.[0]
    const accountId = demoAccounts.get(accountRole)
    const expected =
      accountRole === 'candidate'
        ? process.env.DEMO_PASSWORD
        : accountRole === 'operator'
          ? process.env.OPERATOR_PASSWORD
          : accountRole === 'hub'
            ? process.env.HUB_PASSWORD
            : undefined
    if (
      !accountId ||
      (id !== undefined && id !== accountId) ||
      typeof password !== 'string' ||
      !expected ||
      !sameBytes(Buffer.from(password), Buffer.from(expected))
    ) {
      throw new HttpError(401, 'Invalid demo credentials')
    }
    res.set('cache-control', 'no-store')
    res.json({ token: demoToken(accountRole, accountId), id: accountId, role: accountRole })
  })
  register(app)
  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error)
    const status = error instanceof ZodError ? 400 : error?.status
    if (Number.isInteger(status) && status >= 400 && status < 500) {
      res.status(status).json({ error: error instanceof ZodError ? 'Invalid request' : error.message })
      return
    }
    if (!(error instanceof HttpError)) console.error('HTTP request failed', error)
    res
      .status(error instanceof HttpError ? error.status : 500)
      .json({ error: error instanceof HttpError ? error.message : 'Internal server error' })
  }
  app.use(handleError)
  const server = createServer(app)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(Number(process.env.PORT ?? 3000), '0.0.0.0', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return server
}

function queueBindings(): [string, string[]][] {
  const bindings: unknown = JSON.parse(process.env.QUEUE_BINDINGS ?? '{}')
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) {
    throw new Error('QUEUE_BINDINGS must map queue names to arrays of event types')
  }
  return Object.entries(bindings).map(([queue, types]) => {
    if (
      !queue ||
      !Array.isArray(types) ||
      !types.every((type) => typeof type === 'string' && type.length > 0)
    ) {
      throw new Error('QUEUE_BINDINGS must map queue names to arrays of event types')
    }
    return [queue, types]
  })
}

async function bindQueue(channel: ConfirmChannel, queue: string, types: string[]) {
  await channel.assertQueue(queue, { durable: true })
  for (const type of types) await channel.bindQueue(queue, eventExchange, type)
}

async function openBroker(configure: (channel: ConfirmChannel) => Promise<void>): Promise<Broker> {
  const connection = await amqp.connect(env('BROKER_URL'), { timeout: 5_000 })
  const closed = new AbortController()
  const abort = (error?: Error) => closed.abort(error)
  connection.on('error', abort)
  connection.once('close', abort)
  const close = async () => {
    await connection.close().catch(() => undefined)
  }
  try {
    const channel = await connection.createConfirmChannel()
    channel.on('error', abort)
    channel.once('close', abort)
    await channel.assertExchange(eventExchange, 'topic', { durable: true })
    await configure(channel)
    return { channel, signal: closed.signal, close }
  } catch (error) {
    await close()
    throw error
  }
}

function publish(broker: Broker, exchange: string, key: string, content: Buffer, metadata: Options.Publish) {
  const { channel, signal } = broker
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const publicationId = randomUUID()
    const timeout = setTimeout(() => finish(new Error(`Publish confirmation timed out for ${key}`)), 10_000)
    const onAbort = () => finish(signal.reason)
    const onReturn = (message: ConsumeMessage) => {
      if (message.properties.headers?.['runtime-publication-id'] === publicationId) {
        finish(new Error(`No queue accepted ${key}`))
      }
    }
    function finish(error?: unknown) {
      clearTimeout(timeout)
      signal.removeEventListener('abort', onAbort)
      channel.off('return', onReturn)
      if (error) reject(error)
      else resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    channel.on('return', onReturn)
    try {
      channel.publish(
        exchange,
        key,
        content,
        {
          ...metadata,
          headers: { ...metadata.headers, 'runtime-publication-id': publicationId },
          mandatory: true,
          persistent: true,
        },
        finish,
      )
    } catch (error) {
      finish(error)
    }
  })
}

let relayStarted = false

async function relay() {
  for (;;) {
    let broker: Broker | undefined
    try {
      for (let i = 0; i < 32; i++) {
        const more = await tx(async (client) => {
          const {
            rows: [event],
          } = await client.query<Event & { attempts: number }>(`
            SELECT id, type, payload, correlation_id AS "correlationId", attempts
            FROM runtime_outbox
            WHERE published_at IS NULL AND next_attempt_at <= clock_timestamp()
            ORDER BY next_attempt_at, created_at, id
            LIMIT 1 FOR UPDATE SKIP LOCKED
          `)
          if (!event) return false
          const { attempts, ...envelope } = event
          try {
            broker ??= await openBroker(async (channel) => {
              for (const [queue, types] of queueBindings()) await bindQueue(channel, queue, types)
            })
            await publish(
              broker,
              eventExchange,
              event.type,
              Buffer.from(JSON.stringify({ version: 1, ...envelope })),
              {
                contentType: 'application/json',
                messageId: event.id,
                correlationId: event.correlationId,
                type: event.type,
              },
            )
          } catch (error) {
            console.error('Outbox publish failed', event.id, error instanceof Error ? error.message : error)
            await client.query(
              `
              UPDATE runtime_outbox
              SET attempts = attempts + 1, next_attempt_at = clock_timestamp() + $2 * interval '1 millisecond'
              WHERE id = $1
            `,
              [event.id, Math.min(30_000, 500 * 2 ** Math.min(attempts, 6))],
            )
            return false
          }
          await client.query('UPDATE runtime_outbox SET published_at = clock_timestamp() WHERE id = $1', [
            event.id,
          ])
          return true
        })
        if (!more) break
      }
    } catch (error) {
      console.error('Outbox relay failed', error instanceof Error ? error.message : error)
    } finally {
      await broker?.close()
    }
    await delay(pollInterval, undefined, { ref: false })
  }
}

function decodeEvent(message: ConsumeMessage): Event {
  const event = JSON.parse(message.content.toString('utf8'))
  if (
    (event?.version ?? 1) !== 1 ||
    typeof event?.id !== 'string' ||
    !event.id ||
    typeof event.type !== 'string' ||
    typeof event.correlationId !== 'string' ||
    !Object.hasOwn(event, 'payload')
  ) {
    throw new Error('Invalid event envelope')
  }
  return event
}

async function deliver(
  broker: Broker,
  queue: string,
  types: string[],
  handler: Handler,
  message: ConsumeMessage,
) {
  const deadLetter = () =>
    publish(broker, '', `${queue}.dead`, message.content, {
      contentType: message.properties.contentType,
      messageId: message.properties.messageId,
      correlationId: message.properties.correlationId,
      type: message.properties.type,
    })
  let event: Event
  try {
    event = decodeEvent(message)
    if (!types.includes(event.type)) throw new Error('Unexpected event type')
  } catch {
    await deadLetter()
    broker.channel.ack(message)
    return
  }

  while (!broker.signal.aborted) {
    const wait = await tx(async (client) => {
      await client.query(
        'INSERT INTO runtime_inbox (queue, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [queue, event.id],
      )
      const {
        rows: [entry],
      } = await client.query<{
        processed_at: Date | null
        attempts: number
        wait_ms: number
      }>(
        `
        SELECT processed_at, attempts,
          GREATEST(0, ceil(extract(epoch FROM next_attempt_at - clock_timestamp()) * 1000))::integer AS wait_ms
        FROM runtime_inbox WHERE queue = $1 AND event_id = $2 FOR UPDATE
      `,
        [queue, event.id],
      )
      if (entry.processed_at) return 0
      if (entry.wait_ms > 0) return entry.wait_ms
      broker.signal.throwIfAborted()
      if (entry.attempts > retryDelays.length) {
        await deadLetter()
      } else {
        await client.query('SAVEPOINT runtime_handler')
        try {
          await correlation.run(event.correlationId, () => handler(client, event))
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT runtime_handler')
          const backoff = retryDelays[entry.attempts] ?? 0
          await client.query(
            `
            UPDATE runtime_inbox
            SET attempts = attempts + 1, next_attempt_at = clock_timestamp() + $3 * interval '1 millisecond'
            WHERE queue = $1 AND event_id = $2
          `,
            [queue, event.id, backoff],
          )
          console.error(
            'Event handler failed',
            queue,
            event.id,
            error instanceof Error ? error.message : error,
          )
          return Math.max(backoff, 1)
        }
        await client.query('RELEASE SAVEPOINT runtime_handler')
      }
      await client.query(
        'UPDATE runtime_inbox SET processed_at = clock_timestamp() WHERE queue = $1 AND event_id = $2',
        [queue, event.id],
      )
      return 0
    })
    if (!wait) {
      if (!broker.signal.aborted) broker.channel.ack(message)
      return
    }
    await delay(wait, undefined, { signal: broker.signal })
  }
}

export function consume(queue: string, types: string[], handler: Handler): Promise<void> {
  return new Promise((resolve) => {
    void runConsumer(queue, [...types], handler, resolve)
  })
}

async function runConsumer(queue: string, types: string[], handler: Handler, ready: () => void) {
  for (;;) {
    let broker: Broker | undefined
    try {
      const active = await openBroker(async (channel) => {
        await bindQueue(channel, queue, types)
        await channel.assertQueue(`${queue}.dead`, { durable: true })
        await channel.prefetch(8)
      })
      broker = active
      await new Promise<void>((resolve, reject) => {
        if (active.signal.aborted) {
          reject(active.signal.reason)
          return
        }
        active.signal.addEventListener('abort', () => reject(active.signal.reason), { once: true })
        void active.channel
          .consume(
            queue,
            (message) => {
              if (!message) {
                resolve()
                return
              }
              void deliver(active, queue, types, handler, message).catch(reject)
            },
            { noAck: false },
          )
          .then(ready, reject)
      })
    } catch (error) {
      console.error('Consumer disconnected', queue, error instanceof Error ? error.message : error)
    } finally {
      await broker?.close()
    }
    await delay(1_000)
  }
}

let objectStore: { client: S3Client; bucket: string } | undefined

function storage() {
  objectStore ??= {
    bucket: env('S3_BUCKET'),
    client: new S3Client({
      endpoint: env('S3_ENDPOINT'),
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: env('S3_ACCESS_KEY'), secretAccessKey: env('S3_SECRET_KEY') },
    }),
  }
  return objectStore
}

export async function putObject(key: string, buffer: Buffer, contentType: string): Promise<void> {
  const { client, bucket } = storage()
  await client.send(
    new PutObjectCommand({ Bucket: bucket, Key: key, Body: buffer, ContentType: contentType }),
  )
}

export async function getObject(key: string): Promise<Buffer> {
  const { client, bucket } = storage()
  const { Body } = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
  if (!Body) throw new Error('Object response body is missing')
  return Buffer.from(await Body.transformToByteArray())
}
