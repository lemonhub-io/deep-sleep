import { create } from 'zustand'
import { showToast } from '../components/base/toastState.js'
import type { TtsVoice } from './api/speech.js'
import { normalizeLocation, type UserLocation } from './location.js'
import { readJson, reportStorageError, withStorage, writeJson } from './opfs.js'

export type Locale = 'zh-CN' | 'en-US'
export type ThemePreference = 'light' | 'dark' | 'system'

type Settings = {
  apiKey: string | null
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  thinking: boolean
  search: boolean
  siderCollapsed: boolean
}

const SETTINGS_FILE = 'settings.json'

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = () => navigator.language.toLowerCase().startsWith('zh')

const defaultSettings = (): Settings => ({
  apiKey: null,
  locale: isChineseBrowser() ? 'zh-CN' : 'en-US',
  themePreference: 'system',
  location: null,
  ttsVoice: 'stella',
  thinking: false,
  search: false,
  siderCollapsed: false,
})

export const useSettings = create<Settings>(defaultSettings)

const readSettings = async (directory: FileSystemDirectoryHandle): Promise<Settings> => {
  const stored = await readJson<Settings>(directory, SETTINGS_FILE)
  if (!stored) {
    return defaultSettings()
  }
  const location = normalizeLocation(stored.location)
  return {
    ...stored,
    location: isChineseBrowser()
      ? location?.region === 'CN' && location.province ? location : null
      : location && { region: location.region },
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
export const setApiKey = (apiKey: string | null) => saveSettings({ apiKey })
export const setThinking = (thinking: boolean) => setPreference({ thinking })
export const setSearch = (search: boolean) => setPreference({ search })
export const setSiderCollapsed = (siderCollapsed: boolean) => setPreference({ siderCollapsed })
