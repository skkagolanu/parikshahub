import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import {
  type AdmitCard,
  type Allocation,
  type Application,
  type ExamResult,
  type Progress,
  type Session,
  errorMessage,
  get,
  getPdf,
  postApplication,
} from './api'

type ExamProps = { examId: string; session: Session }

const fee = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })
const timestamp = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' })

function useResource<T>(path: string, token: string) {
  const [data, setData] = useState<T | null>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void get<T>(path, token, signal)
      .then((value) => {
        if (!signal.aborted) setData(value)
      })
      .catch((error) => {
        if (!signal.aborted) setError(errorMessage(error))
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [path, token, revision])

  function refresh() {
    setLoading(true)
    setError('')
    setRevision((value) => value + 1)
  }

  return { data, setData, loading, error, refresh }
}

function Panel({
  id,
  title,
  loading,
  error,
  refresh,
  busy,
  children,
}: {
  id: string
  title: string
  loading: boolean
  error: string
  refresh: () => void
  busy?: boolean
  children: ReactNode
}) {
  return (
    <section className="panel" id={id} aria-labelledby={id + '-title'} tabIndex={-1}>
      <div className="panel-heading">
        <h2 id={id + '-title'}>{title}</h2>
        <button
          type="button"
          className="secondary"
          disabled={loading || busy}
          onClick={refresh}
          aria-label={'Refresh ' + title.toLowerCase()}
        >
          Refresh
        </button>
      </div>
      <div className="panel-body">
        <div role="status">{loading && <p>Loading {title.toLowerCase()}…</p>}</div>
        <div role="alert">{error && <p className="error">{error}</p>}</div>
        {children}
      </div>
    </section>
  )
}

function Details({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="details">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function ApplicationForm({
  busy,
  submit,
}: {
  busy: boolean
  submit: (
    input: Omit<
      Application,
      'examId' | 'candidateId' | 'appliedAt' | 'amountPaise' | 'state' | 'intentId' | 'chargeId'
    >,
  ) => void
}) {
  const [error, setError] = useState('')
  const [scribe, setScribe] = useState(false)
  const [accessible, setAccessible] = useState(false)

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const preferences = [1, 2, 3].map((position) => String(form.get('district-' + position)).trim())
    if (new Set(preferences).size !== 3) {
      setError('Enter three different district IDs.')
      return
    }
    setError('')
    submit({ preferences, dob: String(form.get('dob')), accessible: accessible || scribe, scribe })
  }

  return (
    <form onSubmit={handleSubmit} className="application-form">
      <label className="field">
        Date of birth
        <input name="dob" type="date" required autoComplete="bday" />
      </label>
      <fieldset>
        <legend>District preferences</legend>
        <div className="preferences">
          {['First', 'Second', 'Third'].map((label, index) => (
            <label className="field" key={label}>
              {label} choice
              <input
                name={'district-' + (index + 1)}
                defaultValue={'d' + (index + 1)}
                pattern={String.raw`[a-zA-Z0-9_.\-]+`}
                maxLength={128}
                required
              />
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>Accommodations</legend>
        <label className="check">
          <input
            type="checkbox"
            checked={accessible || scribe}
            disabled={scribe}
            onChange={(event) => setAccessible(event.target.checked)}
          />
          I need an accessible seat
        </label>
        <label className="check">
          <input type="checkbox" checked={scribe} onChange={(event) => setScribe(event.target.checked)} />I
          need a scribe and an accessible seat
        </label>
      </fieldset>
      <div role="alert">{error && <p className="error">{error}</p>}</div>
      <button type="submit" disabled={busy}>
        {busy ? 'Submitting…' : 'Submit application'}
      </button>
    </form>
  )
}

export function ApplicationPanel({ examId, session }: ExamProps) {
  const base = 'applications/applications'
  const path = base + '/' + encodeURIComponent(examId)
  const { data, setData, loading, error, refresh } = useResource<Application>(path, session.token)
  const [action, setAction] = useState('')
  const [actionError, setActionError] = useState('')
  const [notice, setNotice] = useState('')

  async function update(kind: 'submit' | 'pay' | 'reconcile', body?: Parameters<typeof postApplication>[2]) {
    setAction(kind)
    setActionError('')
    setNotice('')
    try {
      const application = await postApplication(
        kind === 'submit' ? base : path + '/' + kind,
        session.token,
        body,
      )
      setData(application)
      if (kind === 'submit') setNotice('Application submitted.')
      else if (application.state === 'paid') setNotice('Payment confirmed.')
      else if (application.state === 'pending') {
        setNotice('Payment is still pending. Check payment again if you already paid.')
      }
    } catch (error) {
      setActionError(errorMessage(error))
    } finally {
      setAction('')
    }
  }

  return (
    <Panel
      id="application"
      title="Application"
      loading={loading}
      error={error}
      busy={!!action}
      refresh={() => {
        setNotice('')
        setActionError('')
        refresh()
      }}
    >
      <div role="alert">{actionError && <p className="error">{actionError}</p>}</div>
      <div role="status">{notice && <p className="notice">{notice}</p>}</div>
      {data === null && (
        <ApplicationForm
          busy={loading || !!action}
          submit={(input) => void update('submit', { ...input, examId })}
        />
      )}
      {data && (
        <>
          <Details
            rows={[
              ['Submitted', timestamp.format(new Date(data.appliedAt))],
              ['Date of birth', data.dob],
              ['District preferences', data.preferences.join(', ')],
              ['Accessible seat', data.accessible ? 'Requested' : 'No'],
              ['Scribe', data.scribe ? 'Requested' : 'No'],
            ]}
          />
          <div className="subsection">
            <h3>Application fee</h3>
            <Details
              rows={[
                ['Status', { pending: 'Payment pending', paid: 'Paid', waived: 'Waived' }[data.state]],
                ['Fee', fee.format(data.amountPaise / 100)],
                ['Payment reference', data.chargeId ?? data.intentId],
              ]}
            />
            {data.state === 'pending' && (
              <div className="actions">
                <button type="button" disabled={loading || !!action} onClick={() => void update('pay')}>
                  {action === 'pay' ? 'Paying…' : 'Pay fee'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={loading || !!action}
                  onClick={() => void update('reconcile')}
                >
                  {action === 'reconcile' ? 'Checking…' : 'Check payment'}
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </Panel>
  )
}

export function CardPanel({ examId, session }: ExamProps) {
  const path =
    'examinations/exams/' + encodeURIComponent(examId) + '/cards/' + encodeURIComponent(session.actor)
  const { data, loading, error, refresh } = useResource<AdmitCard>(path, session.token)
  const [download, setDownload] = useState<AbortController | null>(null)
  const [downloadError, setDownloadError] = useState('')

  useEffect(() => () => download?.abort(), [download])

  async function downloadCard() {
    const controller = new AbortController()
    setDownload(controller)
    setDownloadError('')
    try {
      const pdf = await getPdf(path + '/pdf', session.token, controller.signal)
      if (controller.signal.aborted) return
      const url = URL.createObjectURL(pdf)
      const link = document.createElement('a')
      link.href = url
      link.download = examId + '-admit-card.pdf'
      document.body.append(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      if (!controller.signal.aborted) setDownloadError(errorMessage(error))
    } finally {
      if (!controller.signal.aborted) setDownload(null)
    }
  }

  return (
    <Panel
      id="admit-card"
      title="Admit card"
      loading={loading}
      error={error}
      busy={!!download}
      refresh={() => {
        setDownloadError('')
        refresh()
      }}
    >
      {data === null && <p>No seat has been assigned yet. Refresh after seat allocation.</p>}
      {data && (
        <>
          <Details
            rows={[
              ['Exam centre', data.centre],
              ['Shift', data.shift],
              ['Seat number', data.number],
            ]}
          />
          {data.state === 'pending' ? (
            <p>The admit card is being prepared. Refresh to check for the PDF.</p>
          ) : (
            <button type="button" disabled={loading || !!download} onClick={() => void downloadCard()}>
              {download ? 'Downloading…' : 'Download admit card (PDF)'}
            </button>
          )}
        </>
      )}
      <div role="alert">{downloadError && <p className="error">{downloadError}</p>}</div>
    </Panel>
  )
}

export function ResultPanel({ examId, session }: ExamProps) {
  const path = 'results/exams/' + encodeURIComponent(examId) + '/results/' + encodeURIComponent(session.actor)
  const { data, loading, error, refresh } = useResource<ExamResult>(path, session.token)
  return (
    <Panel id="result" title="Result" loading={loading} error={error} refresh={refresh}>
      {data === null && <p>Your result is unavailable. Refresh after results are published.</p>}
      {data && (
        <>
          <Details
            rows={[
              ['Rank', data.rank],
              ['Raw marks', data.raw],
              ['Normalised marks', data.normalised],
              ['Incorrect answers', data.wrong],
              ['Shift', data.shift],
              ['Answer key version', data.version],
              ['Answer key note', data.reason],
            ]}
          />
          {data.previous && (
            <details>
              <summary>Previous marks and answer key changes</summary>
              <Details
                rows={[
                  ['Previous rank', data.previous.rank],
                  ['Previous raw marks', data.previous.raw],
                  ['Previous normalised marks', data.previous.normalised],
                ]}
              />
              {data.changes.length ? (
                <ul>
                  {data.changes.map((change) => (
                    <li key={change.question}>
                      Question {change.question} · Answer {change.answer === '-' ? 'blank' : change.answer} ·
                      {' Accepted choices changed from ' +
                        (change.before.join(', ') || 'any') +
                        ' to ' +
                        (change.after.join(', ') || 'any') +
                        '. Marks changed from ' +
                        change.previousMarks +
                        ' to ' +
                        change.marks +
                        '.'}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>There were no changes to the accepted answers for this shift.</p>
              )}
            </details>
          )}
        </>
      )}
    </Panel>
  )
}

export function AllocationPanel({ examId, session }: ExamProps) {
  const path = 'examinations/exams/' + encodeURIComponent(examId) + '/allocation'
  const { data, loading, error, refresh } = useResource<Allocation>(path, session.token)
  return (
    <Panel id="allocation" title="Seat allocation" loading={loading} error={error} refresh={refresh}>
      {data === null && <p>Seat allocation has not been started for this exam.</p>}
      {data?.state === 'queued' && <p>Seat allocation is queued. Refresh to check its progress.</p>}
      {data?.state === 'shortage' && (
        <>
          <p>Seat inventory could not accommodate the following candidates.</p>
          <ul>
            {data.shortage.map((candidate) => (
              <li key={candidate}>{candidate}</li>
            ))}
          </ul>
        </>
      )}
      {data?.state === 'allocated' && (
        <div className="table-wrap" tabIndex={0} role="region" aria-label="Seat assignments">
          <table>
            <caption>{data.assignments.length} seat assignments</caption>
            <thead>
              <tr>
                {['Candidate', 'District', 'Centre', 'Shift', 'Seat', 'Accessible', 'Scribe'].map((label) => (
                  <th key={label} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.assignments.map(({ candidateId, seat }) => (
                <tr key={candidateId}>
                  <th scope="row">{candidateId}</th>
                  <td>{seat.district}</td>
                  <td>{seat.centre}</td>
                  <td>{seat.shift}</td>
                  <td>{seat.number}</td>
                  <td>{seat.accessible ? 'Yes' : 'No'}</td>
                  <td>{seat.scribe ? 'Yes' : 'No'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  )
}

export function ProgressPanel({ examId, session }: ExamProps) {
  const path = 'results/exams/' + encodeURIComponent(examId) + '/progress'
  const { data, loading, error, refresh } = useResource<Progress>(path, session.token)
  return (
    <Panel id="progress" title="Results progress" loading={loading} error={error} refresh={refresh}>
      {data === null && <p>Results progress is unavailable for this exam.</p>}
      {data && (
        <Details
          rows={[
            ['Candidates on roster', data.candidates],
            ['Sheets received', data.sheets],
            ['Scan conflicts', data.conflicts],
            ['Scored records', data.marks],
            ['Scored answer key versions', data.scored.join(', ') || 'None yet'],
            [
              'Publication',
              data.publication
                ? 'Version ' +
                  data.publication.version +
                  ' · ' +
                  timestamp.format(new Date(data.publication.at))
                : 'Not scheduled',
            ],
          ]}
        />
      )}
    </Panel>
  )
}
