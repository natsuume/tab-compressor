# tab-compressor

タブ単位でコンプレッサーを適用する Chrome 拡張。YouTube 配信動画などで配信者の絶叫が過剰に大きい場合、上限を抑えて視聴しやすくする。

## 特徴

- **タブ単位**: 視聴中のタブだけに DynamicsCompressor を挿入。他タブ・他アプリの音量には影響しない
- **複数タブ同時 ON 対応**: 同時に複数タブでコンプレッサーを有効化できる
- **ページ遷移を跨いで維持**: 同一タブ内で別ページへ遷移 (SPA 遷移・リロード・通常のリンク遷移) しても ON のまま維持される。キャプチャが失われて再取得もできない場合のみ自動で OFF になり、ツールバーバッジ「OFF」で通知する
- **リアルタイム可視化**: 入力/出力/リダクションの各レベルメーター＋入出力カーブグラフ
- **自動 Makeup**: ON にすると、入力と出力の音量が一致するように Makeup をリアルタイムに自動調整する。手動の Makeup スライダーは、入出力一致を 0 dB としたオフセットとして加算される。時間平均したゲイン低減量に追従するため、短い絶叫に対する抑圧はそのまま残る。ON / OFF はタブごと・プリセットごとに保存する
- **セーフティリミッター**: コンプレッサーが ON のタブでは経路の末尾に -3 dBFS のリミッターを常設し、Makeup やミキサーで持ち上げた音のクリップを抑える
- **ミキサー**: コンプレッサーが ON のタブ同士の音量バランスを揃える。タブごとのオフセットは自動追従の補正に加算され、自動追従が OFF のときは単純なタブ別ボリュームになる。各タブの手動 Makeup は、自動追従が ON でもオフセットとして残る。自動追従とリセットの ON / OFF は全タブ共通で `chrome.storage.local` に保存し、オフセットはタブごとに保持する (タブを閉じると破棄)
  - 自動追従: ON にすると、音が出ているタブの音量の中央値に各タブの音量を自動で寄せる。普段は 5 秒の時定数でゆっくり追従する。動画の切り替えなどで音量が大きく変わったとき (コンプレッサーを通る前の入力か、通った後の音量で約 7 dB 以上) は、大きくなる方向なら 2 秒程度で追いつく。小さくなる方向は、数秒の静かな区間で音量を持ち上げすぎないよう 3 秒保留してから追従し、5 秒程度で追いつく。この秒数は、YouTube の動画の音声でタブの音量を 10 dB 変え、自動補正が変化量の 90% に届くまでの時間を試算したときの中央値
  - 別ページへの移動でのリセット: 「別ページへ移動したらオフセットと自動補正をリセットする」を ON にすると、コンプレッサーが ON のタブが別のページへ移動したときに、そのタブのオフセットを 0 dB に戻し、自動補正を計測し直す (YouTube で別の動画へ移動したときなど。同じページの再読み込みではリセットしない)
- **プリセット**: 組み込みの「静音」に加え、現在の設定を My Presets として保存できる
- **自動有効化**: 設定を ON にすると、まだ操作していないタブで popup を開いた時点で、選んだプリセット (組み込み / My Presets) でコンプレッサーが ON になる。設定を ON にしたときに popup を開いているタブも、未操作ならその場で ON になる。一度 OFF にしたタブには適用しない。設定は `chrome.storage.local` に保存し、ブラウザを再起動しても保持する
- **タブ単位の設定永続化**: `chrome.storage.session` により、ブラウザセッション中のみ保持（タブを閉じると破棄）

## 技術スタック

- React 19 + TypeScript (strict)
- Vite 8 + `@crxjs/vite-plugin` + `@vitejs/plugin-react-swc`
- ESLint 9 Flat Config (`typescript-eslint` strict + `@stylistic`)
- Vitest (`src/shared/` の純粋関数の単体テスト)
- Manifest V3 / Offscreen Document / `chrome.tabCapture`

## 開発

```bash
pnpm install
pnpm dev            # vite dev + HMR
pnpm typecheck      # tsc --noEmit
pnpm lint           # eslint
pnpm test           # vitest run (単体テスト)
pnpm build          # 本番ビルド → dist/
```

### 拡張を Chrome に読み込む

1. `pnpm build` で `dist/` を生成
2. `chrome://extensions` を開き、右上の「デベロッパーモード」を ON
3. 「パッケージ化されていない拡張機能を読み込む」→ `dist/` を選択
4. YouTube 配信タブを開き、ツールバーの拡張アイコンから Popup を起動

## アーキテクチャ

