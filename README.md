# mistvault

Browser-encrypted distributed vaults for TypeScript applications. Compatible with the `tc-escrow v1` protocol served by mistl. The portable core has no runtime dependencies; optional framework-independent settings panels use Web Components, with Preact 10 wrappers available.

[日本語](README.ja.md) · [中文](README.zh.md)

## Install

```sh
npm install @tik-choco/mistvault
```

Generated `dist/` files are excluded from Git. For development, run `npm install`, `npm run build`, and `npm test`.

## Testing helpers

For application tests, use `import { MemoryProvider, memoryStorage } from '@tik-choco/mistvault/testing'` for in-memory transport and storage. Vitest is required.

## Connect an application

```ts
import { createVault, createMistVaultTransport } from '@tik-choco/mistvault'
import type { VaultAdapter, MistNodeLike } from '@tik-choco/mistvault'

type Entry = { updatedAt: number; text: string }
type State = { entries: Record<string, Entry>; deleted: Record<string, number> }

function merge(local: State, remote: State): State {
  const entries = { ...remote.entries }
  const deleted = { ...remote.deleted }
  for (const [id, at] of Object.entries(local.deleted)) {
    deleted[id] = Math.max(deleted[id] ?? 0, at)
  }
  for (const [id, entry] of Object.entries(local.entries)) {
    const previous = entries[id]
    if (!previous || entry.updatedAt > previous.updatedAt ||
      entry.updatedAt === previous.updatedAt && entry.text > previous.text) entries[id] = entry
  }
  for (const [id, entry] of Object.entries(entries)) {
    if ((deleted[id] ?? -1) >= entry.updatedAt) delete entries[id]
  }
  return { entries, deleted }
}

export function connectVault(
  adapter: VaultAdapter<State>,
  createNode: () => MistNodeLike,
  storageAdd: (name: string, bytes: Uint8Array) => Promise<string>,
  storageGet: (cid: string) => Promise<Uint8Array>,
) {
  return createVault({ adapter: { ...adapter, merge }, transport: () =>
    createMistVaultTransport({ createNode, storageAdd, storageGet }) })
}
```

Implement `snapshot`, `parse`, `apply`, and `subscribe` against your application's stores. Use a stable `app` ID and a versioned `schema`. `parse` must validate untrusted remote JSON and throw on invalid input. `merge` must be deterministic, idempotent and preserve newer records from both sides, including deletion tombstones. `apply` persists the merged result and refreshes the application. Only notifications emitted synchronously by the call to `apply` are suppressed; edits during an asynchronous apply remain dirty. Before writing each record, `apply` must compare its current revision with the revision captured by `snapshot` and skip records that changed. Keep the check and write in one synchronous block or one IndexedDB readwrite transaction, and preserve local tombstones. The controller retries a merge if edits arrive before apply and checks the resulting snapshot afterwards. Keep tombstones long enough to cover offline devices; 90 days is a useful starting point.

Both code-based and scoped vaults accept the current `adapter.schema` and any versions listed in the optional `adapter.legacySchemas`. The vault passes the checkpoint's schema to `parse(value, schema)` so the adapter can validate each supported version and convert it to its current state format. Other schemas are rejected before parsing. Restoring a legacy checkpoint schedules a save, and every save writes the current schema.

Only include application data. Exclude API keys, service settings, access tokens, identity private keys, the vault code, and disposable caches. Arrays that represent sets should have a stable order to avoid unnecessary saves.

Pass a `createNode` factory that returns a fresh handle from your application's existing shared node scope on each call. The transport creates one handle per joined room, initializes it lazily, uses reliable delivery `0`, and releases it with `leaveRoom(room)`. Events without a room argument belong to that handle's room; explicitly tagged events from other rooms are ignored. Sharing the underlying scope with other network features is supported. `joinRoomAsync` is preferred when present; otherwise `joinRoom` is awaited. The default event numbers are raw `0`, connected `2`, disconnected `3`; override `events` for other bindings. The transport bounds control messages at 16 KiB and its pre-join queue at 64, and shares concurrent downloads for the same CID when handles use the same `storageGet` function. A provider that stays connected but stops answering, such as a stale connection after a node ID is reused, is asked last; a read moves on to another provider, and after two timeouts in a row the provider is dropped and the vault rejoins the room. A provider that denies permission (`forbidden`) is also asked last. The request moves on to another provider at once, and if none remains it fails with code `forbidden` without waiting for the timeout.

