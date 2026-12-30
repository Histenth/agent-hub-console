import { useId } from "react"

export function BrandMark({ size = 28 }: { size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  const backgroundId = `agent-hub-bg-${uid}`
  const glowId = `agent-hub-glow-${uid}`
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={backgroundId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#0B1E3A" />
          <stop offset="0.55" stopColor="#0B3D91" />
          <stop offset="1" stopColor="#0D72E8" />
        </linearGradient>
        <radialGradient id={glowId} cx="0.20" cy="0.16" r="0.55">
          <stop offset="0" stopColor="#5AA9FF" stopOpacity="0.42" />
          <stop offset="1" stopColor="#5AA9FF" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect x="1.5" y="1.5" width="61" height="61" rx="16.5" fill={`url(#${backgroundId})`} />
      <rect x="1.5" y="1.5" width="61" height="61" rx="16.5" fill={`url(#${glowId})`} />
      <path d="M19.8 46.2 32 18.6 44.2 46.2" fill="none" stroke="#FFFFFF" strokeWidth="7.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M25.6 37.1H38.4" fill="none" stroke="#FFB347" strokeWidth="5.1" strokeLinecap="round" />
      <rect x="1.5" y="1.5" width="61" height="61" rx="16.5" fill="none" stroke="#FFFFFF" strokeOpacity="0.18" strokeWidth="0.55" />
    </svg>
  )
}
