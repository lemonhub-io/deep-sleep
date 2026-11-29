import qr from '../../assets/support-alipay.png'
import { useTranslate } from '../../i18n/index.js'
import styles from './SupportPanel.module.css'

/** 支付宝扫码赞助。收款码是静态图，不经过接口。 */
export const SupportPanel = () => {
  const t = useTranslate()
  return (
    <section className={styles.panel} aria-label={t('supportTitle')}>
      <p className={styles.note}>{t('supportHint')}</p>
      <div className={styles.stage}>
        <img className={styles.qr} src={qr} alt={t('supportQr')} />
        <p className={styles.amount}>{t('supportAmount')}</p>
      </div>
    </section>
  )
}
