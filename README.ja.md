# mistvault

TypeScript アプリ向けの分散保管庫ライブラリーです。ブラウザー内で暗号化し、mistl の `tc-escrow v1` プロトコルで保存します。コアに実行時依存はなく、任意の設定 UI はフレームワークに依存しない Web Components で提供し、Preact 10 用のラッパーも利用できます。

[English / API 一覧](README.md) · [中文](README.zh.md)

## 導入

```sh
npm install @tik-choco/mistvault
```

`dist/` は Git 管理対象外です。開発時は `npm install`、`npm run build`、`npm test` を実行してください。

アプリのテストでは `import { MemoryProvider, memoryStorage } from '@tik-choco/mistvault/testing'` でインメモリーの通信とストレージを利用できます。Vitest が必要です。

```ts
import { createVault, createMistVaultTransport } from '@tik-choco/mistvault'

const vault = createVault({
  adapter,
  transport: () => createMistVaultTransport({ createNode, storageAdd, storageGet }),
})
```

`adapter` には固定の `app` ID、バージョン付き `schema` と、アプリのストアを操作する `snapshot`、`parse`、`merge`、`apply`、`subscribe` を実装します。`parse` はリモート JSON を検証し、不正なら例外を投げます。`merge` は両側の新しいレコードと削除情報を保持する、決定的で冪等な関数にしてください。同一更新時刻の衝突にも一定の規則を使います。削除情報はオフライン端末が戻れる期間、例えば 90 日間保持します。`apply` は結果を保存して画面を更新します。呼び出しが同期的に発生させた通知だけを抑制し、非同期処理中の編集は未保存として保持します。各レコードの書き込み直前にスナップショット時のリビジョンと比較し、変化したレコードはスキップしてください。比較と書き込みは同一の同期処理または IndexedDB の readwrite トランザクションで行い、ローカルの削除情報を保持します。コントローラーも適用前の編集を検知してマージを再試行し、適用後の状態を確認します。

コードで接続する保管庫と項目別の保管庫はどちらも、現在の `adapter.schema` と、任意の `adapter.legacySchemas` に列挙されたバージョンを復元できます。`parse(value, schema)` の第 2 引数にはチェックポイントのスキーマが渡されるので、バージョンごとに検証し、現在のデータ形式に変換できます。未対応のスキーマはパース前に拒否します。旧バージョンを復元すると保存が予約され、保存には常に現在のスキーマを使います。

API キー、サービス設定、トークン、ID の秘密鍵、保管庫コード、再生成可能なキャッシュはスナップショットに含めないでください。

`createNode` は呼び出しごとに、アプリの既存の共有ノードスコープから新しい専用ハンドルを返す関数です。トランスポートはルームごとに一つのハンドルを作成し、`leaveRoom(room)` で解放します。ルーム引数のないイベントはそのハンドルのルームに属し、他ルームが明示されたイベントは無視します。ノードは有効化後に初めて作成されます。`storageAdd` / `storageGet` に既存のストレージ関数を渡します。送信は信頼性付き配信 `0`、制御メッセージは最大 16 KiB、参加前キューは最大 64 件です。既定のイベント番号は `raw: 0`、`peerConnected: 2`、`peerDisconnected: 3` で、`events` で変更できます。同じ `storageGet` 関数を使うハンドル間では CID ごとの同時取得を共有します。ノード ID の再利用で古い接続が残った場合など、接続したまま応答しないプロバイダーは後回しにし、読み取りは別のプロバイダーで再試行します。2 回続けてタイムアウトしたプロバイダーは外し、保管庫はルームに参加し直します。

## 設定パネル

```tsx
import { VaultPanel } from '@tik-choco/mistvault/preact'
import '@tik-choco/mistvault/ui.css'

<VaultPanel controller={vault} locale="ja" appName="ノート" />
```

有効化とコード読み込み、アプリ別の切り替え、状態、保存・復元、ルーム設定、コードの表示・コピー、別端末用リンク、確認付きコード読み込み、添付件数を表示します。独自 UI には `useVault(vault)` を使えます。英語、日本語、簡体字、繁体字に対応し、省略時はブラウザーの言語を使います。未対応言語は英語になります。

