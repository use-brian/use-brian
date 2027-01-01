import { pixelLandmarkGrid } from './pixel-landmark'
import type { Workspace } from '@/api/workspace'

export type WorkspaceMark = Pick<Workspace, 'id' | 'iconSeed' | 'icon'>

export function TeamAvatar({ ws, size = 28 }: { ws: WorkspaceMark; size?: 28 | 56 }) {
  const props = { className: 'team-avatar', style: { width: size, height: size } }
  if (ws.icon) return <img {...props} alt="" src={'data:image/png;base64,' + ws.icon} />
  // Match v1 TeamAvatar, including its fallback for workspaces created before icon seeds.
  const seed =
    ws.iconSeed ?? Array.from(ws.id).reduce((h, c) => ((h << 5) - h + c.charCodeAt(0)) | 0, 0)
  const { background, cells } = pixelLandmarkGrid(seed)
  const px = size / 9
  return (
    <svg {...props} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      <rect width={size} height={size} fill={background} />
      {cells.map((row, y) =>
        row.map(
          (color, x) =>
            color && (
              <rect
                key={y * 9 + x}
                x={Math.floor(x * px)}
                y={Math.floor(y * px)}
                width={Math.ceil(px) + 0.5}
                height={Math.ceil(px) + 0.5}
                fill={color}
              />
            ),
        ),
      )}
    </svg>
  )
}

export function UserAvatar({
  name,
  avatar,
  large = false,
}: {
  name: string
  avatar?: string
  large?: boolean
}) {
  return (
    <span className={large ? 'user-avatar large' : 'user-avatar'} aria-hidden>
      {avatar ? (
        <img alt="" src={'data:image/png;base64,' + avatar} />
      ) : (
        Array.from(name.trim())[0]?.toUpperCase() || '?'
      )}
    </span>
  )
}
