const number = Number(process.argv[2])
const arg = process.argv.indexOf('--seed')
const seed = arg >= 0 ? process.argv[arg + 1] : '2026'
if (!seed) throw new Error('A seed value is required')
async function run() {
  switch (number) {
    case 1:
      return (await import('../services/applications/scenario.ts')).run(seed)
    case 2:
    case 4:
      return (await import('../services/examinations/scenario.ts')).run(number, seed)
    case 7:
    case 10:
      return (await import('../services/results/scenario.ts')).run(number, seed)
    default:
      throw new Error('Choose scenario 1, 2, 4, 7 or 10')
  }
}
const evidence = await run()
console.log(JSON.stringify({ scenario: number, seed, passed: true, evidence }))
export {}
