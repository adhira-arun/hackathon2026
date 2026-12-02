import type { CSSProperties } from 'react'

type BrandLogoProps = {
  onClick?: () => void
  className?: string
}

export default function BrandLogo({ onClick, className = '' }: BrandLogoProps) {
  const classes = `kinetiq-brand ${onClick ? 'kinetiq-brand-button' : ''} ${className}`.trim()
  const content = (
    <>
      <span className="kinetiq-brand-mark" aria-hidden="true">
        <svg viewBox="0 0 100 100" fill="none">
          <path
            d="M50 10 C72 25 80 40 50 50 C20 60 28 75 50 90"
            stroke="currentColor"
            strokeWidth="5"
            strokeLinecap="round"
          />
          <path
            d="M20 35 C35 15 65 15 80 35 C95 55 65 85 35 65"
            stroke="currentColor"
            strokeWidth="5"
            strokeLinecap="round"
          />
        </svg>
      </span>
      <span className="kinetiq-brand-word">kinetiQ</span>
    </>
  )

  if (onClick) {
    return (
      <button
        type="button"
        className={classes}
        onClick={onClick}
        aria-label="Return to patient home"
        title="Return to patient home"
      >
        {content}
      </button>
    )
  }

  return <div className={classes} style={{ '--brand-cursor': 'default' } as CSSProperties}>{content}</div>
}
