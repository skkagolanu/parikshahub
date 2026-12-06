import { describe, it, expect } from 'vitest'
import { decodeSheet } from './sheet-image.ts'
import { encodeSheet } from '../../simulators/scanning/image.ts'
import { questionScore, rank, type AnswerKey } from './scoring.ts'

describe('scoring', () => {
  it('measures drops and multiple accepted answers in integer quarter-marks', () => {
    expect(['A', 'B', 'C', 'D', '-'].map((a) => questionScore(a, ['B', 'C']))).toEqual([-1, 4, 4, -1, 0])
    expect(questionScore('-', [])).toBe(4)
  })
  it('uses the cohort mean for zero-variance shifts and stable merit tie breakers', () => {
    const paper = Array.from({ length: 150 }, () => ['A'])
    const key: AnswerKey = { 1: paper, 2: paper, 3: paper }
    const rows = rank(
      [
        { candidateId: 'b', shift: 1, dob: '2001-01-01', answers: 'A'.repeat(150), imageHash: 'one' },
        { candidateId: 'c', shift: 1, dob: '2000-01-01', answers: 'A'.repeat(150), imageHash: 'two' },
        { candidateId: 'a', shift: 1, dob: '2000-01-01', answers: 'A'.repeat(150), imageHash: 'three' },
        { candidateId: 'z', shift: 2, dob: '1999-01-01', answers: 'B'.repeat(150), imageHash: 'four' },
      ],
      key,
      { algorithm: 'population-zscore', zeroVariance: 'overall-mean', decimalPlaces: 2 },
    )
    expect(rows.map((s) => s.candidateId)).toEqual(['a', 'c', 'b', 'z'])
    expect(rows.every((s) => s.normalised === 103.13)).toBe(true)
  })
  it('decodes the uploaded image and rejects multiply marked answer rows', () => {
    const answers = 'ABCD-'.repeat(30)
    expect(decodeSheet(encodeSheet(answers))).toEqual(answers)
    expect(() =>
      decodeSheet(Buffer.from(encodeSheet(answers).toString().replace('1 0 0 0', '1 1 0 0'))),
    ).toThrow()
  })
})
