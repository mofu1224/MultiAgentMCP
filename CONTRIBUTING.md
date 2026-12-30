# 開発・リリース手順

## 開発

Node.js 24以上を使う。グローバル導入や本番の許可リスト変更は不要。

```sh
npm ci --ignore-scripts
npm test
npm run check:release
npm audit --omit=dev
```

`npm test` は模擬CLI・一時設定を使い、モデル生成・ホスト登録・本番予算の初期化を行わない。実CLIの一覧確認は `npm run test:smoke`、実物のCodex・Claude Code CLIを模擬APIにつなぐ通し試験は `npm run test:cli`（ログイン・利用枠なし。アダプターの変更時とCLIの更新時に行う）、実生成はREADME記載の個別スクリプトで行う。実生成は利用枠を消費するため、CIでは実行しない。

変更には対象の回帰試験を追加する。MCPのSchema・親向けinstructions・READMEも実装と合わせる。OS依存の機能は `src/platform.mjs` で判定し、非対応時に弱い実行方式へ切り替えない。

## 問題の報告

通常の不具合には版、OS、NodeとCLIの版、期待結果、ダミーデータでの再現方法、エラーを添える。プロンプト・応答・作業パス・`get_policy` の結果にも機微情報があり得るため、公開前に確認する。脆弱性の報告は [SECURITY.md](SECURITY.md) に従う。

## リリース前の確認

1. `package.json` とlockの版、CHANGELOG、ライセンス・NOTICEを更新する。
2. 上記の自動試験・依存監査を通し、Gitの公開候補を確認する。
3. 別の永続保存先へソースを `git clone` し、クローン先でREADMEの依存導入・試験・公開検査・`npm run verify:install -- .` を順に実行する。モデル許可が空でも接続検査は成功する。検証用のクローンは一時領域でもよいが、実際のホスト登録には使わない。
4. 公開するブランチ・タグの追跡対象と履歴を別途確認する。`check:release` は秘密情報の網羅的な検査を代替しない。
5. 対象OSの試験、実CLI互換性、MXC/Dockerの実機確認の実施範囲をリリース説明に明記する。未実行のCIを成功としない。
6. 公開先と権限を確認したうえでソースを公開する。CIに自動公開処理はない。npm公開は `private: true` により無効。

導入先も開発環境も同じソース構成とlockを使う。別の配布物や配布スクリプトは作らない。更新・ロールバックは稼働中のジョブとローカル変更を保護したうえで、利用する版のソースへ切り替え、`npm ci --ignore-scripts` と同じ検証を行う。利用許可・認証・状態DBはリポジトリ間や端末間で自動コピーしない。
