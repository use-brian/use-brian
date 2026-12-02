import type { Response } from 'express'

export function sendRouteFailure(res: Response, logMessage: string, cause: unknown, publicMessage: string): void {
  console.error(logMessage, cause)
  res.status(500).json({ error: publicMessage })
}
