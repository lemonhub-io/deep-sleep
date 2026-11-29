import { create } from 'zustand'
import { useSettings, usesPublicApi } from '../../services/settings.js'
import type { MessageUsage } from '../../services/api/types.js'

/** 设置弹窗的分组：通用设置 / 数据管理 */
export type SettingsSection = 'account' | 'general' | 'data' | 'usage' | 'fund' | 'support'
export type UsageFocus = { sessionId: string; messageId: string; previous?: MessageUsage }

/** 设置弹窗：侧边栏底部、没有 API Key 时的操作与 401 提示都可以打开；section 为打开时选中的分组 */
export const useSettingsDialog = create(() => ({
  open: false,
  section: 'general' as SettingsSection,
  usageFocus: null as UsageFocus | null,
}))

export const openSettings = (section: SettingsSection) =>
  useSettingsDialog.setState({ open: true, section, usageFocus: null })

export const openReplyUsage = (usageFocus: UsageFocus) =>
  useSettingsDialog.setState({ open: true, section: 'usage', usageFocus })

export const closeSettings = () => useSettingsDialog.setState({ open: false })

/** 没有 API Key 时打开设置并选中 API Key 所在的「数据管理」，返回是否已有 Key */
export const ensureApiKey = () => {
  if (usesPublicApi() || useSettings.getState().apiKey) {
    return true
  }
  openSettings('data')
  return false
}
