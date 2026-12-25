import assert from 'node:assert/strict'
import { test } from 'node:test'
import { patterns, saveTimes } from './save-delay.mjs'

test('saves after a quiet delay, and at the latest after the maximum', () => {
  assert.deepEqual(saveTimes([], 8), [])
  assert.deepEqual(saveTimes([0], 8), [8])
  assert.deepEqual(saveTimes([0, 5, 20], 8), [13, 28])
  assert.deepEqual(saveTimes([0, 8], 8), [8, 16])
  assert.deepEqual(saveTimes(Array.from({ length: 25 }, (_, i) => i * 5), 8), [60, 120, 128])
})
test('a shorter delay never saves less often', () => {
  for (const edits of Object.values(patterns)) {
    const counts = [8, 4, 2, 1].map(delay => saveTimes(edits, delay).length)
    assert.deepEqual(counts, counts.toSorted((a, b) => a - b))
  }
})