パネルの表示前に端末用リンクを読み取った場合は、非公開に保持したコードを `pendingCode` に渡せます。確認後またはキャンセル後に `onPendingHandled(result)` が `"imported"` または `"cancelled"` を受け取るので、その中で `pendingCode` をクリアしてください。不正なコードを閉じた場合も `"cancelled"` になります。無効時にコードを読み込むと、確認後に自動モードで有効になります。

配色は `--mv-fg`、`--mv-muted`、`--mv-border`、`--mv-accent`、`--mv-bg` で調整できます。狭い画面で折り返し、システムのライト・ダーク設定に従います。

## Web Components

`@tik-choco/mistvault/elements` を読み込むと、フレームワーク不要の `<mistvault-panel>` と `<mistvault-scope-panel>` が登録されます。どちらもライト DOM を使います。`./preact` のパネルはこれらの薄いラッパーです。`./elements.css` と `./ui.css` は同じスタイルを提供します。

0.3.0 から、`VaultPanel` と `ScopeVaultPanel` の Preact の props とコールバックはそのままですが、ルート要素は `<section>` からそれぞれ `<mistvault-panel>` と `<mistvault-scope-panel>` のホスト要素に変わります。`.mv-panel` の section はホスト内のライト DOM に配置されます。従来のルート要素に依存する直接子セレクター、レイアウト指定、DOM の検索処理は調整してください。

パネルはクライアント側で描画され、サーバーサイドレンダリング（SSR）では内部のコントロールは生成されません。ネイティブの `HTMLElement` と `customElements` が利用可能なブラウザーで読み込み、マウントしてください。DOM のない環境でも `./elements` や `./preact` の読み込み自体は可能ですが、読み込み時にネイティブの `HTMLElement` がなければ要素クラスは代替の基底クラスを使うため、その後 DOM を導入して `defineMistvaultElements()` を呼んでも同じモジュール実行環境では登録できません。別のブラウザー実行環境を使うか、DOM が利用可能になるまで UI の読み込みを遅らせてください。

通常の HTML（パッケージの `dist/` を `/vendor/mistvault/` で配信する場合）:

```html
<link rel="stylesheet" href="/vendor/mistvault/preact/ui.css">
<mistvault-panel id="settings" locale="ja" app-name="ノート"></mistvault-panel>
<script type="module">
  import '/vendor/mistvault/elements/index.js'
  import { vault } from './vault.js'
  document.querySelector('#settings').controller = vault
</script>
```

React（アプリのコントローラーを `vault` として渡す JSX の例）:

```jsx
import { useLayoutEffect, useRef } from 'react'
import '@tik-choco/mistvault/elements'
import '@tik-choco/mistvault/elements.css'

function Settings({ vault }) {
  const ref = useRef(null)
  useLayoutEffect(() => { ref.current.controller = vault }, [vault])
  return <mistvault-panel ref={ref} locale="ja" app-name="ノート" />
}
```

`controller`、`extraRooms`、`pendingCode` は属性ではなく JavaScript のプロパティで指定します。`locale` と `appName` は文字列属性 `locale`、`app-name` でも指定できます。バブリングする `mistvault-pending-handled` イベントの `detail` は `"imported"` または `"cancelled"` です。リスナー内で `pendingCode` をクリアしてください。`<mistvault-scope-panel>` には `vault` プロパティと任意の `locale` を指定します。Vue では `:controller.prop="vault"` のようにプロパティをバインドできます。

共通テーマ変数 `--mist-fg`、`--mist-bg`、`--mist-muted`、`--mist-border`、`--mist-accent`、`--mist-error` に対応し、個別の `--mv-*` が優先されます。

### 別のコンテキストからの操作

Chrome MV3 のオフスクリーンドキュメントなど、別のコンテキストで動作する保管庫も操作できます。`<mistvault-panel>` と Preact の `VaultPanel` は、ローカルの `VaultController` と非同期プロキシの両方に対応する `VaultPanelController` を受け取ります。`VaultChannel` は操作を許可された信頼できるアプリ内のコンテキスト間でのみ使用してください。

拡張機能内で接続済みの `chrome.runtime.Port` を両側で使用する例です。オフスクリーン側の `vault` と設定ページの `<mistvault-panel>` 要素 `panel` は作成済みとします。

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

// オフスクリーンドキュメント側
const stop = exposeVaultController(vault, portChannel(port))
port.onDisconnect.addListener(stop)

