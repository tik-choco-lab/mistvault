import { afterEach, describe, expect, it, vi } from 'vitest'
import { createScopeVault, deriveEscrowKeys, headHash, utf8 } from '../index.js'
import type { ScopeVault } from '../index.js'
import { app, client, code, empty, harness, record, schema, settings } from '../testing/regression-helpers.js'
import type { Data } from '../testing/regression-helpers.js'

const currentSchema = 'sync/vault/2'
const scopeId = 'legacy-scope'
const scopes: ScopeVault[] = []
afterEach(() => { for (const vault of scopes.splice(0)) vault.dispose() })

describe.each(['code', 'scope'] as const)('%s vault schema migration', kind => {
  function setup() {
    const h = harness()
    settings(h.storage)
    const start = () => {
      if (kind === 'code') return h.start()
      const vault = createScopeVault({ app, nodeId: 'local', roomId: scopeId, adapter: h.adapter,
        transport: h.provider, storage: h.storage })
      scopes.push(vault)
      return vault
    }
    const secret = kind === 'code' ? code : scopeId
    return { ...h, start, secret }
  }

  it('restores a legacy head and writes the current schema on the next save', async () => {
    const h = setup(), data = record('previous version')
    const keys = await deriveEscrowKeys(app, h.secret)
    h.box.data = data
    const oldVault = h.start()
    await oldVault.saveNow()
    const previous = h.provider.heads.get(keys.slot)!
    expect(previous).toMatchObject({ schema, seq: 1 })
    oldVault.dispose()

    h.box.data = empty()
    h.adapter.schema = currentSchema
    h.adapter.legacySchemas = [schema] as const
    h.adapter.parse = vi.fn((value: unknown, _schema: string) => value as Data)
    const vault = h.start()
    await vault.saveNow()

    expect(h.adapter.parse).toHaveBeenCalledWith(data, schema)
    expect(h.box.data).toEqual(data)
    expect(h.provider.heads.get(keys.slot)).toMatchObject({ schema: currentSchema, seq: 2, parent: await headHash(previous) })
    await vault.restoreNow()
    expect(h.adapter.parse).toHaveBeenLastCalledWith(data, currentSchema)
  })

  it('rejects an unknown schema before parsing or saving', async () => {
    const h = setup(), reader = client(h.provider)
    const keys = await deriveEscrowKeys(app, h.secret)
    const result = await reader.saveWithKeys(keys, utf8(JSON.stringify(record('unknown version'))),
      { schema: 'unknown/vault/1', seq: 1, parent: null })
    expect(result.type).toBe('ack')
    const previous = h.provider.heads.get(keys.slot)
    h.provider.requests.length = 0

    h.adapter.schema = currentSchema
    h.adapter.legacySchemas = [schema]
    h.adapter.parse = vi.fn(h.adapter.parse)
    const vault = h.start()
    await vault.saveNow()

    expect(vault.getView()).toMatchObject({ status: 'error', error: 'Unsupported vault schema', lastSeq: 0 })
    expect(h.adapter.parse).not.toHaveBeenCalled()
    expect(h.box.data).toEqual(empty())
    expect(h.provider.requests.some(message => message.type === 'escrow_put')).toBe(false)
    expect(h.provider.heads.get(keys.slot)).toEqual(previous)
  })
})
