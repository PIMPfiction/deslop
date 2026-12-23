import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ModelsState } from '@shared/types'
import { api } from '../api'
import { includeByDefault, isActive, startStep, STEPS, type Selection, type Step } from '../lib/setup'
import { systemChecks, verdict } from '../lib/syscheck'
import { finishSetup, providersStore, savedSelection, savedStep, saveSelection, saveStep, useStore } from '../store'
import { Demo } from './Demo'
import { DitherGround } from './DitherGround'
import { Icon } from './Icon'
import { ModelManager } from './ModelManager'
import { SystemCheck } from './SystemCheck'

const INTRO = {
  welcome: { title: 'Welcome to Deslop', line: 'Finds text that reads as AI-written and rewrites it. The models that check and rewrite run on your own computer.' },
  detect: { title: 'Detect', line: 'Scores each paragraph for how likely it is to be flagged as AI. The text stays on this computer.' },
  deslop: { title: 'Deslop', line: 'Rewrites the flagged parts with a local model, scores them again and shows you every change.' },
  write: { title: 'Write', line: 'Your own Claude Code or Codex CLI writes a draft from your prompt. Deslop then rewrites it on this computer.' }
}
const isIntro = (step: Step): step is keyof typeof INTRO => step in INTRO

/** First run: a welcome, the three features, what this computer can do, then the models. The workspace opens when the detector is ready. */
export function Setup({ models }: { models: ModelsState }) {
  const [step, setStep] = useState<Step>(() => startStep(models, savedStep()))
  const [selection, setSelection] = useState<Selection>(savedSelection)
  const [run, setRun] = useState(0)
  const providers = useStore(providersStore)
  const title = useRef<HTMLHeadingElement>(null)
  const index = STEPS.indexOf(step)

  const go = (to: Step) => {
    saveStep(to)
    setStep(to)
  }

  const select = (s: Selection) => {
    saveSelection(s)
    setSelection(s)
  }

  // Continue keeps the focus from step to step. When the button that had it is gone, the title takes over.
  useEffect(() => {
    if (document.activeElement === document.body) title.current?.focus()
  }, [step])

  const include = selection.include ?? includeByDefault(models)
  const checks = systemChecks(models, providers, api.platform, { include, choice: selection.choice })
  const blocked = checks.some((c) => c.state === 'block')
  const heading = isIntro(step) ? INTRO[step].title : step === 'system' ? 'System check' : 'Models'
  const line = isIntro(step)
    ? INTRO[step].line
    : step === 'system'
      ? verdict(checks)
      : `Deslop opens as soon as EcoSlop-9B is ready.${include ? ' EcoHuman can finish in the background.' : ''}`

  const foot = (action: ReactNode) => (
    <footer className="setup-foot">
      <div>
        {index > 0 && (
          <button type="button" className="btn lg plain" onClick={() => go(STEPS[index - 1])}>
            Back
          </button>
        )}
      </div>
      <span className="setup-dots" aria-hidden="true">
        {STEPS.map((s) => (
          <i key={s} className={s === step ? 'on' : undefined} />
        ))}
      </span>
      <div>
        {isIntro(step) ? (
          <button type="button" className="btn lg plain" onClick={() => go('system')}>
            Skip intro
          </button>
        ) : (
          <button type="button" className="btn lg plain" onClick={finishSetup}>
            {models.components.some(isActive) ? 'Open Deslop now' : 'Set up later'}
          </button>
        )}
        {action}
      </div>
    </footer>
  )
  const next = (
    <button type="button" className={step === 'system' && blocked ? 'btn lg' : 'btn lg primary'} onClick={() => go(STEPS[index + 1])}>
      {step === 'welcome' ? 'Get started' : step === 'system' && blocked ? 'Continue anyway' : 'Continue'}
    </button>
  )

  return (
    <div className="setup">
      <DitherGround />
      <div className="titlebar drag" />
      {isIntro(step) && <Demo key={`${step}${run}`} feature={step} />}
      <main key="panel" className={isIntro(step) ? 'setup-panel intro glass fade-in' : 'setup-panel glass fade-in'} aria-labelledby="setup-title">
        <header className="setup-head">
          <div>
            <h1 id="setup-title" ref={title} tabIndex={-1} className="setup-title">
              {heading}
            </h1>
            <p className="setup-line">{line}</p>
          </div>
          {isIntro(step) && step !== 'welcome' && (
            <button type="button" className="icon-btn sm demo-replay" aria-label="Replay the animation" title="Replay" onClick={() => setRun(run + 1)}>
              <Icon name="redo" size="sm" />
            </button>
          )}
          {step === 'system' && <Recheck />}
        </header>
        {step === 'system' && (
          <div className="setup-body">
            <SystemCheck checks={checks} />
          </div>
        )}
        {step === 'models' ? <ModelManager models={models} setup={{ selection, onSelect: select, foot }} /> : foot(next)}
      </main>
      <p className="sr-only" role="status">
        Step {index + 1} of {STEPS.length}: {heading}. {line}
      </p>
    </div>
  )
}

/** The disk is read again on arrival and on return to the window; the CLIs, which have to be started, only on request. */
function Recheck() {
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const disk = () => void api.models.recheck().catch(() => undefined)
    disk()
    window.addEventListener('focus', disk)
    return () => window.removeEventListener('focus', disk)
  }, [])
  const check = async () => {
    setBusy(true)
    await Promise.allSettled([api.models.recheck(), api.providers.refresh().then(providersStore.set)])
    setBusy(false)
  }
  return (
    <button type="button" className="btn sm" aria-disabled={busy} onClick={() => void (busy || check())}>
      {busy ? <span className="spinner" /> : <Icon name="redo" size="sm" />}
      Check again
    </button>
  )
}