// 設定ページ側
const controller = connectVaultController(portChannel(port))
panel.controller = controller
port.onDisconnect.addListener(() => controller.dispose())
```

Preact では代わりに `<VaultPanel controller={controller} />` を使用します。`connectVaultController(channel, { timeoutMs })` の RPC タイムアウトは既定で 10 秒です。`exposeVaultController` の戻り値は購読を解除しますが、ローカルの保管庫は終了しません。プロキシが不要になったら `dispose()` を呼びます。最初の状態を受信するまでパネルは読み込み中の表示になります。状態には保管庫コードを含めず、表示・コピー・端末用リンクの操作時だけ `revealCode()` で取得します。表示したコードは既定で 30 秒後に隠れます。`revealTimeoutMs` プロパティまたは Preact の prop、`reveal-timeout-ms` 属性でミリ秒単位の変更ができます。

## コードとルーム

初期状態は無効です。有効にすると 128 ビットのランダムな保管庫コードを生成し、自動モードになります。同一オリジンのアプリは `tc-vault:settings-v1` を共有し、他のタブの変更にも追従します。アプリ別の進行状況は `tc-vault:app:<app>:v1` に保存します。別のコードに切り替えると、各アプリのシーケンス、ハッシュ、添付情報をリセットします。アプリのローカルデータと有効・無効の設定は残ります。

自動モードのルームは `deriveAutoRoom('tc-vault', code)` で決まり、すべてのアプリで一つを共有します。表示されたルームを mistl の「ストレージ → 分散保管庫」に追加するか、次を実行します。

```sh
mistl escrow rooms add <room>
```

コードを知る人は保管庫を読み書きできます。コードは秘密として保管してください。端末用リンクではコードを URL フラグメントに入れます。パネルはマウント時にフラグメントを削除し、明示的な確認後に読み込みます。設定画面を遅れて表示するアプリでは、起動時に `consumeVaultLink()` を呼び、戻り値を非公開の状態に保持して `pendingCode` に渡すか、独自の確認操作後に `importCode` へ渡してください。リンクの消費だけでは読み込みません。

### コードを替える

コードを替えてから一度も開いていないアプリのデータは、前のコードの保管庫に残っています。新しいコードを読み込むときに、前の保管庫を渡してください。

```ts
vault.importCode(newCode, { previous: [{ code: oldCode }] })
```

`room` は省略でき、省略時はそのコードの自動ルームを使います。前の保管庫がカスタムルームにあった場合は指定してください。各アプリは、渡された保管庫をそれぞれ 1 回だけ読み、書き込まずに `adapter.merge` で統合します。手元にない添付も取り込みます。空と判断するのは、そのルームのプロバイダーが「データがない」と答えたときだけです。プロバイダーがいない、応答がない、中身を読めない場合は、状態が `error` になって再試行し、**確認できるまで新しい保管庫には保存しません**。残りの件数は `getView().previousPending` に入ります。値がある間は、データが空である、または揃っていると表示しないでください。

root に `moved` を送るときは、`getView().moved ?? []` と `subscribe` で受け取る同じ欄を使います。各要素は移動元の `{ room, slot }` です。新しい保管庫が本体の保存を受領すると本体が加わり、添付は同じ内容の保存も確認できたものだけが加わります。空の slot は含みません。容量不足で見送った添付は再試行が成功すると加わります。保存先と前の保管庫の一覧が同じなら、ストレージから再起動後も取得できます。同じ組が繰り返し届くため、アプリ側で重複を扱ってください。

一覧は 32 件までで、渡すたびに置き換わります。同一オリジンの全アプリが `tc-vault:previous-v1` で共有し、アプリごとの進み具合は `tc-vault:previous:<app>:v1` に保存します。どちらにも保管庫コードが含まれます。現在のコードと一覧で `importCode` を呼ぶと一覧だけを更新でき、`previous: []` を渡すと、もう届かない保管庫の確認をやめます。不正な一覧では `false` を返し、何も変えません。

外した端末は前のコードを知っているため、正しい署名の内容を後から作れます。そのような保管庫には `sealed: true` を付け、`createVault` に `checkHeads` を渡してください。root の端末など、信頼できる記録が固定した head と照合します。

```ts
const vault = createVault({ adapter, transport,
  // [{ slot, head }] を返す。head は署名を含む head のハッシュ。記録に無ければ null
  checkHeads: (room, slots) => askRoot(room, slots) })
