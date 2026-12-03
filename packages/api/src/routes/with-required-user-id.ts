import type { Request, Response } from 'express'

/** For async route handlers whose first check is the plain Unauthorized response. */
export function withRequiredUserId(
  req: Pick<Request, 'userId'>,
  res: Response,
  run: (userId: string) => Promise<void>,
): Promise<void> {
  try {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return Promise.resolve()
    }
    // Keep the route's synchronous pre-await effects and return its own promise.
    return run(userId)
  } catch (err) {
    // The original async handler rejected even if the userId read or response threw.
    return Promise.reject(err)
  }
}
