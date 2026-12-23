import './styles/tokens.css'
import './styles/base.css'
import { createRoot } from 'react-dom/client'

async function boot(): Promise<void> {
  const root = document.documentElement
  // Real Electron on macOS / Windows draws vibrancy or Mica behind a transparent page.
  if (window.api && window.api.platform !== 'linux') root.dataset.material = 'native'
  if (!window.api && import.meta.env.DEV) await import('./mock')
  const mount = createRoot(document.getElementById('root')!)
  // Without the preload bridge nothing works; say so instead of rendering a blank window.
  if (!window.api) return mount.render(<p className="startup-error" role="alert">Deslop could not start. Reinstall the app.</p>)
  root.dataset.platform = window.api.platform
  const { App } = await import('./App')
  mount.render(<App />)
}

void boot()