## Preact settings

```tsx
import { VaultPanel } from '@tik-choco/mistvault/preact'
import type { VaultController } from '@tik-choco/mistvault'
import '@tik-choco/mistvault/ui.css'

export const Settings = ({ vault }: { vault: VaultController }) =>
  <VaultPanel controller={vault} locale="ja" appName="Notebook" />
```

`useVault(controller)` provides the current `VaultView` for a custom interface. `VaultPanel` includes setup actions, an app switch, status, save and restore actions, room configuration, masked code controls, confirmed imports, device links and attachment counts. The interface supports English, Japanese, Simplified Chinese and Traditional Chinese. An omitted locale uses `navigator.language`, with English as the fallback.

If the application consumes a device link before mounting the panel, pass its privately retained code as `pendingCode`. The panel asks for confirmation, then calls `onPendingHandled(result)` with `"imported"` or `"cancelled"`; clear `pendingCode` in that callback. Invalid supplied codes can be dismissed and report `"cancelled"`. A failed import remains available for retry. Importing a code while the vault is off turns it on in automatic mode after confirmation.

Set `--mv-fg`, `--mv-muted`, `--mv-border`, `--mv-accent`, and `--mv-bg` to match your application. Controls wrap at narrow widths and follow the system color scheme. Multiple panels can coexist without duplicate control IDs.

## Web Components

Import `@tik-choco/mistvault/elements` to register `<mistvault-panel>` and `<mistvault-scope-panel>` without a UI framework. Both use light DOM. The `./preact` panels are thin wrappers around these elements. `./elements.css` and `./ui.css` provide the same styles.

Since 0.3.0, `VaultPanel` and `ScopeVaultPanel` keep their Preact props and callbacks, but render `<mistvault-panel>` and `<mistvault-scope-panel>` hosts instead of a root `<section>`. The `.mv-panel` section is now inside the host in light DOM. Update direct-child CSS selectors, layout rules and DOM queries that relied on the previous root.

The panels are client-rendered: server-side rendering (SSR) does not produce their inner controls. Import and mount them in a browser with native `HTMLElement` and `customElements` available. Importing `./elements` or `./preact` without a DOM is safe, but if native `HTMLElement` is unavailable at import time, the element classes use a fallback base and cannot be registered later in the same module runtime, even by calling `defineMistvaultElements()` after installing a DOM. Use a separate browser runtime or defer the UI import until the DOM is available.

