# 相互運用試験

npm に公開された MistAI、MistSeed、MistLib と、このリポジトリの MistVault を 1 つのページで同時に使い、互いに干渉しないことを確かめます。本体の単体テスト（ルートの `npm test`）には MistAI も MistLib も要りません。

```sh
npm ci                                   # ルート。dist/ も作られる
cd interop
npm ci --strict-peer-deps
npm run typecheck && npm test
npm run build
npx playwright install chromium          # 初回だけ
npm run test:browser
```

TypeScript、Vite、Vitest はルートの `node_modules` のものを使います。

| 試験 | 通信 | 内容 |
| --- | --- | --- |
| `npm test` | メモリー内の模擬ノード | 共有ノードの作り方 3 通り（MistAI、MistSeed、両方の組み合わせ）と終了順 6 通り。同じルームの共有、参加途中の終了、参加の失敗も含む |
| `npm run test:browser` | 実際の WASM と WebRTC | Chromium の独立したコンテキスト 3 つで、AI の応答、保管庫の保存、アプリのメッセージを同時に使い、1 つずつ終了する。最後に新しいページで保管庫を復元する |

どちらも、終了した機能のルームだけを離れること、残りの機能が送受信を続けられること、各ルームにほかの機能のメッセージが流れないことを確かめます。

ブラウザの試験はすべて 1 台のマシンで動き、シグナリングは `127.0.0.1` の中継だけを使います。別の端末、別の回線、NAT、TURN は確かめていません。

MistLib 本体と Web ラッパーの版は[ペアで更新](../docs/mistlib-pair.md)します。
