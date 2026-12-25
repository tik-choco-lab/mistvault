# 公開済みの版で保存したデータの試験

npm で公開した MistVault を使い、提供者と端末に残るデータを版ごとに固定します。普段の試験では [固定データ](../src/regressions/fixtures/legacy-data/) を開発中のコードで読み込みます。書き込み側も同時に変わると、過去のデータだけ読めなくなっても気づけません。このため、通常の CI では固定データを作り直しません。

## 確かめること

| 公開版 | 鍵・署名・復号 | 本体・添付の復元 | 端末の再開・スコープ | スキーマ移行・保存失敗 | 中断からの復旧 | 未知の形式 | 双方向の読み込み |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0.2.0 | ○ | ○ | ○ | ○ | ○ | ○ | ○ |
| 0.3.0 | ○ | ○ | ○ | ○ | ○ | ○ | ○ |
| 0.3.1 | ○ | ○ | ○ | ○ | ○ | ○ | ○ |
| 0.4.0 | ○ | ○ | ○ | ○ | ○ | ○ | ○ |
| 0.4.1 | ○ | ○ | ○ | ○ | ○ | ○ | ○ |

○ は試験の対象です。未知の形式での動作は下記の範囲に限ります。最後の列は週 1 回と手動実行時、リリース時に調べます。[過去の実測結果](legacy-data/matrix.md) と [JSON](legacy-data/results.json) に実行日時、Node.js の版、開発版のコミット、作業ツリーの変更の有無、所要時間を記録しています。保存している結果は、push 済みの `2673a01` を変更のない作業ツリーで実行したものです（全 15 件合格）。当時の `cross.mjs` は版ごとの `integrity` と全体の `ok` を記録しないため、`gate.mjs` には使えません。隔離した MISTL での結果は [mistl-legacy.json](legacy-data/mistl-legacy.json) と [MISTL の試験の結果](../e2e/mistl-recovery/README.md) にあります。

- `first` はカスタムルームに保存した第 1 世代です。日本語を含む本体と添付を保存し、アプリ側で 3 分割したファイルを復元後につなぎ直します。各スロットの平文と、つないだファイルの SHA-256 を照合します。
- `second` は本体を編集し、別の添付を一覧から外した第 2 世代です。第 1 世代からのつながり、空の端末への復元、元の端末での再開を調べます。参照を外した添付は削除の猶予期間内にあり、元の端末の保存記録に残ります。
- `scope` は架空のルーム ID で保存した共有の保管庫です。設定の版と作成者、提供者を見つけた記録、最後に確認した世代を引き継ぎます。
- `interrupted` は第 1 世代からやり直し、追加の添付を提供者が受け付けたあと、本体の `escrow_put` だけを失敗させた状態です。元の端末で保存を再開し、添付を再送せずに編集済みの本体が保存できることを確かめます。

各ファイルにはヘッド、削除記録、CID ごとの暗号文、`localStorage` の文字列、アプリの手元の本体と添付、公開版で復号した期待値を収めます。バイト列は Base64 です。既存のテストベクトル（`tc-linkai`、`Test-Room_42`）についても、公開版と開発版でスロット、署名用の公開鍵、自動ルーム名を照合します。

## 保存形式

| 対象 | 形式 | 確かめる内容 |
| --- | --- | --- |
| 本体のヘッド | `tc-escrow-head`、`v: 1` | Ed25519 署名、`seq` と親のハッシュ、CID、暗号文の大きさと SHA-256 |
| 暗号文 | AES-GCM、追加認証データは `tc-escrow/v1\|slot\|seq` | 本体は `gzip`、添付は `none` で復号 |
| 添付 | `tc-vault/part/1` | `derivePartKeys` で ID ごとに別のスロットと鍵を派生 |
| 個人設定 | `tc-vault:settings-v1`、`v: 1` | コード、保存先、設定の版 |
| 前の保管庫 | `tc-vault:previous-v1`、`tc-vault:previous:<app>:v1`、どちらも `v: 1` | 前のコードとルームと `sealed`（読み取り専用）の一覧、アプリごとの統合済みの記録。現在のコードと違えば無視する。0.4.2 以前は読まない |
| アプリの状態 | `tc-vault:app:<app>:v1`、`v: 1` | `lastSeq`、`lastHash`、未保存の編集、添付の一覧、参照を確認した世代。削除待ちの記録は任意 |
| スコープの状態 | `scopeStateKey(app, roomId)` の返すキー、`v: 1` | ルームごとの設定とアプリの状態 |
| アプリの本体 | アダプターが決める `schema` | `legacySchemas` に旧形式を指定し、`parse(value, schema)` に旧形式が渡ることを確認 |

