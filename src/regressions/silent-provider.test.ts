import { expect, it, vi } from 'vitest'
import { harness, record, remote, settings } from '../testing/regression-helpers.js'

it('rejoins the room when the only provider keeps a connection but stops answering', async () => {
  const h = harness(); settings(h.storage); const v = h.start(); await v.saveNow()
  vi.useFakeTimers(); h.provider.online = false
  void v.restoreNow(); await vi.advanceTimersByTimeAsync(4000)
  expect(v.getView().status).toBe('error')
  void v.restoreNow(); await vi.advanceTimersByTimeAsync(4000)
  expect(h.provider.join).toHaveBeenCalledTimes(1)
  h.edit(record('after the stale connection', 3)); h.provider.online = true
  await vi.advanceTimersByTimeAsync(5000); await v.saveNow()
  expect(h.provider.join).toHaveBeenCalledTimes(2)
  expect((await remote(h.provider)).records.item.value).toBe('after the stale connection')
})
