import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { normalizeUsername, validPassword } from '../../services/accountContract.js'
import {
  AccountError, createAccount, loginWithPasskey, loginWithPassword, refreshAccount, useAccount,
  watchAccount,
} from '../../services/auth.js'
import { Button } from '../base/Button.js'
import { BrandMark } from '../base/BrandMark.js'
import styles from './AccountGate.module.css'

type Mode = 'passkey' | 'password' | 'register'

export const AccountGate = ({ children }: { children: ReactNode }) => {
  const t = useTranslate()
  const { account, returning, status } = useAccount()
  useEffect(watchAccount, [])

  if (account) {
    return children
  }
  if (status === 'checking') {
    return (
      <main className={styles.checking} role="status" aria-label={t('authChecking')}>
        <BrandMark size={56} className={styles.checkingMark} />
      </main>
    )
  }
  return (
    <main className={styles.page}>
      <div className={styles.brandPanel}>
        <div className={styles.brand}>
          <BrandMark size={34} />
          <span>DeepSleep</span>
        </div>
        <div className={styles.art} aria-hidden="true">
          <div className={styles.orbit} />
          <BrandMark size={164} className={styles.artMark} />
        </div>
      </div>
      <div className={styles.formPanel}>
        <div className={styles.content}>
          {status === 'error' ? (
            <>
              <h1>{t('authCannotConnect')}</h1>
              <p className={styles.hint}>{t('authConnectToSignIn')}</p>
              <Button type="button" onClick={() => void refreshAccount()}>{t('retry')}</Button>
            </>
          ) : <AccountForm initialMode={returning ? 'passkey' : 'register'} />}
        </div>
      </div>
    </main>
  )
}

const AccountForm = ({ initialMode }: { initialMode: Mode }) => {
  const t = useTranslate()
  const [mode, setMode] = useState(initialMode)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<TranslationKey | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const previousMode = useRef(initialMode)

  useLayoutEffect(() => {
    if (mode !== previousMode.current) {
      previousMode.current = mode
      heading.current?.focus()
    }
  }, [mode])

  const switchMode = (next: Mode) => {
    setMode(next)
    setPassword('')
    setError(null)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) {
      return
    }

    const name = mode === 'passkey' ? null : normalizeUsername(username)
    if (mode !== 'passkey' && !name) {
      setError('authInvalidAccount')
      return
    }
    if (mode === 'register' && !validPassword(password)) {
      setError('authPasswordLength')
      return
    }

    setBusy(true)
    setError(null)
    try {
      if (mode === 'passkey') {
        await loginWithPasskey()
      } else if (mode === 'register' && name) {
        await createAccount(name, password)
      } else if (name) {
        await loginWithPassword(name, password)
      }
    } catch (failure) {
      setError(failure instanceof AccountError ? failure.code : 'authUnavailable')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className={styles.formIntro} key={mode}>
        <h1 ref={heading} tabIndex={-1}>{t(mode === 'register' ? 'authCreateAccount' : 'authSignIn')}</h1>
        <p className={styles.hint}>
          {t(mode === 'register' ? 'authRegistrationHint' : mode === 'password' ? 'authPasswordHint' : 'authPasskeyHint')}
        </p>
      </div>
      <form className={styles.form} onSubmit={(event) => void submit(event)} aria-busy={busy}>
        {mode !== 'passkey' ? (
          <>
            <label className={styles.field}>
              <span>{t('authUsername')}</span>
              <input
                name="username"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={32}
                required
                disabled={busy}
                value={username}
                onChange={(event) => setUsername(event.target.value)}
              />
            </label>
            <label className={styles.field}>
              <span>{t('authPassword')}</span>
              <input
                name="password"
                type="password"
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                minLength={mode === 'register' ? 15 : undefined}
                maxLength={256}
                required
                disabled={busy}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
          </>
        ) : null}
        {error ? <p className={styles.error} role="alert">{t(error)}</p> : null}
        <Button type="submit" className={styles.submit} size="l" block disabled={busy}>
          {t(busy ? 'authWorking' : mode === 'register' ? 'authCreateWithPasskey' : mode === 'password' ? 'authSignInWithPassword' : 'authSignInWithPasskey')}
        </Button>
      </form>
      <nav className={styles.links} aria-label={t('authMethods')}>
        {mode !== 'passkey' ? (
          <Button variant="outlined" className={styles.method} size="s" disabled={busy} onClick={() => switchMode('passkey')}>
            {t(mode === 'register' ? 'authSignIn' : 'authSignInWithPasskey')}
          </Button>
        ) : null}
        {mode === 'passkey' ? (
          <Button variant="outlined" className={styles.method} size="s" disabled={busy} onClick={() => switchMode('password')}>
            {t('authSignInWithPassword')}
          </Button>
        ) : null}
        {mode !== 'register' ? (
          <Button variant="outlined" className={styles.method} size="s" disabled={busy} onClick={() => switchMode('register')}>
            {t('authCreateAccount')}
          </Button>
        ) : null}
      </nav>
    </>
  )
}
