# 身内向け「5分お絵かきゲーム」実装ロードマップ

[implementation_plan.md](./implementation_plan.md) をもとに、最小構成・AWS無料枠内運用を前提とした実装ステップをフェーズごとに整理したものです。

## 確定した技術選定

| 項目 | 決定内容 | 補足・設計方針 |
| :--- | :--- | :--- |
| **Lambda 言語** | **Python** | AWS CDK（`lambda_.Runtime.PYTHON_3_12`）+ `boto3` で外部依存ゼロのシンプル構成 |
| **フロントエンド** | **軽量な HTML / CSS / JS** | ビルド不要の静的構成（`frontend/`）でメンテナンス負担を最小化 |
| **ホスティング** | **GitHub Pages** | AWS 側のホスティングリソースを持たず、運用・コストを最小化 |
| **合言葉の送信方式** | **リクエストヘッダー** | `X-Passcode` カスタムヘッダー。API Gateway CORS の `allow_headers` に明示指定 |
| **保存期間・容量方針** | **基本無制限 + 無料枠内の制限あり** | 時間ベースの自動削除（S3ライフサイクル）は行わず、**件数・画像サイズ上限**と**CloudWatch Logs 保持期間**で課金・膨張を防止 |

## 実装構成

- `infra/`: AWS CDK（Python）によるインフラ定義（DynamoDB、S3、Lambda、API Gateway HTTP API、CloudWatch Logs 保持期間、AWS Budgets 任意）
- `backend/`: Python Lambda ハンドラ（4エンドポイント）と `unittest` による単体テスト
- `frontend/`: ビルド不要の HTML / CSS / JS（GitHub Pages 配信想定）
