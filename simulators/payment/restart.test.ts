import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { signature, type Observation } from '../../packages/payment.contract.ts'
import { demoToken } from '../../packages/runtime.ts'

it('recovers a debit and its scheduled callbacks after the gateway is killed', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'gateway-recovery-'))
  const delivered: Observation[] = []
  const receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const report = JSON.parse(Buffer.concat(chunks).toString()) as Observation
    if (signature(report) !== request.headers['x-gateway-signature']) {
      response.writeHead(403).end()
      return
    }
    delivered.push(report)
    response.writeHead(204).end()
  })
  const reserve = createServer()
  let child: ChildProcess | undefined
  async function stopGateway() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    }
  }
  try {
    vi.stubEnv('CALLBACK_SECRET', randomUUID())
    vi.stubEnv('DEMO_SECRET', randomUUID())
    receiver.listen(0, '127.0.0.1')
    await once(receiver, 'listening')
    reserve.listen(0, '127.0.0.1')
    await once(reserve, 'listening')
    const port = (reserve.address() as AddressInfo).port
    const address = 'http://127.0.0.1:' + port
    await new Promise<void>((resolve) => reserve.close(() => resolve()))
    async function startGateway() {
      child = spawn(process.execPath, ['--import', 'tsx', 'simulators/payment/main.ts'], {
        env: {
          ...process.env,
          PORT: String(port),
          GATEWAY_DB_FILE: join(folder, 'gateway.sqlite'),
          APPLICATIONS_URL: 'http://127.0.0.1:' + (receiver.address() as AddressInfo).port,
        },
        stdio: 'ignore',
      })
      for (let attempt = 0; attempt < 160; attempt++) {
        if (child.exitCode !== null) throw new Error('Gateway exited during startup')
        if (
          await fetch(address + '/health')
            .then((res) => res.ok)
            .catch(() => false)
        )
          return
        await delay(100)
      }
      throw new Error('Gateway startup timed out')
    }
    const auth = 'Bearer ' + demoToken('operator', 'recovery-test')
    const id = randomUUID()
    const charge = { intentId: id, amountPaise: 50000, currency: 'INR' }
    const pay = () =>
      fetch(address + '/charges', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gateway-signature': signature(charge) },
        body: JSON.stringify(charge),
      })
    const post = (path: string, body: unknown) =>
      fetch(address + path, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    await startGateway()
    expect((await post('/faults/' + id, { loseResponse: true, callbackDelaysMs: [20, 3600020] })).ok).toBe(
      true,
    )
    await expect(pay()).rejects.toThrow()
    await stopGateway()
    await startGateway()
    const retries = await Promise.all(Array.from({ length: 8 }, pay))
    expect(retries.every((res) => res.ok)).toBe(true)
    expect((await post('/clock/' + id + '/advance', { milliseconds: 20 })).ok).toBe(true)
    expect(delivered).toHaveLength(1)
    await stopGateway()
    await startGateway()
    expect((await post('/clock/' + id + '/advance', { milliseconds: 3600000 })).ok).toBe(true)
    expect(delivered[1]).toEqual(delivered[0])
    const ledger = await fetch(address + '/ledger/' + id, { headers: { authorization: auth } }).then((res) =>
      res.json(),
    )
    expect(ledger.debits).toHaveLength(1)
    expect(ledger.debits[0].charge_id).toBe(delivered[0].chargeId)
    expect(ledger.deliveries.map((row: { delivered_ms: number }) => row.delivered_ms)).toEqual([20, 3600020])
  } finally {
    await stopGateway()
    receiver.closeAllConnections()
    if (receiver.listening) await new Promise<void>((resolve) => receiver.close(() => resolve()))
    if (reserve.listening) await new Promise<void>((resolve) => reserve.close(() => resolve()))
    await rm(folder, { force: true, recursive: true })
    vi.unstubAllEnvs()
  }
}, 60000)
