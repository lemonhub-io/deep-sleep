import { useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { BrandMark } from '../base/BrandMark.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MobileHeader } from './MobileHeader.js'
import styles from './Welcome.module.css'

const welcomeMessages = [
  'welcomeMessageChat250808',
  'welcomeAsk',
  'welcomeHere',
  'welcomeStart',
  'welcomeAnything',
] as const satisfies readonly TranslationKey[]

/** 新对话：问候语 + 输入框。桌面端居中；移动端输入框吸底 */
export const Welcome = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const [greeting] = useState(
    () => welcomeMessages[Math.floor(Math.random() * welcomeMessages.length)],
  )
  return (
    <div className={styles.container}>
      {isMobile ? <MobileHeader /> : null}
      <div className={styles.welcome}>
        <div className={styles.hero}>
          <BrandMark size={56} className={styles.mark} />
          <h1 className={styles.greeting}>{t(greeting)}</h1>
        </div>
        <div className={styles.composer}>
          <ChatInput sessionId={null} />
        </div>
      </div>
    </div>
  )
}
