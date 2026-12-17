# MistLib のペア更新

MistLib 本体（`@tik-choco/mistlib`）と Web ラッパー（`@tik-choco/mistlib-web`）は、必ず組で更新します。ラッパーは対応する本体の版を 1 つだけ `peerDependencies` に書いているため、その組だけを候補にします。`dist-tags` で別々に最新版を選ぶと、公開時期のずれで合わない組になります。

`scripts/mistlib-pair.mjs` は Node.js、npm、git だけで動きます。作業ツリーは書き換えません。

```sh
node scripts/mistlib-pair.mjs check  --project interop
node scripts/mistlib-pair.mjs update --project interop --out "$TMPDIR/pair" --run typecheck,test,build,test:browser
node scripts/mistlib-pair.mjs try    --project interop --wrapper 0.3.1-beta.7 --engine 0.8.0-beta.6
```

| コマンド | 内容 |
| --- | --- |
| `check` | 固定した組が完全な版指定で、公開済みで、互いに合い、ロックファイルとも一致するかを調べる |
| `update` | 自動で採用してよい最新の組を選び、使い捨てのコピーで検査する。合格したときだけ `--out` に `package.json` と `package-lock.json` を書く |
| `try` | 指定した組を同じ手順で検査する。beta を人が確かめるときに使う。採用用のファイルは書かない |

`--run` には `package.json` のスクリプト名を並べます。省略すると `typecheck,test,build` です。結果の `status` は `ok`、`ready`（採用できる）、`up-to-date`（候補なし）、`rejected` のどれかで、`rejected` だけ終了コードが 1 になります。

## 候補の条件

新しいラッパーから順に調べ、次をすべて満たす最初の組を選びます。外した版は理由とともに `skipped` に残ります。

- ラッパーも本体も公開済みの安定版で、`latest` より新しくなく、非推奨でもない。
- ラッパーが本体の版を 1 つに固定している。
- どちらも今より古くならず、破壊的変更の範囲に入らない。`1.0.0` より前はマイナー番号の変更も破壊的とみなす。
- インストール時に動くスクリプトを持たない。

選んだ組は `npm ci --strict-peer-deps` で入れ、`--run` の検査をすべて通します。組以外の依存が 1 つでも動く場合は不合格です。

人が固定した beta から、同じ番号の安定版への更新（`0.3.1-beta.7` から `0.3.1`）は候補になります。

## CI

`.github/workflows/interop.yml` は、push と PR で固定中の組を検査します。手動で起動すると `update` も動き、合格した組を成果物 `mistlib-pair` に残します。権限は `contents: read` だけで、反映、PR の作成、公開はしません。採用するときは、成果物の 2 ファイルを `interop/` に置いてコミットします。

自動採用は有効にしていません。有効にするには次が必要です。

1. ワークフローを `main` に反映する。手動起動と定期実行は、既定のブランチにあるものだけが動く。
2. `on.schedule` を加える。
3. 反映の方法を決める。`develop` に直接コミットするなら、`update` とは別のジョブだけに `contents: write` を与える。検査で動かす外部のコードに書き込み権限を渡さないためである。

## ほかのリポジトリ

TC Chat のようにルートで両方を固定しているアプリでは、スクリプトをそのまま写し、`--project` を省いて使えます。TC Chat には `typecheck` がないため `--run test,build` を指定します（型検査は `build` に含まれます）。