試験では `fixture/notes/1` を読み、次の保存で `fixture/notes/2` に移します。新しいヘッドの `seq` は 1 増え、`parent` は直前のヘッドのハッシュになります。移行後も旧ヘッドと CID があれば元の本体を復号できることを確かめます。

公開版と開発版が同じ保管庫を使う間、添付の書き込みは `tc-vault/part/1`、ヘッドの `v: 1`、`comp: none` を維持します。[versions.json](../scripts/legacy-data/versions.json) に挙げた公開版はすべて未知のスキーマの添付を読み込めません。形式を変える前に、公開版を使う端末を含めた移行手順を文書に残す必要があります。

## 実行

Node.js 24 を使います。固定データの検査と回帰試験は、依存パッケージの導入後はオフラインで動きます。

```sh
npm ci && npm run build
node scripts/legacy-data/check.mjs
node --test scripts/legacy-data/*.test.mjs
npx vitest run src/regressions/legacy-data.test.ts
```

[通常の試験](../src/regressions/legacy-data.test.ts) は `npm run test` にも含まれます。`check.mjs` は固定した版の一覧、ファイルと `manifest.json` の対応、SHA-256、生成元、試験ファイルの有無を調べます。ハッシュとファイルを一緒に書き換えた場合は、差分のレビューが必要です。

[定期試験](../.github/workflows/legacy-data.yml) は、ワークフローのファイルが既定ブランチの `main` に入ると、毎週月曜 03:17 UTC に動き始めます。最初に `develop` の先端の SHA を取得し、その SHA を指定してチェックアウトします。手動起動では `ref` にブランチ名、タグ名、コミットを指定できます。既定値は `develop` です。

公開版で保存して開発版の `dist` で復元・移行し、別の保管庫では開発版で保存して公開版で復元します。逆向きは両方のアプリが読める `fixture/notes/1` を使い、添付のスキーマと復元後のバイト列も確かめます。成果物 `legacy-data-matrix-<SHA>` の `matrix.md` と `results.json` に、試験した `commit` と作業ツリーの変更の有無（`dirty`）を記録します。JSON には公開版ごとの `integrity` と全体の成否（`ok`）も入ります。

```sh
npm ci && npm run build
node scripts/legacy-data/cross.mjs --out "$TMPDIR/legacy-data"
```

## 公開前の検査

[リリース用の CI](../.github/workflows/release.yml) は `check.mjs --registry` のあとで公開候補をビルドし、相互読み込みを実行します。`gate.mjs` は `commit` が候補の `GITHUB_SHA` と一致し、`dirty` が `false` であることを確かめます。固定した全版の `integrity` が一致し、両方向の復元と移行がすべて合格したときだけ公開の処理に進めます。`--results` には結果のディレクトリか `results.json` を指定します。

**公開担当者が手動で行う検査**もあります。MISTL の開発ビルドが必要なため、GitHub の CI では [MISTL の試験](../e2e/mistl-recovery/README.md) とその結果の検査を実行しません。公開前に、候補の完全な SHA を `CANDIDATE_SHA`、開発ビルドのパスを `MISTL_BIN` に設定し、変更のない作業ツリーで次を実行します。出力先の `TMPDIR` はリポジトリの外に置きます。

```sh
git checkout --detach "$CANDIDATE_SHA"
npm ci && npm run build
node scripts/legacy-data/cross.mjs --out "$TMPDIR/legacy-data"
node e2e/mistl-recovery/run.mjs --mistl "$MISTL_BIN" \
  --scenario legacy-write,legacy-read --json "$TMPDIR/mistl.json"
node scripts/legacy-data/gate.mjs --sha "$CANDIDATE_SHA" \
  --results "$TMPDIR/legacy-data" --mistl "$TMPDIR/mistl.json"
```

`--mistl` を付けると、同じ SHA で作業ツリーに変更がなく、全版の `legacy-write` と `legacy-read` が合格し、通信先の監視でも問題がなかったことを確認します。候補の SHA が変わった場合は両方の試験をやり直します。

## 公開後の追加手順

1. 版 X が npm で公開されたら、次のコマンドで公開物の情報を確認します。例では X を `0.4.1` としています。
2. [versions.json](../scripts/legacy-data/versions.json) の `versions` に `version`、`gitHead`、`integrity`（`dist.integrity` の値）を追記します。タグのない 0.2.0 も npm の情報で特定しています。
3. その版だけを生成し、固定データの検査と回帰試験を実行します。ほかの版のデータに変更がないことを確認し、一覧、新しい JSON、`manifest.json` を一緒にコミットします。上の表にも版を追加します。