Plain HTML (serve the package's `dist/` directory at `/vendor/mistvault/`):

```html
<link rel="stylesheet" href="/vendor/mistvault/preact/ui.css">
<mistvault-panel id="settings" locale="en" app-name="Notebook"></mistvault-panel>
<script type="module">
  import '/vendor/mistvault/elements/index.js'
  import { vault } from './vault.js'
  document.querySelector('#settings').controller = vault
</script>
```

React (JSX, with the application controller passed as `vault`):

```jsx
import { useLayoutEffect, useRef } from 'react'
import '@tik-choco/mistvault/elements'
import '@tik-choco/mistvault/elements.css'

function Settings({ vault }) {
  const ref = useRef(null)
  useLayoutEffect(() => { ref.current.controller = vault }, [vault])
  return <mistvault-panel ref={ref} locale="en" app-name="Notebook" />
}
```

Set `controller`, `extraRooms` and `pendingCode` as JavaScript properties, not attributes. `locale` and `appName` also accept the `locale` and `app-name` string attributes. Listen for the bubbling `mistvault-pending-handled` event; its `detail` is `"imported"` or `"cancelled"`. Clear `pendingCode` in the listener. For `<mistvault-scope-panel>`, set its `vault` property and optional `locale`. In Vue, use a property binding such as `:controller.prop="vault"`.

Set shared theme variables `--mist-fg`, `--mist-bg`, `--mist-muted`, `--mist-border`, `--mist-accent` and `--mist-error`; corresponding `--mv-*` overrides take precedence.

### Remote settings panels

A panel can manage a vault running in another context, such as a Chrome MV3 offscreen document. Both `<mistvault-panel>` and Preact `VaultPanel` accept a `VaultPanelController` (including a local `VaultController` or an asynchronous proxy). Use `VaultChannel` only between trusted, authorized application contexts.

With an already-established `chrome.runtime.Port` at each end (route the connection within your extension), an existing offscreen `vault`, and the options page's `<mistvault-panel>` element `panel`:

```ts
import { exposeVaultController, connectVaultController } from '@tik-choco/mistvault'
import type { VaultChannel } from '@tik-choco/mistvault'

function portChannel(port: chrome.runtime.Port): VaultChannel {
  return {
    send: message => port.postMessage(message),
    onMessage(cb) {
      port.onMessage.addListener(cb)
      return () => port.onMessage.removeListener(cb)
    },
  }
}

// Offscreen document (local controller)
const stop = exposeVaultController(vault, portChannel(port))
port.onDisconnect.addListener(stop)

// Options page (remote controller)
const controller = connectVaultController(portChannel(port))
panel.controller = controller
port.onDisconnect.addListener(() => controller.dispose())
```

For Preact, pass `<VaultPanel controller={controller} />` instead. `connectVaultController(channel, { timeoutMs })` defaults to a 10-second RPC timeout. The cleanup returned by `exposeVaultController` removes listeners without disposing the local vault; dispose the proxy when finished. The panel shows a loading state until the first view arrives. Views never contain the vault code; the panel requests it via `revealCode()` only for reveal, copy or device-link actions. Revealed codes auto-hide after 30 seconds; customize this with the `revealTimeoutMs` property or Preact prop, or the `reveal-timeout-ms` attribute (milliseconds).

## Personal code and provider room

The default is **off**. Enabling generates a random 128-bit code and selects automatic mode. All applications on one origin share `tc-vault:settings-v1`; storage events update other tabs. Each application has separate encryption and signing keys and its own `tc-vault:app:<app>:v1` metadata. Importing another code resets every stored application's sequence, hashes and part inventory while retaining local application data and app preferences.

Automatic mode uses `deriveAutoRoom('tc-vault', code)` so one room serves all applications for a person. Add the displayed room in **mistl → Storage → Distributed vault**, or run:

```sh
mistl escrow rooms add <room>
```

Watermarks and attachment inventories belong to the combination of code and effective room. Changing either resets that metadata before restore; local application data remains available to merge.

Anyone holding the code can read and write the vault. Store it securely. Device links place it in the URL fragment, never in a query parameter. `VaultPanel` removes the fragment when mounted and asks for confirmation before importing. Applications that mount settings later should call `consumeVaultLink()` on load, retain its returned code privately, and pass it as `pendingCode` or offer their own confirmation before calling `importCode`; consuming a link does not import it.

### Replacing a code

Data of an app that was not opened since the code changed is still in the vault of the earlier code. Pass the earlier vaults when importing the new code:

```ts
vault.importCode(newCode, { previous: [{ code: oldCode }] })
```

`room` is optional and defaults to the automatic room of that code; give it if the vault used a custom room. Each app reads every listed vault once, never writes to it, and merges it through `adapter.merge`, including attachments that are missing locally. A vault counts as empty only when a provider in its room answers that it has no data. With no provider, no answer or unreadable data, the status is `error`, the app retries, and **nothing is saved to the new vault**. Until all are done, `getView().previousPending` holds the number left; do not present the data as complete or empty.

To report `moved` to root, use `getView().moved ?? []` and the same field in `subscribe` updates. Each entry is a source `{ room, slot }`. The main slot appears after the current vault acknowledges the main save. Attachments also require confirmed storage of the same bytes. Empty slots are excluded. An attachment omitted for lack of space can appear after a successful retry. With persistent storage, the list survives restarts for the same destination and previous vaults. Handle repeated pairs in your app.

The list holds up to 32 vaults, replaces the stored one and is shared by all apps on the origin in `tc-vault:previous-v1`; each app records its progress in `tc-vault:previous:<app>:v1`. Both contain vault codes. Calling `importCode` with the current code and a list updates the list, and `previous: []` gives up on vaults that can no longer be reached. An invalid list returns `false` and changes nothing.

A removed device still knows the earlier code and can sign new contents with it. Set `sealed: true` on such a vault, and pass `checkHeads` to `createVault` to compare it with the heads that a trusted record, such as your root device, has fixed:

```ts
const vault = createVault({ adapter, transport,
  // Resolves to [{ slot, head }]: head is the hash of the signed head, or null if the record holds none.
  checkHeads: (room, slots) => askRoot(room, slots) })
vault.importCode(newCode, { previous: [{ code: oldCode, sealed: true }] })
```

Here `askRoot` stands for your own request over an authenticated channel; mistvault does not verify who answers. Only contents whose head has exactly that hash are merged, for the main data and for each attachment. `null` confirms that the slot is empty, whatever providers say. A slot missing from the answer, no answer within 20 seconds, a rejected promise, no `checkHeads`, or no provider with the expected head all leave the vault unconfirmed, so saving stays paused and the app retries every minute. Call `restoreNow()` to retry at once, for example when the root device connects. `checkHeads` receives 1 to 64 slots per call and may be called again for attachments.

Code helpers accept uppercase and grouped input, then return lowercase canonical base32. Invalid trailing bits are rejected. `vaultLink(url, code)` creates a device link; `revealCode()` returns the current secret only on demand.

## Controller behavior

`createVault({ adapter, transport, storage?, now?, partGcGraceMs?, poll?, checkHeads? })` returns:

| Method | Purpose |
| --- | --- |
| `getView()`, `subscribe(cb)` | Observe mode, app preference, rooms, status, errors, timestamps, sequence and part counts. Subscription returns an unsubscribe function. |
| `enable()`, `disable()` | Set the shared personal vault to automatic mode or off. |
| `setAppEnabled(on)` | Change only this application's participation. |
| `configure(mode, room?)` | Select `auto`, `custom` or `off`; invalid rooms return `false`. |
| `importCode(code, { previous? })`, `revealCode()` | Switch codes after caller confirmation, optionally merging [earlier vaults](#replacing-a-code), or read the current code. Invalid imports return `false`. |
| `saveNow()`, `restoreNow()` | Flush dirty data or explicitly restore and merge. Errors appear in the view. |
| `dispose()` | Stop networking, subscriptions, locks and timers. |

No node is created while inactive. Startup waits up to 20 seconds for a provider, then continues listening if none is available. Every session completes a restore attempt before uploading. Local changes persist a dirty flag and save after 8 seconds of quiet, with a 60-second maximum delay. Hidden-page and pagehide events attempt a flush. A save uses the preceding signed head's hash and next sequence; conflicts trigger restore, merge and retry, up to three attempts. Errors use a 60-second retry delay and may also be retried by another edit or manual action.

Attachments and the main snapshot are sent to the provider one PUT at a time. When the provider answers `busy`, the same content is sent again after 250 ms, 500 ms and then every second; only about a minute of refusals counts as an error. Time spent waiting for a turn or a busy provider is not part of the 45-second PUT limit. A `timeoutMs` passed to an `EscrowClient` save limits the whole save, waiting included.

Join failures and provider loss trigger rejoining while visible by default, starting after five seconds and doubling up to sixty seconds. Returning online or making the page visible also retries discovery.

Where available, `navigator.locks` elects one writer per application. Followers publish edits through shared dirty metadata; the writer reads it before saving and on each poll. An ACK clears dirty only if the shared edit version and token still match the saved snapshot. Followers restore when the writer publishes local metadata and also check the remote head every 60 seconds while visible by default. A new lock holder restores before writing. Without that API, compare-and-swap and merge handle concurrent writes. Browser shutdown can interrupt best-effort flushing; local application persistence remains the adapter's responsibility.

Storage reads and writes tolerate unavailable or full localStorage. In that case the running controller retains its settings in memory, but cannot share or retain them across reloads.

`poll?: { intervalMs?: number; whenHidden?: boolean }` configures periodic remote checks for `createVault`, `createScopeVault` and `createScopeVaultManager` (`VaultOptions`, `ScopeVaultOptions` and `ScopeVaultManagerOptions`). The default is every 60000 ms while visible. Positive finite intervals below 1000 ms are clamped to 1000 ms; invalid values fall back to 60000 ms. Set `poll: { whenHidden: true }` to keep polling and reconnecting while hidden, for example in a Chrome MV3 offscreen document.

Providers that list the `notify` feature also send an unsigned `escrow_changed` hint when a slot changes. A visible device (or any device with `whenHidden`) then checks the head at once, at most once per second, and verifies it as usual; a hidden page checks when it becomes visible. Hints can be lost, so the periodic check stays on, and providers without the feature keep working at the polling interval. With the in-memory provider, a save appeared on another device after 6 ms and an edit after 8.0 seconds, nearly all of it the save delay (2026-12-25; network time not included).

## Per-scope vaults

A folder, ledger, or other shared item can have its own vault. Generate a random room ID with at least 128 bits of entropy for each item. Participants use that ID to join the application's realtime room and derive the item's main and attachment keys. Anyone who knows it can read and write the item's vault. Register the separate mistl room shown by the panel with the escrow provider.

```ts
import { createScopeVaultManager, defaultScopeConfig } from '@tik-choco/mistvault'

const manager = createScopeVaultManager<FolderState>({ app: 'notes', nodeId, transportFor, storage })
manager.sync(folders.map(folder => ({
  roomId: folder.roomId,
  adapter: folder.adapter,
  isWriter: () => [nodeId, ...livePeerIds(folder.roomId)].sort()[0] === nodeId,
  defaultConfig: () => defaultScopeConfig(storage),
})))

const vault = manager.get(roomId)!
const unsubscribe = vault.onConfig(cfg => broadcast('vault-cfg', cfg))
```

Pass the complete current scope list to `sync` after items change. Keep each item's adapter instance stable while it uses the same local store. The manager keeps one joined transport per effective mistl room and releases it after the last scope leaves. `manager.subscribe(cb)` reports scope and room changes. `manager.rooms()` returns the distinct active room names. Call `unsubscribe()` when detaching the realtime handler and `manager.dispose()` when closing the application.

For one item, call `createScopeVault({ app, roomId, adapter, transport, nodeId, isWriter?, defaultConfig?, storage?, now?, partGcGraceMs?, poll? })`. The transport can be an instance or a factory. The scope uses `deriveEscrowKeys(app, roomId)` and `derivePartKeys(app, roomId, part)`. Its local metadata and browser lock names use a hash of the app and room ID.

| Scope vault API | Behavior |
| --- | --- |
| `configure(mode, room?)` | Make a local default explicit or change the mode or room. Each accepted configuration advances the revision. A destination change resets its sequence, hashes and part inventory. Returns whether the change was accepted. |
| `materializeDefault()` | Wait for the local default to resolve, then persist and broadcast it as an explicit config. Resolves to `true` when it authors the config, or `false` if an explicit or adopted config already exists or the vault is disposed. |
| `getView()`, `subscribe(cb)` | Read or observe status, effective room, timestamps, parts, `providerSeen` and the current `config`. |
| `onConfig(cb)`, `receiveConfig(cfg, from)` | Broadcast explicit and adopted configurations over the realtime room. On peer hello, send `getView().config` only if `config.by` is nonempty. Local defaults have an empty author, including while the personal room resolves. `receiveConfig` accepts authored configurations by revision, then by author, and returns true on adoption. |
| `changed()`, `saveNow()`, `restoreNow()` | Signal an edit, flush pending edits, or restore and merge. Adapter change notifications also schedule saves. |
| `dispose()` | Detach immediately. On disposal or removal, an elected writer with pending edits attempts a final save in the background. The scope releases its lease when the attempt finishes or after 10 seconds. |

Automatic mode uses `deriveAutoRoom(app, roomId)`. Custom mode selects a provider room shared by any number of scopes. Off disables networking. `defaultScopeConfig(storage?)` resolves to a custom setting using the active personal vault's provider room, or to automatic when the personal vault is inactive. A scope uses this helper by default. A supplied `defaultConfig` may return a setting or a promise. Stored and shared configuration take precedence. For invite links, `scopeInviteParam(cfg)` returns `'auto'` for automatic (always explicit, because a joiner's own default may differ), `'off'` for off, or `c:<room>` for custom (the prefix keeps rooms named `auto` or `off` unambiguous; a bare room is still accepted). `parseScopeInviteParam(value)` returns the corresponding setting or `null` for an absent or invalid parameter.

The first restore precedes uploads. Startup waits up to 20 seconds for a provider in custom mode or after this scope has seen a provider. A new automatic scope keeps listening and retries discovery in the background. Saves use the same 8-second debounce and 60-second maximum delay as personal vaults. The controller checks `isWriter()` before writing. Followers retain pending edits for a later writer. Omitting `isWriter` allows this node to write.

Call `await vault.materializeDefault()` after registering `onConfig` when creating a scope locally or migrating an existing item. When rotating the room ID to stop sharing, use `configure` to carry over the old scope's effective mode and custom room. When joining via an invite or room ID, adopt the creator's config or use the invite's `mistl` setting.

Render `<ScopeVaultPanel vault={vault} />` from `@tik-choco/mistvault/preact` for an item's room settings, status, copy, save and restore controls. Pass `extraRooms={manager.rooms()}` to the personal `VaultPanel` to list and copy the additional rooms. Both panels accept `locale` and use the same stylesheet.

## Attachments

Add `adapter.parts` with `list(state)`, `read(id)`, `has(id)`, `write(id, bytes)` and optional `maxBytes` and `immutable`. IDs must match `[A-Za-z0-9_.:-]{1,128}`; content-addressed IDs such as `f:` plus a SHA-256 hex digest are recommended. Report the actual uncompressed size in `list`.

Parts derive distinct slot, AES-GCM and Ed25519 keys from the application's cached PBKDF2 master, without extra PBKDF2 work. New or changed attachments upload before the main checkpoint. Missing attachments download after restore with concurrency limited to two. The default maximum is 32 MiB minus 64 KiB. Oversized, locally missing and provider-quota-limited attachments are listed as omitted; the main checkpoint still saves. Omission metadata is local to each app and device.

Save and restore check provider heads even when bytes are available locally. A missing or deleted part invalidates its uploaded cache entry and is uploaded again from local bytes. Saves also recheck parts after the main ACK. If a restore cannot obtain bytes, the part stays pending and retries on later restores and polls; no placeholder bytes are written.

By default, every save reads and hashes all listed attachments to detect changed bytes. Set `immutable: true` if the bytes behind an ID never change, as with content-addressed IDs. Saves still check each provider head, but skip `read` and hashing when it matches the uploaded record. Such a part is not listed as omitted even if its local bytes are gone. Parts that are missing, deleted, changed on the provider, being collected or without a complete upload record are read and repaired as usual. Do not set it if an ID can be reused for different bytes, because the change would not be uploaded.

```ts
adapter.parts = { list, read, has, write, immutable: true }
```

A part becomes eligible for collection only after every acknowledged or observed current main state has left it unreferenced for at least 24 hours. The per-part `unreferencedSince` timestamp persists across reloads and resets whenever references return. Set `partGcGraceMs` to a nonnegative duration in milliseconds to configure this grace. Collection verifies the tracked part's exact generation and rechecks the current main head immediately before deletion. A changed main head defers collection. Grace and repair mitigate delayed deletion races; excluding them completely requires provider-side reference counting. The uploaded cache entry is removed before DELETE, and a separate pending deletion record supports retries even if the ACK is lost. Collection runs in the background and requires providers supporting the `delete` feature. Providers supporting `delete-continue` can recreate a deleted slot using its next sequence and deleted-head parent. Collection concerns this application's previously recorded part slots only.

## Portable API

The root entry exports the controller, adapter, settings, code, transport and attachment interfaces above, plus:

- `EscrowClient`, `EscrowRequestError`; client methods `join`, `onProvider`, `waitForProvider`, `getHead`, `put`, `fetchLatest`, `saveCheckpoint`, `deleteSlot`, `dispose`, and the `providers` getter. Part methods are `fetchLatestWithKeys`, `saveWithKeys`, and `deleteWithKeys`.
- Keys and blob utilities: `deriveEscrowKeys`, `derivePartKeys`, `deriveAutoRoom`, `blobAAD`, `encryptBlob`, `decryptBlob`, `gzip`, `gunzip`, `supportsGzip`, `sha256`, `hex`, `fromHex`, `utf8`, `base64url`, `fromBase64url`.
- Signed heads and protocol: `parseHead`, `buildHead`, `signHead`, `verifyHead`, `headHash`, `signingPayload`, `stableStringify`, `parseDelete`, `signDelete`, `deleteSigningPayload`, `parseEscrowMessage`, `encodeEscrowMessage`, `ERROR_CODES`, `MAX_MESSAGE_BYTES`, `DEFAULT_MAX_BLOB`, `DEFAULT_MAX_PLAINTEXT`, `MAX_CID_BYTES`, `MAX_SCHEMA_BYTES`, `SLOT_RE`, `HASH_RE`, `safeInt`, `boundedText`, `isRecord`.
- Codes and settings: `generateVaultCode`, `parseVaultCode`, `canonicalizeVaultCode`, `vaultLink`, `consumeVaultLink`, `VAULT_CODE_RE`, `loadSettings`, `saveSettings`, `loadAppState`, `saveAppState`, `subscribeSettings`, `defaultSettings`, `defaultAppState`, `browserStorage`, `SETTINGS_KEY`, `appStateKey`, `validVaultRoom`.
- Attachments: `PART_ID_RE`, `PART_SCHEMA`, `DEFAULT_MAX_PART_BYTES`, `DEFAULT_PART_GC_GRACE_MS`, `observePartReferences`, `listedParts`, `mapParts`, `uploadParts`, `fetchParts`, `collectParts`.
- Localization: `messages`, `en`, `ja`, `zhCN`, `zhTW`, `resolveLocale`, `vaultMessage`.

Associated TypeScript types include `VaultOptions`, `VaultAdapter`, `VaultController`, `VaultView`, `VaultParts`, `PartContext`, `VaultMode`, `VaultSettings`, `VaultAppState`, `PartState`, `MistNodeLike`, `MistVaultTransportOptions`, `VaultLocale`, `VaultMessages`, `EscrowKeys`, `UnsignedHead`, `EscrowHead`, `HeadValidation`, `DeleteFields`, `SignedDelete`, `EscrowTransport`, `Unsubscribe`, `ClientErrorCode`, `PutResult`, `DeleteResult`, `EscrowClientOptions`, `CheckpointOptions`, `ProtocolLimits`, and all `EscrowMessage` variants. Scoped vault types include `ScopeConfig`, `ScopeVaultOptions`, `ScopeVaultView`, `ScopeVault`, `ManagedScope`, `ScopeVaultManagerOptions`, and `ScopeVaultManager`. The Preact entry exports `VaultPanel`, `ScopeVaultPanel`, their prop types, and `useVault`.

`EscrowClient.join(true)` reacquires membership when no providers remain; ordinary `join()` keeps its existing behavior. `onProvider` also signals departures, so listeners should read `providers` to determine availability. Deletion returns the existing `error` result with code `transport` when evicted provenance prevents confirming every copy was removed. The wire protocol is unchanged. Optional app metadata fields `scope`, `editVersion`, `editToken`, `pendingDeletes`, `partsObservedSeq`, `PartState.headHash`, and `PartState.unreferencedSince` are managed by the controller and remain compatible with older stored state.

Web Crypto with Ed25519, AES-GCM, PBKDF2 and HKDF is required. Compression uses browser streams when available. Provider ACKs confirm persistence at the accepting provider; replication proceeds according to mistl's configuration. Keep independent backups for data you cannot replace.

## License

MPL-2.0. See [LICENSE](LICENSE).
