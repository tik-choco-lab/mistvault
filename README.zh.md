# mistvault

面向 TypeScript 应用的分布式保管库。数据在浏览器中加密，通过 mistl 的 `tc-escrow v1` 协议保存。核心没有运行时依赖；可选的设置面板使用不依赖框架的 Web Components，并提供 Preact 10 封装。

[English / 完整 API](README.md) · [日本語](README.ja.md)

## 安装

```sh
npm install @tik-choco/mistvault
```

`dist/` 不纳入版本控制。开发时运行 `npm install`、`npm run build` 和 `npm test`。

应用测试可通过 `import { MemoryProvider, memoryStorage } from '@tik-choco/mistvault/testing'` 使用内存传输和存储。需要 Vitest。

```ts
import { createVault, createMistVaultTransport } from '@tik-choco/mistvault'

const vault = createVault({
  adapter,
  transport: () => createMistVaultTransport({ createNode, storageAdd, storageGet }),
})
```

为 `adapter` 设置稳定的 `app` 标识和带版本的 `schema`，并实现 `snapshot`、`parse`、`merge`、`apply`、`subscribe`。`parse` 必须验证远程 JSON，无效时抛出异常。`merge` 必须具有确定性和幂等性，保留双方较新的记录与删除标记；时间相同时也应使用固定的决胜规则。删除标记应保留足够长的离线同步时间，例如 90 天。`apply` 保存合并结果并刷新界面，仅抑制调用同步触发的通知，异步应用期间的编辑仍记为待保存。逐条写入前，应比较当前版本与快照捕获的版本，跳过已变化的记录；比较和写入须在同一同步代码段或 IndexedDB readwrite 事务内完成，并保留本地删除标记。控制器也会在应用前检测编辑并重新合并，完成后再次检查本地状态。

使用保管库代码连接的保管库和按项目划分的保管库都支持恢复当前 `adapter.schema` 以及可选的 `adapter.legacySchemas` 所列的旧版。`parse(value, schema)` 的第二个参数是检查点的模式版本，适配器可据此验证数据并转换为当前格式。其他版本会在解析前被拒绝。恢复旧版检查点后会安排一次保存，每次保存都使用当前模式版本。

快照仅包含应用数据。不要包含 API 密钥、服务设置、令牌、身份私钥、保管库代码或可重新生成的缓存。

`createNode` 每次调用应从应用现有的共享节点作用域返回一个新句柄。传输层为每个房间创建一个句柄，以 `leaveRoom(room)` 释放。不带房间参数的事件归属该句柄的房间，明确标记为其他房间的事件会被忽略。节点按需初始化。传入现有的 `storageAdd` 和 `storageGet` 函数即可。可靠传输编号为 `0`，控制消息最大 16 KiB，加入房间前的队列最多 64 条。默认事件编号为 `raw: 0`、`peerConnected: 2`、`peerDisconnected: 3`，可通过 `events` 调整。使用相同 `storageGet` 函数的句柄会共享同一 CID 的并发下载。保持连接却不再应答的提供者（例如节点 ID 被重用后残留的旧连接）会被排在最后，读取请求会改由其他提供者处理；连续两次超时的提供者会被移除，保管库随后重新加入房间。

## 设置面板

```tsx
import { VaultPanel } from '@tik-choco/mistvault/preact'
import '@tik-choco/mistvault/ui.css'

<VaultPanel controller={vault} locale="zh-CN" appName="笔记本" />
```

面板包含启用与导入操作、应用开关、状态、保存与恢复按钮、房间配置、隐藏的代码、复制、其他设备链接、确认导入及附件统计。自定义界面可使用 `useVault(vault)`。支持英语、日语、简体中文和繁体中文；繁体中文使用 `locale="zh-TW"`，省略时使用浏览器语言，未知语言回退到英语。

如果应用在面板挂载前读取了设备链接，可将私下保存的代码传给 `pendingCode`。确认导入或取消后，`onPendingHandled(result)` 会收到 `"imported"` 或 `"cancelled"`；请在回调中清除 `pendingCode`。关闭无效代码提示也会返回 `"cancelled"`。保管库关闭时确认导入，会以自动模式启用保管库。

