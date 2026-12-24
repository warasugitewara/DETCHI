# DETCHI

Delegated Execution Tasks on Cheap Hardware Inference (丁稚)

Claude Code(司令塔)がコミットメッセージ生成・テキスト要約・docstring付与・小規模diffの一次レビューなどの
定型的な単発タスクを、ローカル GPU 上で動く Ollama + Qwen3.5-9B(部下)に委任するための
stdio 接続 MCP サーバーです。

## 必要環境

- [Ollama](https://ollama.com/) がローカルで稼働していること(`http://127.0.0.1:11434`)
- モデル `qwen3.5:9b-q4_K_M` が pull 済みであること

```powershell
ollama pull qwen3.5:9b-q4_K_M
```

- 推奨: Ollama のチューニング用環境変数(ユーザー環境変数として設定)

```powershell
setx OLLAMA_NUM_PARALLEL 1
setx OLLAMA_MAX_LOADED_MODELS 1
setx OLLAMA_KEEP_ALIVE 30m
setx OLLAMA_FLASH_ATTENTION 1
setx OLLAMA_KV_CACHE_TYPE q8_0
```

設定後は `ollama serve` を再起動(プロセス再作成)しないと反映されません。

## セットアップ

```powershell
npm install
npm run build
```

`dist/index.js` に依存関係を含む単一ファイルが生成されます。

## Claude Code への登録

```powershell
claude mcp add --transport stdio -s user detchi -- node <絶対パス>\DETCHI\dist\index.js
```

登録後、`claude mcp list` で `detchi` が `connected` になっていることを確認してください。
Claude Code 内のツール完全名は `mcp__detchi__<tool_name>` の形式になります。

## 提供ツール

| ツール | 概要 |
|---|---|
| `local_task` | 汎用的な単発タスクの委任 |
| `local_summarize` | テキスト要約 |
| `local_commit_message` | git diff からコミットメッセージ生成 |
| `local_docstring` | コードへの docstring/コメント付与 |
| `local_review_diff` | 小規模 diff の一次レビュー(指摘列挙のみ) |
| `local_health` | Ollama の死活・GPU 常駐状況の確認 |

## 設定(環境変数)

`.env.example` を参照。すべて未設定時は妥当なデフォルト値が使われます。

| 変数名 | デフォルト | 説明 |
|---|---|---|
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Ollama API のベースURL |
| `DETCHI_MODEL` | `qwen3.5:9b-q4_K_M` | 使用するモデルタグ |
| `DETCHI_NUM_CTX` | `16384` | コンテキスト長 |
| `DETCHI_TIMEOUT_MS` | `120000` | 1リクエストのタイムアウト(ms) |
| `DETCHI_LOG_DIR` | `./logs` | JSONL監査ログの出力先 |
| `DETCHI_BACKEND` | `ollama` | `openai` にすると OpenAI 互換 API(`/chat/completions`・`/models`)を使う |
| `DETCHI_BASE_URL` | `http://127.0.0.1:8080/v1` | `openai` のときのベースURL(`/v1` まで) |
| `DETCHI_API_KEY_FILE` | なし | `openai` のときの API キーを読むファイル(`DETCHI_API_KEY` より優先) |
| `DETCHI_API_KEY` | なし | `openai` のときの API キー(設定ファイルに平文で書かないなら `_FILE` を使う) |

`openai` のときは `DETCHI_MODEL` の既定が `qwen3.8-flash-next-sync-m`、`DETCHI_TIMEOUT_MS` の既定が `600000` になります。

## Sync-Strata を使う登録

同じ `dist/index.js` を、環境変数を変えて 2 つ目のサーバー `detchi_qwen` として登録します。

```powershell
# Claude Code
claude mcp add-json -s user detchi_qwen '{"type":"stdio","command":"node","args":["<絶対パス>\\DETCHI\\dist\\index.js"],"env":{"DETCHI_BACKEND":"openai","DETCHI_BASE_URL":"http://<ホスト>:<ポート>/v1","DETCHI_API_KEY_FILE":"<鍵ファイル>","DETCHI_NUM_CTX":"32768"}}'
```

Codex は `~/.codex/config.toml` の `[mcp_servers.detchi_qwen]` に同じ環境変数を書きます(`tool_timeout_sec = 600`)。
Sync-M は思考してから答えるので、1 回のレビューに数十秒〜数分かかります。同時に処理するのは 1 件だけです。

## ログ

`logs/detchi-YYYYMMDD.jsonl` に1呼び出し1行で、メトリクス(トークン数・速度・所要時間・成否)のみを記録します。
入出力本文は記録しません。

## 既知の制約

- モデル+KVキャッシュをVRAMに収めることが性能の前提です。`num_ctx` やモデルの変更は性能に直結するため、
  変更時は GPU 常駐率(`ollama ps`)と実測 tok/s を再検証してください。
- Ollama 未起動・モデル未ロード・タイムアウト時は、各ツールが
  「ローカルLLMが応答しません。このタスクは委任せず自身で処理してください。」という
  エラー応答を返します(MCPサーバー自体は継続稼働します)。
