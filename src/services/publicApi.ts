/** 公共接口只允许这个模型。 */
export const PUBLIC_MODEL = 'deepseek-flash'

/** 客户端声明改用服务端预置密钥。密钥只留在 Worker，不下发到浏览器。 */
export const PUBLIC_API_HEADER = 'x-deepsleep-api'

/**
 * 北京时间高峰：9:00–12:00 与 18:00–23:00。
 * 中国无夏令时，按 Asia/Shanghai 的小时判断。
 */
export const isPublicPeak = (now = Date.now()): boolean => {
  const hour = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      hour: 'numeric',
      hourCycle: 'h23',
    }).format(new Date(now)),
  )
  return (hour >= 9 && hour < 12) || (hour >= 18 && hour < 23)
}