通过 `--mv-fg`、`--mv-muted`、`--mv-border`、`--mv-accent` 和 `--mv-bg` 调整颜色。布局会在窄屏换行，并遵循系统的明暗主题。

## Web Components

导入 `@tik-choco/mistvault/elements` 即可注册不依赖 UI 框架的 `<mistvault-panel>` 和 `<mistvault-scope-panel>`。两者均使用 Light DOM。`./preact` 面板是这些元素的轻量封装。`./elements.css` 和 `./ui.css` 提供相同样式。

自 0.3.0 起，`VaultPanel` 和 `ScopeVaultPanel` 保留原有的 Preact props 与回调，但根节点由 `<section>` 改为 `<mistvault-panel>` 和 `<mistvault-scope-panel>` 宿主元素。`.mv-panel` 对应的 section 现在位于宿主的 Light DOM 内。请调整依赖旧根节点的直接子元素 CSS 选择器、布局规则和 DOM 查询。

面板在客户端渲染，服务端渲染（SSR）不会生成内部控件。请在原生 `HTMLElement` 和 `customElements` 可用的浏览器中导入并挂载面板。在没有 DOM 的环境中导入 `./elements` 或 `./preact` 不会报错，但如果导入时原生 `HTMLElement` 不可用，元素类会使用备用基类，之后即使安装 DOM 并调用 `defineMistvaultElements()`，也无法在同一模块运行环境中注册这些元素。请使用独立的浏览器运行环境，或延迟导入 UI 直到 DOM 可用。

原生 HTML（将软件包的 `dist/` 目录部署到 `/vendor/mistvault/`）：

```html
<link rel="stylesheet" href="/vendor/mistvault/preact/ui.css">
<mistvault-panel id="settings" locale="zh-CN" app-name="笔记本"></mistvault-panel>
<script type="module">
  import '/vendor/mistvault/elements/index.js'
  import { vault } from './vault.js'
  document.querySelector('#settings').controller = vault
</script>
```

React（通过 `vault` 传入应用控制器的 JSX 示例）：

```jsx
import { useLayoutEffect, useRef } from 'react'
import '@tik-choco/mistvault/elements'
import '@tik-choco/mistvault/elements.css'

function Settings({ vault }) {
  const ref = useRef(null)
  useLayoutEffect(() => { ref.current.controller = vault }, [vault])
  return <mistvault-panel ref={ref} locale="zh-CN" app-name="笔记本" />
}
```

请将 `controller`、`extraRooms` 和 `pendingCode` 设为 JavaScript 属性，而不是 HTML 特性。`locale` 和 `appName` 也支持字符串特性 `locale` 和 `app-name`。冒泡事件 `mistvault-pending-handled` 的 `detail` 为 `"imported"` 或 `"cancelled"`，请在监听器中清除 `pendingCode`。`<mistvault-scope-panel>` 接受 `vault` 属性和可选的 `locale`。在 Vue 中可通过 `:controller.prop="vault"` 绑定属性。

可使用共享主题变量 `--mist-fg`、`--mist-bg`、`--mist-muted`、`--mist-border`、`--mist-accent` 和 `--mist-error`；对应的 `--mv-*` 覆盖值优先。

### 跨上下文设置面板

面板也可以管理运行在其他上下文中的保管库，例如 Chrome MV3 的离屏文档。`<mistvault-panel>` 与 Preact 的 `VaultPanel` 均接受 `VaultPanelController`，包括本地 `VaultController` 和异步代理。`VaultChannel` 仅用于应用内可信且有权管理保管库的上下文之间。

以下示例使用扩展内部已建立连接的 `chrome.runtime.Port`，两端各有一个 port；假设离屏文档中的 `vault` 和设置页面上的 `<mistvault-panel>` 元素 `panel` 已创建。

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

