import { createRoot } from 'react-dom/client'
import { App } from './app/App.js'
import { AccountGate } from './components/auth/AccountGate.js'
import { setupTheme } from './app/theme.js'
import { setupPwa } from './pwa/pwa.js'
import { ensureKatex } from './services/markdown/katex.js'
import './app/theme.css'
import './app/global.css'

ensureKatex()
setupTheme()
setupPwa()

createRoot(document.getElementById('root') as HTMLElement).render(
  <AccountGate><App /></AccountGate>
)
