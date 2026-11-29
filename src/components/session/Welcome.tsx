import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import { BrandMark } from '../base/BrandMark.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MobileHeader } from './MobileHeader.js'
import styles from './Welcome.module.css'

/** 新对话：问候语 + 输入框。桌面端居中；移动端输入框吸底 */
export const Welcome = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  return (
    <div className={styles.container}>
      {isMobile ? <MobileHeader /> : null}
      <div className={styles.welcome}>
        <div className={styles.hero}>
          <div className={styles.markSlot}>
            <div className={styles.ornament} aria-hidden="true">
              <span className={styles.moon} />
              <span className={styles.star} />
              <span className={styles.starFar} />
            </div>
            <BrandMark size={66} className={styles.mark} />
          </div>
          <h1 className={styles.greeting}>{t('welcomeMessageChat250808')}</h1>
        </div>
        <div className={styles.composer}>
          <ChatInput sessionId={null} />
          <div className={styles.caveat}>{t('contentCaveat')}</div>
        </div>
      </div>
    </div>
  )
}