// 离屏文档端
const stop = exposeVaultController(vault, portChannel(port))
port.onDisconnect.addListener(stop)

// 设置页面端
const controller = connectVaultController(portChannel(port))
panel.controller = controller
port.onDisconnect.addListener(() => controller.dispose())
```

Preact 中改用 `<VaultPanel controller={controller} />` 即可。`connectVaultController(channel, { timeoutMs })` 的 RPC 超时默认为 10 秒。`exposeVaultController` 返回的清理函数移除监听，但不关闭本地保管库；不再使用代理时调用 `dispose()`。面板收到首个状态前显示加载中。状态不包含保管库代码，只有显示、复制或创建设备链接时才通过 `revealCode()` 获取。显示的代码默认在 30 秒后自动隐藏，可通过 `revealTimeoutMs` 属性或 Preact prop，或 `reveal-timeout-ms` HTML 属性设置时长（毫秒）。

## 个人代码与房间

默认关闭。启用时生成随机的 128 位保管库代码并切换到自动模式。同一来源的应用共享 `tc-vault:settings-v1`，通过存储事件跟随其他标签页的修改。每个应用的元数据保存在 `tc-vault:app:<app>:v1`。导入其他代码会重置所有已存应用的序列、哈希和附件记录，但保留本地应用数据及各应用开关。

自动房间由 `deriveAutoRoom('tc-vault', code)` 计算，所有应用共用一个个人房间。将显示的房间添加到 mistl 的“存储 → 分布式保管库”，或运行：

```sh
mistl escrow rooms add <room>
```

持有代码的人可以读写整个保管库，请妥善保密。设备链接将代码放在 URL 片段中。面板挂载时移除该片段，只有明确确认后才导入。如果应用稍后才显示设置面板，应在启动时调用 `consumeVaultLink()`，私下保留返回的代码，然后传给 `pendingCode`，或在用户确认后调用 `importCode`。读取并移除链接本身不会导入代码。

### 更换代码

更换代码后尚未打开过的应用，其数据仍在旧代码的保管库中。导入新代码时请传入旧保管库：

```ts
vault.importCode(newCode, { previous: [{ code: oldCode }] })
```

`room` 可省略，默认使用该代码的自动房间；如果旧保管库使用自定义房间，请指定它。每个应用对列出的每个保管库只读取一次，不会写入，并通过 `adapter.merge` 合并，同时取回本地缺少的附件。只有该房间的提供者回答没有数据时，才视为空。没有提供者、没有响应或内容无法读取时，状态变为 `error` 并重试，**确认之前不会向新保管库保存任何内容**。剩余数量位于 `getView().previousPending`；该值存在期间，请勿将数据显示为空或完整。

向 root 报告 `moved` 时，请使用 `getView().moved ?? []` 和 `subscribe` 更新中的同一字段。每项都是来源保管库的 `{ room, slot }`。当前保管库确认保存主数据后才会列出主 slot，附件还需确认已保存相同内容。空 slot 不会列出。因空间不足而跳过的附件会在重试成功后加入。使用持久存储且当前保存位置和旧保管库列表不变时，重启后仍可获取此列表。请在应用中处理重复项。

列表最多 32 项，每次传入都会替换原列表，由同一来源的所有应用通过 `tc-vault:previous-v1` 共享；各应用的进度保存在 `tc-vault:previous:<app>:v1`。两者都包含保管库代码。使用当前代码和列表调用 `importCode` 可只更新列表；传入 `previous: []` 则放弃确认已无法访问的保管库。列表无效时返回 `false`，不做任何更改。

已移除的设备仍知道旧代码，之后还能生成签名有效的内容。请为这类保管库设置 `sealed: true`，并向 `createVault` 传入 `checkHeads`，以便与可信记录（例如 root 设备）固定的 head 核对。

```ts
const vault = createVault({ adapter, transport,
  // 返回 [{ slot, head }]。head 是包含签名的 head 的哈希；记录中没有时为 null
  checkHeads: (room, slots) => askRoot(room, slots) })
