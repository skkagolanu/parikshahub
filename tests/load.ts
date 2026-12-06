import { performance } from 'node:perf_hooks'
import { demoToken } from '../packages/runtime.ts'

const base = process.env.RESULTS_URL ?? 'http://localhost:4103'
const exam = process.env.EXAM_ID ?? 'demo'
const seconds = Number(process.env.LOAD_SECONDS ?? 5)
const stages = (process.env.LOAD_CONCURRENCY ?? '1,8,32,96,192').split(',').map(Number)
if (!(seconds > 0) || stages.some((n) => !Number.isSafeInteger(n) || n < 1))
  throw new Error('Invalid load profile')
const progress = await fetch(base + '/exams/' + exam + '/progress', {
  headers: { authorization: 'Bearer ' + demoToken('operator', 'operator') },
})
if (!progress.ok) throw new Error(await progress.text())
const { candidates, publication } = await progress.json()
if (!publication || !candidates) throw new Error('Publish the demo fixture first')
const requests = Array.from({ length: candidates }, (_, i) => {
  const candidate = i === 0 ? 'demo-candidate' : 'demo-' + i
  return {
    url: base + '/exams/' + exam + '/results/' + candidate,
    headers: { authorization: 'Bearer ' + demoToken('candidate', candidate) },
    candidate,
  }
})
for (const concurrency of stages) {
  const durations: number[] = []
  let errors = 0,
    next = 0
  const start = performance.now()
  async function work() {
    while (performance.now() - start < seconds * 1000) {
      const request = requests[next++ % requests.length]!
      const before = performance.now()
      try {
        const response = await fetch(request.url, {
          headers: request.headers,
          signal: AbortSignal.timeout(10000),
        })
        if (!response.ok || (await response.json()).candidateId !== request.candidate) errors++
      } catch {
        errors++
      }
      durations.push(performance.now() - before)
    }
  }
  await Promise.all(Array.from({ length: concurrency }, work))
  const elapsed = (performance.now() - start) / 1000
  durations.sort((a, b) => a - b)
  console.log(
    JSON.stringify({
      exam,
      candidates,
      concurrency,
      seconds: +elapsed.toFixed(2),
      requests: next,
      errors,
      rps: +(next / elapsed).toFixed(1),
      p95ms: +durations[Math.ceil(next * 0.95) - 1]!.toFixed(1),
    }),
  )
  if (errors) process.exitCode = 1
}
