import { createHash } from 'node:crypto'

export interface Applicant {
  examId: string
  candidateId: string
  appliedAt: string
  preferences: string[]
  accessible: boolean
  scribe: boolean
  dob: string
  photoKey: string
}

export interface Seat {
  centre: string
  district: string
  shift: number
  number: number
  accessible: boolean
  scribe: boolean
}

export interface Assignment {
  candidateId: string
  seat: Seat
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function requirement(accessible: boolean, scribe: boolean): number {
  return scribe ? 2 : accessible ? 1 : 0
}

export function allocate(applicants: Applicant[], seats: Seat[]) {
  const candidates = [...applicants].sort(
    (a, b) =>
      Date.parse(a.appliedAt) - Date.parse(b.appliedAt) ||
      compareText(a.appliedAt, b.appliedAt) ||
      compareText(a.candidateId, b.candidateId),
  )
  const sortedSeats = [...seats].sort(
    (a, b) => compareText(a.centre, b.centre) || a.shift - b.shift || a.number - b.number,
  )
  const byDistrict = new Map<string, Seat[][]>()
  for (const seat of sortedSeats) {
    const buckets = byDistrict.get(seat.district) ?? [[], [], []]
    buckets[requirement(seat.accessible, seat.scribe)]!.push(seat)
    byDistrict.set(seat.district, buckets)
  }
  const available = new Map(
    Array.from(byDistrict, ([district, buckets]) => [
      district,
      buckets.map((bucket) => [...bucket].reverse()),
    ]),
  )
  const assigned = new Map<string, Seat>()
  const occupants = new Map<Seat, Applicant>()
  function place(candidate: Applicant, seat: Seat) {
    assigned.set(candidate.candidateId, seat)
    occupants.set(seat, candidate)
  }

  for (let rank = 0; rank < 3; rank++) {
    for (const candidate of candidates) {
      if (assigned.has(candidate.candidateId)) continue
      const buckets = available.get(candidate.preferences[rank]!)
      if (!buckets) continue
      for (let level = requirement(candidate.accessible, candidate.scribe); level <= 2; level++) {
        const seat = buckets[level]!.pop()
        if (!seat) continue
        place(candidate, seat)
        break
      }
    }
  }

  function fillVacancy(start: Applicant): boolean {
    const queue = [start]
    const arrivedVia = new Map<Applicant, { from: Applicant; seat: Seat }>()
    const seenSeats = new Set<Seat>()
    for (let head = 0; head < queue.length; head++) {
      const candidate = queue[head]!
      for (const district of candidate.preferences) {
        const buckets = byDistrict.get(district)
        if (!buckets) continue
        for (let level = requirement(candidate.accessible, candidate.scribe); level <= 2; level++) {
          for (const seat of buckets[level]!) {
            if (seenSeats.has(seat)) continue
            seenSeats.add(seat)
            const occupant = occupants.get(seat)
            if (!occupant) {
              place(candidate, seat)
              let previous = arrivedVia.get(candidate)
              while (previous) {
                place(previous.from, previous.seat)
                previous = arrivedVia.get(previous.from)
              }
              return true
            }
            if (occupant !== start && !arrivedVia.has(occupant)) {
              arrivedVia.set(occupant, { from: candidate, seat })
              queue.push(occupant)
            }
          }
        }
      }
    }
    return false
  }

  for (const candidate of candidates) {
    if (!assigned.has(candidate.candidateId)) fillVacancy(candidate)
  }

  const assignments: Assignment[] = Array.from(assigned, ([candidateId, seat]) => ({
    candidateId,
    seat,
  })).sort((a, b) => compareText(a.candidateId, b.candidateId))
  const digest = createHash('sha256')
    .update(
      JSON.stringify(
        assignments.map(({ candidateId, seat }) => [candidateId, seat.centre, seat.shift, seat.number]),
      ),
    )
    .digest('hex')
  return {
    assignments,
    digest,
    shortage: candidates.filter((c) => !assigned.has(c.candidateId)).map((c) => c.candidateId),
  }
}