vault.importCode(newCode, { previous: [{ code: oldCode, sealed: true }] })
```

`askRoot` は、認証済みの通信路で問い合わせるアプリ側の処理です。答えた相手が本物かどうかを mistvault は確かめません。本体も添付も、head のハッシュが一致した内容だけを統合します。`null` なら、プロバイダーの応答にかかわらず空と確定します。返事に slot が含まれない、20 秒以内に返事がない、Promise が失敗した、`checkHeads` がない、期待する head をどのプロバイダーも持っていない場合は、どれも未確認のまま残ります。その間は保存を止め、1 分ごとに再試行します。root の端末につながったときなど、すぐに再試行するには `restoreNow()` を呼びます。`checkHeads` に渡す slot は 1 回に 1〜64 個で、添付の確認のためにもう一度呼ぶことがあります。

## 操作と同期

進行状況と添付キャッシュはコードと実際のルームの組み合わせに属し、どちらかが変わるとリセットします。参加失敗やプロバイダー消失時は、既定では画面が表示中なら 5 秒から最大 60 秒まで待ち時間を倍増して再参加します。online イベントでも再試行します。他のタブの編集も共有の未保存フラグと編集世代に記録し、書き込みタブは保存前と定期確認で読み取ります。保存後は、そのスナップショット以降に編集がない場合だけ未保存フラグを解除します。

- `getView()` / `subscribe(cb)`：状態、エラー、時刻、シーケンス、添付件数を取得・購読します。
- `enable()` / `disable()`：全体を自動モードまたは無効にします。
- `setAppEnabled(on)`：このアプリの参加だけを切り替えます。
- `configure(mode, room?)`：`auto` / `custom` / `off` を指定します。不正なルームなら `false` を返します。
- `importCode(code, { previous? })` / `revealCode()`：確認済みコードへの切り替え（[前の保管庫](#コードを替える)の統合も可）、現在のコードの取得です。不正な読み込みは `false` になります。
- `saveNow()` / `restoreNow()`：未保存データを送るか、リモートを取得してマージします。
- `dispose()`：タイマー、購読、ロック、通信を終了します。

無効時はノードを作成しません。起動時は最大 20 秒プロバイダーを探し、見つからなくても待ち受けを続けます。最初の復元試行が成功するまでは保存しません。変更から 8 秒間静かになるか、最初の変更から最大 60 秒で保存します。画面が非表示になると可能な範囲で保存します。競合時は取得・マージして最大 3 回保存を試し、失敗は状態に表示して 60 秒後や次の変更で再試行します。

添付と本体の保存要求は 1 件ずつ送ります。プロバイダーが `busy` を返したときは、同じ内容を 250 ms、500 ms、以後 1 秒の間隔で送り直します。約 1 分続いた場合だけ失敗として扱います。順番待ちと `busy` の待ち時間は、1 件 45 秒の制限に含めません。`EscrowClient` に `timeoutMs` を渡した保存では、待ち時間も含めた全体の上限になります。

`navigator.locks` があればアプリごとに一つのタブが書き込みます。他のタブは保存通知と、既定では表示中の 60 秒間隔の確認で復元します。ロックの引き継ぎ時も先に復元します。ロック非対応環境ではプロトコルの比較交換とマージで競合を処理します。終了時の保存は完了を保証できないため、アプリ自体のローカル永続化は必要です。localStorage が使用できなくても実行中の設定は保持しますが、再起動後の保持やタブ間共有はできません。

`createVault`、`createScopeVault`、`createScopeVaultManager` のオプション（`VaultOptions`、`ScopeVaultOptions`、`ScopeVaultManagerOptions`）に `poll?: { intervalMs?: number; whenHidden?: boolean }` を指定できます。既定では画面が表示中のときだけ 60000 ミリ秒間隔で確認します。正の有限値が 1000 ミリ秒未満の場合は 1000 に補正し、不正な値は 60000 に戻します。Chrome MV3 のオフスクリーンドキュメントなどでは `poll: { whenHidden: true }` を指定すると、非表示中も定期確認と再接続を続けます。

`notify` 機能を持つプロバイダーは、スロットが変わると署名のない合図 `escrow_changed` も送ります。表示中の端末（`whenHidden` 指定時は非表示中も）はすぐに head を取得し、通常どおり署名を検証します。確認は 1 秒に 1 回までです。非表示の画面は、表示に戻ったときに確認します。合図は失われることがあるため定期確認は続け、合図を送らないプロバイダーとは従来どおり定期確認で同期します。メモリ上の模擬プロバイダーでは、別の端末への反映は保存から 6 ミリ秒、編集から 8.0 秒で、ほぼすべてが保存までの待ち時間でした（2026-12-25 測定、通信時間は含まない）。

## スコープ別の保管庫

フォルダーや帳簿ごとに保管庫を作成できます。項目ごとに 128 ビット以上のランダムなルーム ID を生成してください。参加者はこの ID でリアルタイムルームに参加し、本体と添付ファイルの鍵を派生します。ID を知る人はその項目の保管庫を読み書きできます。mistl のエスクローには、パネルに表示される別のルームを登録します。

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

項目の追加・削除時は最新の全スコープを `manager.sync` に渡します。同じローカルストアを使う間は同じアダプターを渡してください。マネージャーは実際の mistl ルームにつき一つの通信接続を共有し、最後のスコープが離れると解放します。`manager.get(roomId)` で保管庫を取得し、`manager.rooms()` で有効なルーム名の一覧を取得します。`manager.subscribe(cb)` は項目やルームの変更を通知します。購読を終えるときは返された解除関数を、アプリ終了時は `manager.dispose()` を呼びます。

単独の項目には `createScopeVault({ app, roomId, adapter, transport, nodeId, isWriter?, defaultConfig?, storage?, now?, partGcGraceMs? })` を使います。`transport` はインスタンスまたはファクトリーです。本体は `deriveEscrowKeys(app, roomId)`、添付は `derivePartKeys(app, roomId, part)` を使い、ローカルの保存キーとブラウザーのロック名にはハッシュを使います。

`configure(mode, room?)` で現在の既定値を明示的に選ぶか、モードやルームを変更すると、リビジョンが進みます。保存先が変わるとシーケンス、ハッシュ、添付情報をリセットします。`onConfig(cb)` で明示的に指定した設定と採用した共有設定を配信します。参加時は `getView().config` の `by` が空でない場合にだけ送信します。個人ルームの導出中も完了後も、ローカルの既定値の `by` は空です。受信した設定を `receiveConfig(cfg, from)` に渡すと、採用時に `true` を返します。最初の共有設定を採用した後はリビジョンが大きい方、同値なら作成者のノード ID が辞書順で後の方を優先します。`getView()` と `subscribe(cb)` で設定、ルーム、状態、時刻、添付件数、`providerSeen` を取得できます。

自動モードは `deriveAutoRoom(app, roomId)`、カスタムモードは指定されたルームを使用し、無効時は通信を停止します。既定の `defaultScopeConfig(storage?)` は、個人保管庫が有効ならその mistl ルームを使うカスタム設定、無効なら自動設定を返す非同期関数です。`defaultConfig` には設定または Promise を返す関数を指定できます。保存済みの設定と共有設定が優先されます。招待用の `scopeInviteParam(cfg)` は自動なら `'auto'`（参加者側の既定値が異なり得るため常に明示）、無効なら `'off'`、カスタムなら `c:<ルーム名>` を返します（`auto`・`off` という名前のルームと区別するため。接頭辞なしのルーム名も受け付けます）。`parseScopeInviteParam(value)` は対応する設定を返し、未指定または不正な値は `null` になります。

初回の復元後に保存を開始します。カスタムモード、またはプロバイダーを検出したことがあるスコープでは、起動時に最大 20 秒間待ちます。初回の自動モードではバックグラウンドで探索を続けます。アダプターからの変更通知または `changed()` で保存を予約し、8 秒間の無操作または最大 60 秒で保存します。`isWriter()` が偽の間は未保存の編集を保持し、書き込み可能になった後に保存します。省略時は書き込み可能です。`saveNow()` は即時保存、`restoreNow()` は復元とマージ、`dispose()` は即座に戻ります。スコープの終了・削除時に未保存の編集があれば、書き込み担当がバックグラウンドで最後の保存を試み、完了時または 10 秒後に接続を解放します。

項目をローカルで新規作成または移行したときは、`onConfig` を登録してから `await vault.materializeDefault()` を呼びます。ローカルの既定値の解決を待ち、明示的な設定として保存・配信できた場合は `true` を返します。明示または採用済みの設定がある場合や、保管庫が破棄されている場合は `false` を返します。共有停止でルーム ID を変更する場合は、変更前の項目のモードとカスタムルームを `configure` で引き継ぎます。招待やルーム ID から参加する場合は、作成者の設定を採用するか、招待の `mistl` 設定を使います。

項目別の設定・状態・ルームのコピー・保存・復元には `@tik-choco/mistvault/preact` の `<ScopeVaultPanel vault={vault} />` を使います。個人用の `VaultPanel` に `extraRooms={manager.rooms()}` を渡すと、追加のルームを一覧表示し、一括コピーできます。両パネルは同じスタイルシートと `locale` を使います。

## 添付ファイル

`adapter.parts` に `list(state)`、`read(id)`、`has(id)`、`write(id, bytes)`、任意の `maxBytes` と `immutable` を指定します。ID は `[A-Za-z0-9_.:-]{1,128}`、サイズは非圧縮の実サイズです。`f:` と SHA-256 のような内容に基づく ID を推奨します。

アプリの PBKDF2 マスターを再利用して、添付ごとに別の暗号化・署名・スロット鍵を派生します。新規・変更済み添付を先にアップロードし、続いて本体を保存します。復元後に不足する添付を最大 2 件ずつ取得します。既定上限は 32 MiB − 64 KiB です。大きすぎるファイル、ローカルにないファイル、プロバイダーの容量制限で保存できないファイルは省略として記録し、本体の保存を続けます。省略情報は端末のアプリごとに保持します。

保存・復元時にはローカルに添付があってもプロバイダーのヘッドを確認し、不在・削除済みならアップロード済みキャッシュを無効化してローカルのバイト列から修復します。本体の保存確認後にも再確認します。取得できない添付は保留のまま後続の復元や表示中の定期確認で再試行し、代替のバイト列は書き込みません。

既定では、内容の変更を見つけるため、保存のたびに一覧の全添付を読み込んでハッシュを計算します。内容に基づく ID のように、同じ ID の内容が決して変わらない場合は `immutable: true` を指定してください。保存時のヘッドの確認は続けますが、アップロード済みの記録と一致する添付は `read` とハッシュ計算を省きます。この場合、ローカルに中身がなくても省略扱いにはなりません。プロバイダーで不在・削除済み・変更済みの添付、回収中の添付、アップロードの記録がないか不完全な添付は、従来どおり読み込んで修復します。同じ ID で内容を変えることがあるアプリでは、変更がアップロードされなくなるため指定しないでください。

```ts
adapter.parts = { list, read, has, write, immutable: true }
```

確認済み・観測済みの現在の本体で、少なくとも24時間参照されていない添付だけが削除候補になります。添付ごとの `unreferencedSince` を保存し、参照が戻るとリセットします。`partGcGraceMs` に0以上のミリ秒数を指定して猶予期間を変更できます。猶予と修復は遅延削除の競合を軽減しますが、完全に防ぐにはプロバイダー側の参照カウントが必要です。削除直前には添付の世代と、本体の確認済みヘッドが今も最新であることを確認します。本体が変わっていれば削除を延期します。送信前にアップロード済みキャッシュから除外し、削除再試行用の記録を別に保持するため、削除確認を受信できなくても再導入できます。プロバイダーの `delete` 機能が必要です。`delete-continue` 対応なら削除済みヘッドの次のシーケンスで再作成できます。

## コアとライセンス

`EscrowClient.join(true)` はプロバイダー不在時に参加を取得し直します。`onProvider` は切断時にも通知するため、`providers` で現在の可用性を確認してください。保持していた保存先情報が失われたヘッドの削除は、全コピーの削除を保証できないため既存の `error` 結果と `transport` コードを返します。通信形式とアダプターの必須 API は変わりません。

`EscrowClient`、`deriveEscrowKeys`、`derivePartKeys`、`deriveAutoRoom`、ヘッドの署名・検証、プロトコルの解析、制限値も公開しています。添付鍵には `fetchLatestWithKeys` / `saveWithKeys` / `deleteWithKeys` を使えます。完全な API 一覧と型は [英語 README](README.md#portable-api) を参照してください。

Web Crypto の Ed25519、AES-GCM、PBKDF2、HKDF が必要です。利用可能ならブラウザーの圧縮ストリームを使います。保存確認は受信プロバイダーへの永続化を示し、複製は mistl の設定に従います。重要なデータには独立したバックアップも保管してください。

MPL-2.0。[LICENSE](LICENSE) を参照してください。
