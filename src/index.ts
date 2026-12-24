import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { chat, checkHealth, type ChatResult } from "./ollama.js";
import { chatOpenAI, checkHealthOpenAI } from "./openai.js";
import { truncateToBudget } from "./budget.js";
import { logInvocation } from "./logger.js";
import {
  LOCAL_TASK_PROMPT,
  buildSummarizePrompt,
  buildCommitMessagePrompt,
  buildDocstringPrompt,
  buildReviewDiffPrompt,
} from "./prompts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..");

// DETCHI_BACKEND=openai のときは OpenAI 互換 API(Sync-Strata 等)を使う。未指定なら従来どおり Ollama。
const backend = process.env.DETCHI_BACKEND === "openai" ? "openai" : "ollama";

/** API キーは DETCHI_API_KEY_FILE(優先)か DETCHI_API_KEY から読む。設定ファイルに平文で書かないため。 */
function loadApiKey(): string {
  const file = process.env.DETCHI_API_KEY_FILE;
  if (file) {
    try {
      return readFileSync(file, "utf8").trim();
    } catch (err) {
      console.error(`[detchi] DETCHI_API_KEY_FILE を読めません: ${(err as Error).message}`);
      return "";
    }
  }
  return process.env.DETCHI_API_KEY?.trim() ?? "";
}

