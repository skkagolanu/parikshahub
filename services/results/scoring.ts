export const shifts = [1, 2, 3] as const
export type Shift = (typeof shifts)[number]
export type Paper = string[][]
export type AnswerKey = Record<Shift, Paper>
export type Sheet = { candidateId: string; shift: Shift; dob: string; answers: string; imageHash: string }

export function questionScore(answer: string, accepted: string[]) {
  if (!accepted.length || accepted.includes(answer)) return 4
  return answer === '-' ? 0 : -1
}

export function score(sheet: Sheet, key: AnswerKey) {
  const paper = key[sheet.shift]
  const quarters = paper.map((accepted, q) => questionScore(sheet.answers[q], accepted))
  return {
    ...sheet,
    quarters,
    raw: quarters.reduce<number>((a, b) => a + b, 0) / 4,
    wrong: quarters.filter((n) => n < 0).length,
  }
}

export function distribution(marks: number[]) {
  const mean = marks.reduce((a, b) => a + b, 0) / marks.length
  const deviation = Math.sqrt(marks.reduce((sum, x) => sum + (x - mean) ** 2, 0) / marks.length)
  return { mean, deviation }
}

export type NormalisationPolicy = { algorithm: string; zeroVariance: string; decimalPlaces: number }

export function rank(sheets: Sheet[], key: AnswerKey, policy: NormalisationPolicy) {
  if (policy.algorithm !== 'population-zscore' || policy.zeroVariance !== 'overall-mean') {
    throw new RangeError('Unsupported normalisation policy')
  }
  const scored = sheets.map((sheet) => score(sheet, key))
  const overall = distribution(scored.map((s) => s.raw))
  const byShift = shifts.map((shift) =>
    distribution(scored.filter((s) => s.shift === shift).map((s) => s.raw)),
  )
  const rows = scored.map((sheet) => {
    const shift = byShift[sheet.shift - 1]!
    const value =
      shift.deviation === 0
        ? overall.mean
        : ((sheet.raw - shift.mean) / shift.deviation) * overall.deviation + overall.mean
    return {
      ...sheet,
      normalised: Number(value.toFixed(policy.decimalPlaces)),
      shiftStats: shift,
      overallStats: overall,
    }
  })
  rows.sort(
    (a, b) =>
      b.normalised - a.normalised ||
      a.wrong - b.wrong ||
      a.dob.localeCompare(b.dob) ||
      (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0),
  )
  return rows.map((row, i) => ({ ...row, rank: i + 1 }))
}
