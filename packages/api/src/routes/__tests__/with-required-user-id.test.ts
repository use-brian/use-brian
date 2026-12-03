import type { Response } from 'express'
import { expect, it, vi } from 'vitest'
import { withRequiredUserId } from '../with-required-user-id.js'

function response() {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() }
  return { res: res as unknown as Response, ...res }
}

it.each([{}, { userId: '' }])('denies a missing or empty userId before returning', async req => {
  const { res, status, json } = response()
  const run = vi.fn()
  const result = withRequiredUserId(req, res, run)
  expect(status).toHaveBeenCalledWith(401)
  expect(json).toHaveBeenCalledWith({ error: 'Unauthorized' })
  expect(run).not.toHaveBeenCalled()
  await expect(result).resolves.toBeUndefined()
})

it('passes the first read unchanged, immediately, and returns the body promise directly', async () => {
  const read = vi.fn().mockReturnValueOnce(' user ').mockReturnValue('different')
  const err = new Error('body')
  const pending = Promise.reject(err)
  const run = vi.fn(() => pending)
  const result = withRequiredUserId({ get userId() { return read() } }, response().res, run)
  expect(read).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledWith(' user ')
  expect(result).toBe(pending)
  await expect(result).rejects.toBe(err)
})

it('returns a rejected promise for a synchronous failure in the guard', async () => {
  const { res, json } = response()
  const err = new Error('response')
  json.mockImplementation(() => { throw err })
  await expect(withRequiredUserId({}, res, vi.fn())).rejects.toBe(err)
})

it('denies on the first getter result even if a later read would admit', async () => {
  const read = vi.fn().mockReturnValueOnce('').mockReturnValue('later')
  const { res, status, json } = response()
  const run = vi.fn()
  await expect(withRequiredUserId({ get userId() { return read() } }, res, run)).resolves.toBeUndefined()
  expect(read).toHaveBeenCalledTimes(1)
  expect(status).toHaveBeenCalledWith(401)
  expect(json).toHaveBeenCalledWith({ error: 'Unauthorized' })
  expect(run).not.toHaveBeenCalled()
})

it('rejects a throwing getter without responding or admitting', async () => {
  const err = new Error('read')
  const { res, status, json } = response()
  const run = vi.fn()
  await expect(withRequiredUserId({ get userId(): string { throw err } }, res, run)).rejects.toBe(err)
  expect(status).not.toHaveBeenCalled()
  expect(json).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})
