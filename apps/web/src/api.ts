export type Role = 'candidate' | 'operator'

export const accounts = {
  candidate: 'demo-candidate',
  operator: 'operator',
} as const

export type Session = { token: string; role: Role; actor: string }

export type ApplicationInput = {
  examId: string
  preferences: string[]
  dob: string
  accessible: boolean
  scribe: boolean
}

export type Application = ApplicationInput & {
  candidateId: string
  appliedAt: string
  amountPaise: number
  state: 'pending' | 'paid' | 'waived'
  intentId: string
  chargeId: string | null
}

export type AdmitCard = {
  centre: string
  shift: number
  number: number
  state: 'pending' | 'ready'
}

type Marks = {
  raw: number
  normalised: number
  rank: number
}

export type ExamResult = Marks & {
  shift: number
  wrong: number
  version: number
  reason: string
  previous: Marks | null
  changes: {
    question: number
    answer: string
    before: string[]
    after: string[]
    previousMarks: number
    marks: number
  }[]
}

export type Allocation = {
  state: 'queued' | 'allocated' | 'shortage'
  shortage: string[]
  assignments: {
    candidateId: string
    seat: {
      district: string
      centre: string
      shift: number
      number: number
      accessible: boolean
      scribe: boolean
    }
  }[]
}

export type Progress = {
  candidates: number
  sheets: number
  conflicts: number
  marks: number
  scored: number[]
  publication: { version: number; at: string } | null
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export function errorMessage(error: unknown) {
  return error instanceof ApiError ? error.message : 'Could not reach the service. Try again.'
}

async function request(
  path: string,
  options: {
    token?: string
    method?: 'POST'
    body?: unknown
    signal?: AbortSignal
  } = {},
) {
  const { token, method, body, signal } = options
  const headers = new Headers()
  if (token) headers.set('Authorization', 'Bearer ' + token)
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  const response = await fetch('/api/' + path, {
    method,
    headers,
    signal,
    cache: 'no-store',
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (response.ok) return response

  const data = await response.json().catch(() => null)
  let message =
    response.status >= 500
      ? 'The service could not complete the request. Try again.'
      : 'The request could not be completed.'
  if (typeof data?.error === 'string') message = data.error
  else if (typeof data?.message === 'string') message = data.message
  if (token && response.status === 401) message = 'Your session has expired. Sign out and sign in again.'
  throw new ApiError(response.status, message)
}

export async function signIn(role: Role, password: string): Promise<Session> {
  const response = await request('applications/session', { method: 'POST', body: { role, password } })
  const data = await response.json()
  if (typeof data.token !== 'string' || !data.token) {
    throw new ApiError(502, 'The session service did not return a sign-in token.')
  }
  return { token: data.token, role, actor: accounts[role] }
}

export async function get<T>(path: string, token: string, signal: AbortSignal): Promise<T | null> {
  try {
    const response = await request(path, { token, signal })
    return (await response.json()) as T
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}

export async function postApplication(
  path: string,
  token: string,
  body?: ApplicationInput,
): Promise<Application> {
  const response = await request(path, { token, method: 'POST', body })
  return (await response.json()) as Application
}

export async function getPdf(path: string, token: string, signal: AbortSignal) {
  const response = await request(path, { token, signal })
  if (response.headers.get('Content-Type')?.split(';')[0] !== 'application/pdf') {
    throw new ApiError(502, 'The service did not return a PDF. Refresh the admit card and try again.')
  }
  return response.blob()
}
