import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { allocate, type Applicant, type Seat } from './allocation.ts'

function candidate(
  candidateId: string,
  preferences: string[],
  accessible = false,
  scribe = false,
): Applicant {
  return {
    examId: 'exam',
    candidateId,
    appliedAt: '2026-01-01T00:00:00Z',
    preferences,
    accessible,
    scribe,
    dob: '2000-01-01',
    photoKey: 'demo',
  }
}

function seat(district: string, number: number, accessible = false, scribe = false): Seat {
  return { centre: district, district, number, shift: 1, accessible, scribe }
}

describe('allocation', () => {
  it('keeps the only scribe place available and resolves a district bottleneck', () => {
    const people = [
      candidate('A', ['west', 'east', 'north']),
      candidate('B', ['west', 'north', 'south'], true, true),
    ]
    const seats = [seat('west', 1, true, true), seat('east', 1)]
    const result = allocate(people, seats)
    expect(result.shortage).toEqual([])
    expect(result.assignments.map((a) => a.seat.district)).toEqual(['east', 'west'])
  })

  it('breaks ties by date and then identifier', () => {
    const a = candidate('A', ['west', 'east', 'north'])
    const z = candidate('Z', a.preferences)
    const seats = [seat('west', 1), seat('east', 1)]
    expect(allocate([z, a], seats).assignments[0]!.seat.district).toBe('west')
    z.appliedAt = '2025-12-31T23:00:00Z'
    expect(allocate([a, z], seats).assignments[0]!.seat.district).toBe('east')
  })

  it('preserves preference, capacity, accessibility and determinism across input permutations', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 1, maxLength: 35 }),
        fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 1, maxLength: 35 }),
        (peopleTypes, seatTypes) => {
          const people = peopleTypes.map((kind, i) =>
            candidate(String(i), ['w', 'e', 'n'], kind > 0, kind === 2),
          )
          const seats = seatTypes.map((kind, i) => seat(['w', 'e', 'n'][i % 3]!, i + 1, kind > 0, kind === 2))
          const { assignments, digest, shortage } = allocate(people, seats)
          expect(allocate([...people].reverse(), [...seats].reverse()).digest).toBe(digest)
          expect(new Set(assignments.map((a) => a.seat.number)).size).toBe(assignments.length)
          expect(new Set([...assignments.map((a) => a.candidateId), ...shortage]).size).toBe(people.length)
          for (const a of assignments) {
            const person = people[Number(a.candidateId)]!
            expect(person.preferences).toContain(a.seat.district)
            expect(!person.accessible || a.seat.accessible).toBe(true)
            expect(!person.scribe || a.seat.scribe).toBe(true)
          }
          const feasible = [0, 1, 2].every(
            (level) =>
              peopleTypes.filter((t) => t >= level).length <= seatTypes.filter((t) => t >= level).length,
          )
          expect(shortage.length === 0).toBe(feasible)
        },
      ),
    )
  })
})
