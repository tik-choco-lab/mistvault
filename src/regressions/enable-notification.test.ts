import { expect, it } from 'vitest'
import { harness } from '../testing/regression-helpers.js'
import type { VaultView } from '../index.js'

it('publishes the new app-wide settings on the first notification after enabling', () => {
  const h = harness()
  const vault = h.start()
  const views: VaultView[] = []
  const off = vault.subscribe(view => views.push(view))
  try {
    vault.enable()
    expect(views[0]).toMatchObject({ mode: 'auto', hasCode: true })
  } finally {
    off()
  }
})
