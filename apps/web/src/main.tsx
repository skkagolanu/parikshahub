import { StrictMode, useRef, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { accounts, errorMessage, signIn, type Role, type Session } from './api'
import { AllocationPanel, ApplicationPanel, CardPanel, ProgressPanel, ResultPanel } from './panels'
import './styles.css'

const navigation = {
  candidate: [
    { id: 'application', label: 'Application' },
    { id: 'admit-card', label: 'Admit card' },
    { id: 'result', label: 'Result' },
  ],
  operator: [
    { id: 'allocation', label: 'Seat allocation' },
    { id: 'progress', label: 'Results progress' },
  ],
}

function SignInForm({ onSignIn }: { onSignIn: (session: Session) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const role = form.get('role') === 'operator' ? 'operator' : 'candidate'
    const password = String(form.get('password'))
    setBusy(true)
    setError('')
    try {
      onSignIn(await signIn(role, password))
    } catch (error) {
      setError(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main id="main-content" className="signin" tabIndex={-1}>
      <form className="signin-form" aria-labelledby="signin-title" onSubmit={handleSubmit}>
        <h1 id="signin-title">Sign in</h1>
        <label className="field">
          Account
          <select name="role" autoComplete="username" disabled={busy}>
            <option value="candidate">Candidate ({accounts.candidate})</option>
            <option value="operator">Operator ({accounts.operator})</option>
          </select>
        </label>
        <label className="field">
          Password
          <input name="password" type="password" autoComplete="current-password" required readOnly={busy} />
        </label>
        <div role="alert">{error && <p className="error">{error}</p>}</div>
        <button type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </main>
  )
}

function Workspace({ session }: { session: Session }) {
  const [examId, setExamId] = useState('demo')
  const [error, setError] = useState('')
  const examInput = useRef<HTMLInputElement>(null)
  const candidate = session.role === 'candidate'

  function openExam(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const id = String(new FormData(event.currentTarget).get('examId')).trim()
    if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(id) || id === '.' || id === '..') {
      setError(
        'Enter an exam ID using letters, numbers, hyphens, underscores, or periods. A single or double period is reserved.',
      )
      examInput.current?.focus()
      return
    }
    if (examInput.current) examInput.current.value = id
    setError('')
    setExamId(id)
  }

  return (
    <main id="main-content" className="workspace shell" tabIndex={-1}>
      <div className="workspace-heading">
        <h1>{candidate ? 'Candidate services' : 'Examination administration'}</h1>
        <form className="exam-picker" aria-label="Open an exam" onSubmit={openExam}>
          <label className="field">
            Exam ID
            <input
              name="examId"
              defaultValue="demo"
              ref={examInput}
              required
              maxLength={128}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              aria-invalid={!!error}
              aria-describedby={error ? 'exam-error' : undefined}
              onChange={() => setError('')}
            />
          </label>
          <button type="submit">Open exam</button>
          {error && (
            <p className="error" id="exam-error" role="alert">
              {error}
            </p>
          )}
        </form>
      </div>
      {examId && (
        <div className="workspace-layout">
          <nav className="exam-nav" aria-label="Exam sections">
            <ul>
              {navigation[session.role].map(({ id, label }) => (
                <li key={id}>
                  <a href={'#' + id}>{label}</a>
                </li>
              ))}
            </ul>
          </nav>
          <div className="panels" key={examId}>
            {candidate ? (
              <>
                <ApplicationPanel examId={examId} session={session} />
                <CardPanel examId={examId} session={session} />
                <ResultPanel examId={examId} session={session} />
              </>
            ) : (
              <>
                <AllocationPanel examId={examId} session={session} />
                <ProgressPanel examId={examId} session={session} />
              </>
            )}
          </div>
        </div>
      )}
    </main>
  )
}

const roleLabel: Record<Role, string> = { candidate: 'Candidate', operator: 'Operator' }

function App() {
  const [session, setSession] = useState<Session | null>(null)

  return (
    <>
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <header className="site-header">
        <div className="shell header-content">
          <span className="wordmark">ParikshaHub</span>
          {session && (
            <div className="account">
              <span>
                {roleLabel[session.role]} · {session.actor}
              </span>
              <button className="secondary" type="button" onClick={() => setSession(null)}>
                Sign out
              </button>
            </div>
          )}
        </div>
      </header>
      {session ? <Workspace session={session} /> : <SignInForm onSignIn={setSession} />}
    </>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