```sh
X=0.4.1
npm view "@tik-choco/mistvault@$X" version gitHead dist.integrity --json
# versions.json に追記したあと
node scripts/legacy-data/generate.mjs --version "$X"
node scripts/legacy-data/check.mjs --registry
npx vitest run src/regressions/legacy-data.test.ts
```

[リリース時の検査](../.github/workflows/release.yml) では `npm test` のあとに `--registry` を付けて実行します。npm の安定版に漏れがあるか、固定した版の完全性情報が npm と異なると、次の公開に進めません。プレリリース（`0.0.0-stage` を含む）は対象外です。安定版を例外とする場合は `excluded` に `version` と理由を示す `reason` を記録します。

## 手動での再現

生成には Node.js、npm、tar を使います。版ごとに一時ディレクトリを作り、`npm pack` で取り出したファイルの SHA-512 を照合してから展開し、その中の `dist/index.js` を読み込みます。作業場所は `$TMPDIR`、または `--work` で指定したディレクトリです。コード、ルーム名、文書、添付はすべて架空のものです。乱数と時刻は生成用プロセス内で固定しています。実際の保管庫には使えません。

```sh
# 全版を一時ディレクトリで作り直し、ファイル単位で比較する
node scripts/legacy-data/generate.mjs --check
# 1 版だけ比較する
node scripts/legacy-data/generate.mjs --version 0.2.0 --check --work "$TMPDIR/legacy-check"
# 初回に全版を生成する。既存の固定データも書き換える
node scripts/legacy-data/generate.mjs
```

各ファイルの `generator` に、公開物の情報と tarball の SHA-1、生成スクリプトと共通処理の SHA-256、Node.js の版、固定日時、1 版分の再現コマンドを記録します。今回の生成には Node.js v24.23.0 を使いました。`--check` は Node.js の版とスクリプトのハッシュの違いを警告として表示し、それ以外のバイトがすべて一致するかを調べます。v24.22.3 と v24.23.0 で同じバイト列になることを確かめています。

## 分かったことと試験の範囲

- 対応していない本体のスキーマでは `Unsupported vault schema` になり、手元の本体も提供者の保存内容も変わりません。ヘッドの `v: 2` は応答として採用されず、時間切れになります。手元にない未知の形式の添付は未取得のまま残り、代替のバイト列は書き込みません。
- 提供者に未知の形式の添付（例: `tc-vault/part/2`）があると、手元に古いバイト列を持つ端末の保存は `Unsupported part schema` で止まり、その添付も本体も書き換えません。以前は署名の確認だけで `tc-vault/part/1` として上書きしていたため、この試験を加えたときに修正しました。新しい形式の添付を作る版が出た場合、古い版の端末ではその保管庫への保存ができなくなります。
- 個人設定、アプリの状態、スコープの状態で、JSON オブジェクトに `v` があり、値が数値の `1` 以外なら、元の文字列をそのまま残します。コードや保存先の変更でほかのアプリの状態を初期化するときも同じです。壊れた JSON、`v` がない記録、不正な `v: 1` の記録は従来どおり初期化できます。
- 個人設定が未知の形式なら個人の保管庫はオフになり、設定変更、コードの取り込み、オン・オフの操作は受け付けません。アプリやスコープの状態が未知の形式なら、初期値から始め、復元や保存を続けられます。元の記録がある間、そのアプリやスコープの状態はメモリー上だけにあり、次の起動に引き継げず、タブ間でも共有できません。
- アプリの状態を初期値から始めると、起動直後の復元までは提供者に書き込みませんが、未保存の印が付きます。次の保存で本体の `seq` が 1 進み、手元にあった添付も送り直すことがあります。試験では本体と添付の内容が変わらないことを確かめています。
- 本体の暗号文を送る前の失敗では、提供者のデータはすべて元のままです。暗号文を送ったあとで容量制限によりヘッドが拒否されると、参照されない暗号文が 1 件増えます。元のヘッドと暗号文は残り、端末には未保存の印が残ります。
- 提供者と端末のストレージはメモリー上にあります。実際の提供者での複製、障害や保持期間の影響は、この試験では確認できません。プロセスを停止して復旧を調べる手順は [MISTL 障害復旧の試験](../e2e/mistl-recovery/README.md) にあります。