```
┌──────────┐  sendMessage   ┌────────────────┐  sendMessage   ┌──────────────┐
│  Popup   │ ─────────────▶ │ Service Worker │ ─────────────▶ │   Offscreen  │
│ (React)  │ ◀───────────── │  (background)  │                │ (AudioGraph) │
└──────────┘ storage.session └────────────────┘  getMediaStream└──────────────┘
       ▲                                                              │
       │              BroadcastChannel (30Hz meters)                  │
       └──────────────────────────────────────────────────────────────┘
```

- **Service Worker**: `chrome.tabCapture.getMediaStreamId({ targetTabId })` で streamId を発行し Offscreen に引き渡す
- **Offscreen Document**: `getUserMedia` で MediaStream を取得し、ON のタブでは `source → inputAnalyser → compressor → compressorOutputAnalyser → makeupGain → autoMakeupGain → mixerGain → limiter → limiterCompensationGain → outputAnalyser → destination` を構築。30Hz の処理ループで、各タブの自動 Makeup と全タブ分のミキサーの更新、メーター配信を行う
- **Popup**: `chrome.storage.session` を真実の情報源として購読・更新。メーターは `BroadcastChannel` 経由で受信

## ディレクトリ構成

```
src/
├── background/   # Service Worker：メッセージハブ、Offscreen 管理、tabs ライフサイクル
├── offscreen/    # AudioGraph：tabId ごとの source/compressor/mixer/limiter/analyser、自動 Makeup・ミキサーの更新とメーター配信を行う処理ループ
├── popup/        # React UI：トグル、プリセット、スライダー、グラフ、メーター、ミキサー
└── shared/       # 型定義、デフォルト値、プリセット、純粋関数（圧縮カーブ・dB変換・自動 Makeup の制御則・ミキサーの制御則・リミッター設定）
```

## 制限事項

- Chrome 116 以降が必要（Service Worker で `chrome.tabCapture.getMediaStreamId()` を呼び、得た ID を Offscreen Document の `getUserMedia()` で使う構成が、Chrome 116 以降で使えるため）
- `chrome.storage.session` を使用するため、ブラウザ再起動で設定は破棄される（仕様）
- アイコン画像は未同梱。必要に応じて `public/icons/` に配置し、`manifest.config.ts` の `icons` を復活させてください
- 別オリジンのページへ遷移した後にキャプチャが失われた場合は、activeTab の付与が切れているため自動復旧できず OFF に戻る (popup から再度 ON にする)
- 自動有効化では、タブを開いただけでは ON にならない。`chrome.tabCapture` はユーザーが拡張を呼び出した (アイコンのクリック等) タブでしか使えないため、各タブで 1 回 popup を開く必要がある
- ミキサーの対象はコンプレッサーが ON のタブだけ。OFF のタブは popup を閉じるとキャプチャを解放するため、音量を揃えられない
- ミキサーの一覧のタブ名は、そのタブで popup を開いた時点のもの。その後にページを遷移しても、そのタブで popup を開き直すまで更新されない
- シークレット ウィンドウのタブはタイトルを記録しない。ミキサーの一覧では「タブ」と ID だけで表示される
- ミキサーの「別ページへ移動したらオフセットと自動補正をリセットする」は、`#` 以降を除いた URL が変わったかで別ページへの移動を判定する。URL を変えずに再生内容を差し替えるページでは検知できない。`history.pushState` によるページ内の移動も検知するため `webNavigation` 権限を使っており、この権限には「閲覧履歴の読み取り」の権限警告が付く
- ミキサーの自動追従は、音量の細かな変動が大きいコンテンツでは、音量が変わったと誤って判定して速く追従することがあり、その間はゲインの揺れが大きくなる
- 3 秒を超えて続く静かな区間の後に元の音量へ戻ると、ミキサーの自動補正が追いつくまでの数秒間 (自動 Makeup が ON のタブでは 10 秒程度) は音量が大きすぎる。無音に近い深い静かな区間では、2.9 秒程度で終わった場合にも同じことが起きる
- ミキサーの自動補正が追いつくまでの時間は、コンテンツの音量の揺らぎによってばらつく。「特徴」の「ミキサー」の項に書いた試算は、YouTube の動画 2 本の音声を 2 つのタブとして組にして計算したもので、組の 1 割では、大きくなる方向は 11 秒以上、小さくなる方向は 14 秒以上かかった
- 自動 Makeup が ON のタブでは、自動 Makeup 自体が 5 秒の時定数で音量を戻し、ミキサーはその後を追うため、自動補正が追いつくまでの時間が長くなる (同じ試算で、中央値 8〜9 秒程度)
