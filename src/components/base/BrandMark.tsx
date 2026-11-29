/** 单色字标：墨色底块 + 反色 D，颜色随主题翻转；容器可用 --mark-bg / --mark-fg 覆盖 */
export const BrandMark = ({ size, className }: { size: number; className?: string }) => (
  <svg
    className={className}
    width={size}
    height={size}
    viewBox="0 0 192 192"
    aria-hidden="true"
    style={{ flex: 'none', display: 'block' }}
  >
    <rect width="192" height="192" rx="52" style={{ fill: 'var(--mark-bg, var(--ds-accent))' }} />
    <path
      fillRule="evenodd"
      d="M52 46h46a50 50 0 0 1 0 100H52ZM79 72v48h18a24 24 0 0 0 0-48Z"
      style={{ fill: 'var(--mark-fg, var(--ds-on-accent))' }}
    />
  </svg>
)
