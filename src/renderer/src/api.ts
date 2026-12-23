import type { Api, UsageSource } from '@shared/types'

declare global {
  interface Window {
    api: Api
  }
}

export const api: Api = window.api

export const SOURCE_LABEL: Record<UsageSource, string> = {
  ecoslop: 'EcoSlop',
  ecohuman: 'EcoHuman',
  claude: 'Claude',
  codex: 'Codex'
}