vault.importCode(newCode, { previous: [{ code: oldCode, sealed: true }] })
```

`askRoot` 代表应用自己通过已认证通道发出的查询；mistvault 不验证应答者的身份。主数据和附件都只合并 head 哈希完全一致的内容。`null` 表示该 slot 确认为空，与提供者的回答无关。应答中缺少某个 slot、20 秒内没有应答、Promise 被拒绝、未提供 `checkHeads`，或没有提供者持有期望的 head 时，保管库均保持未确认状态：保存继续暂停，并每分钟重试。需要立即重试时（例如 root 设备连接后），请调用 `restoreNow()`。`checkHeads` 每次接收 1 至 64 个 slot，并可能为附件再次调用。

## 控制器

序列与附件缓存属于代码和实际房间的组合，任一变化都会重置。加入失败或提供者离开后，默认在页面可见时从 5 秒开始重试加入，等待时间逐次翻倍，最多 60 秒；online 事件也触发重试。跟随标签页将编辑写入共享的待保存标志与编辑版本，写入标签页在保存前及轮询时读取，只有快照之后没有新编辑才清除标志。

- `getView()` / `subscribe(cb)`：读取或订阅模式、房间、状态、错误、时间、序列和附件统计。
- `enable()` / `disable()`：将共享保管库设为自动模式或关闭。
- `setAppEnabled(on)`：仅切换当前应用。
- `configure(mode, room?)`：配置 `auto` / `custom` / `off`；房间无效时返回 `false`。
- `importCode(code, { previous? })` / `revealCode()`：导入已确认的代码（可同时合并[旧保管库](#更换代码)）或读取当前代码；无效导入返回 `false`。
- `saveNow()` / `restoreNow()`：保存待同步数据，或恢复并合并远程数据。
- `dispose()`：清理计时器、订阅、锁和网络连接。

未启用时不创建节点。启动后最多等待提供者 20 秒，超时后继续监听。首次成功尝试恢复前不会上传。变更后静默 8 秒保存，连续变更最多延迟 60 秒。页面隐藏或离开时尽力刷新。冲突会触发获取、合并和重试，最多尝试 3 次；错误显示在状态中，并在 60 秒后、下一次变更或手动操作时重试。

附件和主快照的保存请求逐个发送。提供者返回 `busy` 时，会依次间隔 250 ms、500 ms，之后每隔 1 秒重发相同内容；持续约 1 分钟才视为失败。排队和等待 `busy` 的时间不计入每个请求 45 秒的限制。向 `EscrowClient` 的保存传入 `timeoutMs` 时，该值是包含等待时间在内的总上限。

可用时通过 `navigator.locks` 为每个应用保留一个写入标签页。其他标签页收到本地保存通知后恢复，默认在可见时每 60 秒检查远程头。锁交接后也先恢复再写入。不支持锁时通过协议的比较交换和合并处理并发。浏览器关闭可能中断刷新，因此应用仍需自行持久化本地数据。localStorage 不可用或已满时，当前控制器仍保留内存设置，但无法跨刷新保留或跨标签页共享。

`createVault`、`createScopeVault` 和 `createScopeVaultManager` 的选项（`VaultOptions`、`ScopeVaultOptions`、`ScopeVaultManagerOptions`）均可指定 `poll?: { intervalMs?: number; whenHidden?: boolean }`。默认仅在页面可见时每 60000 毫秒检查一次。小于 1000 的正有限值会调整为 1000，无效值使用 60000。对于 Chrome MV3 离屏文档等场景，设置 `poll: { whenHidden: true }` 可在页面隐藏时继续轮询和重连。

具有 `notify` 功能的提供者会在槽位变化时额外发送未签名的提示 `escrow_changed`。可见的设备（设置 `whenHidden` 时也包括隐藏页面）会立即获取 head 并照常验证签名，每秒最多检查一次；隐藏的页面会在恢复可见时检查。提示可能丢失，因此定期检查会继续；对于不发送提示的提供者，仍按轮询间隔同步。使用内存模拟提供者时，另一台设备在保存后 6 毫秒、编辑后 8.0 秒显示变更，几乎全部是保存前的等待时间（2026-12-25 测量，不含网络时间）。

## 按项目划分的保管库

每个文件夹或账本都可以有独立的保管库。为每个项目生成至少 128 位的随机房间 ID。参与者使用该 ID 加入应用的实时房间，并派生主数据和附件的密钥。持有 ID 的人可以读写该项目的保管库。在 mistl 托管设置中注册面板显示的另一个房间。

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

项目增删后，将当前所有项目传给 `manager.sync`。使用同一本地存储时，请复用各项目的适配器实例。管理器为每个实际使用的 mistl 房间共享一个连接，最后一个项目离开时释放连接。`manager.get(roomId)` 返回对应的保管库，`manager.rooms()` 列出所有正在使用的房间，`manager.subscribe(cb)` 通知项目和房间变化。解除订阅时调用返回的函数，关闭应用时调用 `manager.dispose()`。

单个项目可使用 `createScopeVault({ app, roomId, adapter, transport, nodeId, isWriter?, defaultConfig?, storage?, now?, partGcGraceMs? })`。`transport` 可传实例或工厂。主数据使用 `deriveEscrowKeys(app, roomId)`，附件使用 `derivePartKeys(app, roomId, part)`。本地存储键和浏览器锁名称使用应用标识与房间 ID 的哈希。

通过 `configure(mode, room?)` 显式选用当前默认配置或更改模式、房间后，版本号会递增。保存目标变更时会重置序列、哈希和附件清单。通过 `onConfig(cb)` 广播显式设置或已采纳的共享配置。新成员加入时，仅当 `getView().config` 的 `by` 非空时才发送该配置。个人房间推导期间和完成后，本地默认配置的 `by` 均为空。收到配置后调用 `receiveConfig(cfg, from)`，采纳时返回 `true`。采纳首份共享配置后，版本号较大者优先，同版本时按作者节点 ID 的字典顺序取较大者。`getView()` 和 `subscribe(cb)` 可读取或订阅配置、状态、房间、时间、附件统计以及 `providerSeen`。

自动模式使用 `deriveAutoRoom(app, roomId)`，自定义模式使用指定房间，关闭模式停用网络。默认的异步函数 `defaultScopeConfig(storage?)` 在个人保管库启用时返回其 mistl 房间对应的自定义配置，停用时返回自动配置。可通过 `defaultConfig` 提供返回配置或 Promise 的函数。已有的本地配置和共享配置优先。生成邀请链接时，`scopeInviteParam(cfg)` 在自动模式下返回 `'auto'`（参与者的默认值可能不同，因此始终显式写出），关闭时返回 `'off'`，自定义模式下返回 `c:<房间名>`（用于区分名为 `auto` 或 `off` 的房间；也接受不带前缀的房间名）。`parseScopeInviteParam(value)` 返回相应配置，参数缺失或无效时返回 `null`。

首次恢复后才开始上传。在自定义模式下，或该项目曾发现提供者时，启动时最多等待 20 秒。首次使用自动模式会在后台继续发现提供者。适配器的变更通知或 `changed()` 会安排保存，静默 8 秒后写入，连续编辑最多延迟 60 秒。`isWriter()` 为假时保留待保存的编辑，取得写入资格后再保存。省略时允许当前节点写入。`saveNow()` 立即保存待处理编辑，`restoreNow()` 恢复并合并数据，`dispose()` 立即返回。关闭或移除项目时，有待保存编辑的写入节点会在后台尝试最后一次保存，完成后或满 10 秒时释放连接。

在本地创建或迁移项目时，先注册 `onConfig`，再调用 `await vault.materializeDefault()`。该方法等待本地默认配置就绪，将其保存并广播为显式配置，成功时返回 `true`。如果已有显式配置或已采纳共享配置，或者保管库已经释放，则返回 `false`。停止共享并更换房间 ID 时，用 `configure` 继承原项目的模式及自定义房间。通过邀请或房间 ID 加入时，采纳创建者的配置或使用邀请中的 `mistl` 设置。

使用 `@tik-choco/mistvault/preact` 的 `<ScopeVaultPanel vault={vault} />` 显示项目设置、状态以及房间复制、保存和恢复操作。为个人 `VaultPanel` 传入 `extraRooms={manager.rooms()}`，即可列出并一键复制其他房间。两个面板共用样式表，均支持 `locale`。

## 附件

在 `adapter.parts` 中提供 `list(state)`、`read(id)`、`has(id)`、`write(id, bytes)`，以及可选的 `maxBytes` 和 `immutable`。ID 必须符合 `[A-Za-z0-9_.:-]{1,128}`，大小是未压缩的实际字节数。建议使用 `f:` 加内容 SHA-256 的标识。

附件复用应用已缓存的 PBKDF2 主密钥，通过 HKDF 派生独立槽位、加密和签名密钥，不会为每个附件重复执行 PBKDF2。新增或变化的附件先上传，然后保存主快照。恢复后以最多两个并发下载缺少的附件。默认上限为 32 MiB − 64 KiB。过大的、本地缺少的或因提供者配额受限的附件记为省略，主快照仍会保存。省略记录属于当前设备的应用元数据。

保存和恢复时，即使本地已有附件也会检查提供者头；若附件缺失或已删除，会使上传缓存失效并使用本地字节重新上传。主快照确认后也会再次检查。无法获取的附件保持待处理，在后续恢复和页面可见时的定期检查中重试，不写入占位字节。

默认情况下，每次保存都会读取列表中的全部附件并计算哈希，以发现内容变化。如果同一 ID 的内容永不改变（例如基于内容的 ID），请设置 `immutable: true`。保存时仍会检查提供者头，但与上传记录一致的附件会跳过 `read` 和哈希计算；即使本地内容已不存在，也不会记为省略。在提供者端缺失、已删除或已变化的附件、正在回收的附件，以及没有上传记录或记录不完整的附件，仍按原方式读取并修复。如果同一 ID 可能对应不同内容，请勿设置，否则变化不会被上传。

```ts
adapter.parts = { list, read, has, write, immutable: true }
```

只有在所有已确认或已观察到的当前主快照中持续至少24小时未被引用的附件，才会成为删除候选。每个附件的 `unreferencedSince` 会持久保存，引用重新出现时重置。可通过 `partGcGraceMs` 指定非负的毫秒数来调整宽限期。宽限期和修复可缓解延迟删除的竞态，完全排除竞态需要提供者端的引用计数。删除前验证附件的确切版本，并再次确认主快照的头未改变；若已改变则推迟删除。发送删除前先清除上传缓存，将重试信息另存，因此确认丢失后仍能重新引入附件。此操作需要提供者支持 `delete`。支持 `delete-continue` 的提供者允许以删除头的下一序列重新创建槽位。

## 核心与许可

`EscrowClient.join(true)` 在没有提供者时重新取得房间成员资格。`onProvider` 也通知离开事件，监听者应读取 `providers` 判断当前状态。头的来源记录被淘汰后，无法保证所有副本均已删除，删除操作返回现有的 `error` 结果及 `transport` 代码。通信格式与适配器必需 API 保持兼容。

还公开 `EscrowClient`、`deriveEscrowKeys`、`derivePartKeys`、`deriveAutoRoom`、签名与验证、协议解析及各项限制。附件密钥可通过 `fetchLatestWithKeys`、`saveWithKeys`、`deleteWithKeys` 使用。完整符号与类型列表见 [英文 README](README.md#portable-api)。

需要 Web Crypto 支持 Ed25519、AES-GCM、PBKDF2 和 HKDF。可用时使用浏览器压缩流。确认表示接收提供者已经持久保存，副本同步遵循 mistl 的配置。不可替代的数据仍应保留独立备份。

MPL-2.0，详见 [LICENSE](LICENSE)。
