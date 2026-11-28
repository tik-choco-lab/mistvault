import { expect, it } from 'vitest'
import { defaultScopeConfig, defaultSettings, parseScopeInviteParam, saveSettings, scopeInviteParam } from '../index.js'
import { memoryStorage } from '../testing/memory.js'

it('preserves a custom vault room named auto when a joiner opens the invite', async () => {
  const storage = memoryStorage()
  saveSettings({ ...defaultSettings(), code: 'tcv1-aaaaaaaaaaaaaaaaaaaaaaaaaa', mode: 'custom', room: 'auto' }, storage)
  const creatorSetting = await defaultScopeConfig(storage)
  expect(creatorSetting).toEqual({ mode: 'custom', room: 'auto' })

  const invite = new URLSearchParams({ mistl: scopeInviteParam(creatorSetting) })
  expect(parseScopeInviteParam(invite.get('mistl'))).toEqual(creatorSetting)
})
