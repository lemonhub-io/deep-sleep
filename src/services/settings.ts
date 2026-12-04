import { create } from 'zustand'
import { showToast } from '../components/base/toastState.js'
import type { TtsVoice } from './api/speech.js'
import { normalizeLocation, type UserLocation } from './location.js'
import { readJson, reportStorageError, withStorage, writeJson, type StorageDirectory } from './storage.js'

export type Locale = 'zh-CN' | 'en-US'
export type ThemePreference = 'light' | 'dark' | 'system'
export type ApiSource = 'public' | 'key'

type Settings = {
  apiKey: string | null
  /** 未写过的旧设置：已有密钥视为自己的密钥，否则用公共接口。 */
  apiSource: ApiSource
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  thinking: boolean
  search: boolean
  siderCollapsed: boolean
  /** 每次对话附带的系统提示。空字符串表示不附加。 */
  systemPrompt: string
  /** 基金每日提醒已展示的北京时间日期，YYYY-MM-DD。 */
  fundSeenDay: string
}

const SETTINGS_FILE = 'settings.json'

/** 系统提示词最大字符数，兼顾完整人设说明与每轮上下文开销。 */
export const MAX_SYSTEM_PROMPT_LENGTH = 2000

const LEGACY_DEFAULT_PROMPTS = new Set(['你是 DeepSleep。', 'You are DeepSleep.'])

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = () => navigator.language.toLowerCase().startsWith('zh')

/** 首次使用时的系统提示，之后以用户保存的内容为准。 */
export const defaultSystemPrompt = () => (isChineseBrowser() ? '你是DeepSeek' : 'You are DeepSeek')

export const normalizeSystemPrompt = (value: string) =>
  value.trim().slice(0, MAX_SYSTEM_PROMPT_LENGTH)

const defaultSettings = (): Settings => ({
  apiKey: null,
  apiSource: 'public',
  locale: isChineseBrowser() ? 'zh-CN' : 'en-US',
  themePreference: 'system',
  location: null,
  ttsVoice: 'stella',
  thinking: false,
  search: false,
  siderCollapsed: false,
  systemPrompt: defaultSystemPrompt(),
  fundSeenDay: '',
})

export const useSettings = create<Settings>(defaultSettings)

const readSettings = async (directory: StorageDirectory): Promise<Settings> => {
  const stored = await readJson<Partial<Settings>>(directory, SETTINGS_FILE)
  if (!stored) {
    return defaultSettings()
  }
  const location = normalizeLocation(stored.location)
  const apiKey = typeof stored.apiKey === 'string' && stored.apiKey ? stored.apiKey : null
  return {
    ...defaultSettings(),
    ...stored,
    apiKey,
    apiSource: stored.apiSource === 'public' || stored.apiSource === 'key'
      ? stored.apiSource
      : apiKey ? 'key' : 'public',
    location: isChineseBrowser()
      ? location?.region === 'CN' && location.province ? location : null
      : location && { region: location.region },
    systemPrompt: typeof stored.systemPrompt === 'string'
      ? LEGACY_DEFAULT_PROMPTS.has(stored.systemPrompt)
        ? defaultSystemPrompt()
        : normalizeSystemPrompt(stored.systemPrompt)
      : defaultSystemPrompt(),
    fundSeenDay: typeof stored.fundSeenDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(stored.fundSeenDay)
      ? stored.fundSeenDay
      : '',
  }
}

export const initSettings = () => withStorage('settings', async (directory) => {
  useSettings.setState(await readSettings(directory))
}, 'shared')

let pendingWrites = 0

export const hasPendingSettingsWrites = () => pendingWrites > 0

const saveSettings = async (changed: Partial<Settings>) => {
  pendingWrites++
  try {
    await withStorage('settings', async (directory) => {
      const settings = { ...(await readSettings(directory)), ...changed }
      await writeJson(directory, SETTINGS_FILE, settings)
      useSettings.setState(settings)
    })
  } finally {
    pendingWrites--
  }
}

const setPreference = (changed: Partial<Settings>) => {
  void saveSettings(changed).catch((error: unknown) => {
    reportStorageError('save settings')(error)
    showToast({ key: 'settingsSaveFailed', type: 'error' })
  })
}

export const setLocale = (locale: Locale) => setPreference({ locale })
export const setLocation = (value: UserLocation | null) =>
  setPreference({ location: normalizeLocation(value) })
export const setThemePreference = (themePreference: ThemePreference) => setPreference({ themePreference })
export const setTtsVoice = (ttsVoice: TtsVoice) => setPreference({ ttsVoice })
export const setApiKey = (apiKey: string | null) =>
  saveSettings(apiKey ? { apiKey, apiSource: 'key' } : { apiKey })
export const setApiSource = (apiSource: ApiSource) => setPreference({ apiSource })

/** 当前是否走预置公共接口。已保存的自己的密钥仍留在本地，切回去即可用。 */
export const usesPublicApi = () => useSettings.getState().apiSource !== 'key'

/** 走公共接口时不附带用户密钥，由 Worker 换上预置密钥。 */
export const activeApiKey = () => (usesPublicApi() ? '' : useSettings.getState().apiKey ?? '')
export const setThinking = (thinking: boolean) => setPreference({ thinking })
export const setSearch = (search: boolean) => setPreference({ search })
export const setSiderCollapsed = (siderCollapsed: boolean) => setPreference({ siderCollapsed })
export const setSystemPrompt = (systemPrompt: string) =>
  setPreference({ systemPrompt: normalizeSystemPrompt(systemPrompt) })
export const markFundSeen = (day: string) => {
  if (useSettings.getState().fundSeenDay !== day) {
    setPreference({ fundSeenDay: day })
  }
}
