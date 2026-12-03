import icon from '../../assets/brand-mark.png'

/** 蓝色字标。底是透明的，孔洞透出页面 */
export const BrandMark = ({ size, className }: { size: number; className?: string }) => (
  <img
    className={className}
    src={icon}
    width={size}
    height={size}
    alt=""
    draggable={false}
    style={{ flex: 'none', display: 'block' }}
  />
)