const config = {
  backend,
  baseUrl:
    backend === "openai"
      ? (process.env.DETCHI_BASE_URL ?? "http://127.0.0.1:8080/v1")
      : (process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434"),
  apiKey: backend === "openai" ? loadApiKey() : "",
  model:
    process.env.DETCHI_MODEL ??
    (backend === "openai" ? "qwen3.8-flash-next-sync-m" : "qwen3.5:9b-q4_K_M"),
  numCtx: Number(process.env.DETCHI_NUM_CTX ?? "16384"),
  timeoutMs: Number(process.env.DETCHI_TIMEOUT_MS ?? (backend === "openai" ? "600000" : "120000")),
  logDir: process.env.DETCHI_LOG_DIR ?? path.join(repoRoot, "logs"),
};

function callBackend(systemPrompt: string, userContent: string, temperature: number): Promise<ChatResult> {
  if (config.backend === "openai") {
    return chatOpenAI({
      model: config.model,
      systemPrompt,
      userContent,
      temperature,
      timeoutMs: config.timeoutMs,
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
    });
  }
  return chat({
    model: config.model,
    systemPrompt,
    userContent,
    temperature,
    numCtx: config.numCtx,
    timeoutMs: config.timeoutMs,
    baseUrl: config.baseUrl,
  });
}

const FALLBACK_MESSAGE =
  "ローカルLLMが応答しません。このタスクは委任せず自身で処理してください。";

interface ToolResponse {
  [x: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

interface DelegateParams {
  toolName: string;
  systemPrompt: string;
  userContent: string;
  temperature: number;
}

/**
 * 全ツール共通のロジック: トランケーション → Ollama呼び出し → メタ情報付与 → ログ記録。
 * いかなる例外も握り、§5.7のフォールバックメッセージに変換する。
 */
async function runDelegatedTask(params: DelegateParams): Promise<ToolResponse> {
  const { toolName, systemPrompt, userContent, temperature } = params;
  const { text, truncated } = truncateToBudget(userContent, config.numCtx);

  try {
    const result = await callBackend(systemPrompt, text, temperature);

    const metaLine =
      `--- [DETCHI] model=${config.model} tok/s=${result.tokPerSec.toFixed(1)} ` +
      `duration=${(result.durationMs / 1000).toFixed(1)}s input_truncated=${truncated}`;

    await logInvocation(config.logDir, {
      ts: new Date().toISOString(),
      tool: toolName,
      model: config.model,
      prompt_tokens: result.promptTokens,
      eval_tokens: result.evalTokens,
      tok_per_s: result.tokPerSec,
      duration_ms: result.durationMs,
      input_truncated: truncated,
      ok: true,
    });

    return {
      content: [{ type: "text", text: `${result.content}\n\n${metaLine}` }],
    };
  } catch (err) {
    await logInvocation(config.logDir, {
      ts: new Date().toISOString(),
      tool: toolName,
      model: config.model,
      prompt_tokens: 0,
      eval_tokens: 0,
      tok_per_s: 0,
      duration_ms: 0,
      input_truncated: truncated,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });

    return {
      content: [{ type: "text", text: FALLBACK_MESSAGE }],
      isError: true,
    };
  }
}

const server = new McpServer({ name: "detchi", version: "0.1.0" });

server.registerTool(
  "local_task",
  {
    title: "汎用タスク委任",
    description:
      "汎用的な単発の指示実行をローカルLLMに委任します。他のDETCHIツール" +
      "(要約・コミットメッセージ・docstring・diffレビュー)に該当しない、" +
      "翻訳・整形・変換などの単純な定型タスクに使用してください。" +
      "アーキテクチャ判断、複数ファイルにまたがる変更、デバッグ、" +
      "ユーザーへの最終回答の作成には使用しないでください。",
    inputSchema: {
      instruction: z.string().describe("実行させたい指示の内容"),
      input: z.string().optional().describe("指示の対象となる入力データ(任意)"),
      temperature: z
        .number()
        .min(0)
        .max(2)
        .optional()
        .describe("生成のtemperature(省略時0.3)"),
    },
  },
  async ({ instruction, input, temperature }) => {
    const userContent = input ? `${instruction}\n\n---\n${input}` : instruction;
    return runDelegatedTask({
      toolName: "local_task",
      systemPrompt: LOCAL_TASK_PROMPT,
      userContent,
      temperature: temperature ?? 0.3,
    });
  },
);

server.registerTool(
  "local_summarize",
  {
    title: "テキスト要約",
    description:
      "ログ・記事・diffなどの長いテキストを要約します。" +
      "内容把握のためだけの定型的な要約作業をローカルLLMに委任したい場合に使用してください。",
    inputSchema: {
      text: z.string().describe("要約対象のテキスト"),
      focus: z.string().optional().describe("要約で重視する観点(任意)"),
      max_chars: z.number().int().positive().optional().describe("要約の最大文字数(任意)"),
    },
  },
  async ({ text, focus, max_chars }) => {
    return runDelegatedTask({
      toolName: "local_summarize",
      systemPrompt: buildSummarizePrompt(focus, max_chars),
      userContent: text,
      temperature: 0.2,
    });
  },
);

server.registerTool(
  "local_commit_message",
  {
    title: "コミットメッセージ生成",
    description:
      "git diffからコミットメッセージを生成します(既定はConventional Commits形式)。" +
      "diffの内容のみから機械的に要約可能な、定型的なコミットメッセージ作成を" +
      "ローカルLLMに委任したい場合に使用してください。複数の意図が混在する複雑な変更や、" +
      "メッセージ内容の最終判断が必要な場合は使用しないでください。",
    inputSchema: {
      diff: z.string().describe("git diffの内容(unified diff形式)"),
      convention: z
        .enum(["conventional", "plain"])
        .optional()
        .describe("出力形式。省略時はconventional"),
    },
  },
  async ({ diff, convention }) => {
    return runDelegatedTask({
      toolName: "local_commit_message",
      systemPrompt: buildCommitMessagePrompt(convention ?? "conventional"),
      userContent: diff,
      temperature: 0.2,
    });
  },
);

server.registerTool(
  "local_docstring",
  {
    title: "docstring/コメント付与",
    description:
      "コードにdocstringやコメントを付与します。コード本体(ロジック)は変更せず、" +
      "コメント挿入済みの全文を返します。定型的なドキュメンテーション作業を" +
      "ローカルLLMに委任したい場合に使用してください。",
    inputSchema: {
      code: z.string().describe("対象のコード"),
      language: z.string().describe("コードの言語(例: typescript, python)"),
      style: z
        .string()
        .optional()
        .describe("コメントスタイルの指定(任意。例: JSDoc, Googleスタイル)"),
    },
  },
  async ({ code, language, style }) => {
    return runDelegatedTask({
      toolName: "local_docstring",
      systemPrompt: buildDocstringPrompt(language, style),
      userContent: code,
      temperature: 0.2,
    });
  },
);

server.registerTool(
  "local_review_diff",
  {
    title: "diff一次レビュー",
    description:
      "小規模なgit diffの一次レビューを行い、バグ・タイポ・命名などの指摘を箇条書きで列挙します。" +
      "修正版のコードは出力しません。簡易チェックをローカルLLMに委任したい場合に使用してください。" +
      "セキュリティに関わる修正や、最終的なレビュー判断には使用しないでください。",
    inputSchema: {
      diff: z.string().describe("レビュー対象のgit diff(unified diff形式)"),
      focus: z.string().optional().describe("レビューで重視する観点(任意)"),
    },
  },
  async ({ diff, focus }) => {
    return runDelegatedTask({
      toolName: "local_review_diff",
      systemPrompt: buildReviewDiffPrompt(focus),
      userContent: diff,
      temperature: 0.3,
    });
  },
);

server.registerTool(
  "local_health",
  {
    title: "ローカルLLM死活確認",
    description:
      "Ollamaの稼働状況・モデルのロード状態・GPU使用率を確認します。" +
      "他のDETCHIツールが応答しない場合の原因切り分けに使用してください。",
    inputSchema: {},
  },
  async () => {
    if (config.backend === "openai") {
      const h = await checkHealthOpenAI(config.baseUrl, config.apiKey, config.model);
      const lines = [
        `backend: openai (${config.baseUrl})`,
        `model: ${config.model}`,
        `model_available: ${h.modelAvailable}`,
        `models: ${h.models.join(", ") || "(none)"}`,
      ];
      if (h.error) lines.push(`error: ${h.error}`);
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
    const health = await checkHealth(config.baseUrl, config.model);
    const lines = [
      `model: ${config.model}`,
      `model_available: ${health.modelAvailable}`,
      `loaded: ${health.loaded}`,
    ];
    if (health.gpuPercent !== undefined) {
      lines.push(`gpu_percent: ${health.gpuPercent}`);
    }
    if (health.sizeVram !== undefined) {
      lines.push(`size_vram_bytes: ${health.sizeVram}`);
    }
    if (health.error) {
      lines.push(`error: ${health.error}`);
    }
    return { content: [{ type: "text", text: lines.join("\n") }] };
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[detchi] fatal error during startup:", err);
  process.exit(1);
});
