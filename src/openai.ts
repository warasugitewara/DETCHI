/**
 * OpenAI 互換 API (`/chat/completions`, `/models`) クライアント。
 * Sync-Strata(Qwen3.8-Flash-Next)を想定。応答の形は実機で確認済み:
 * - 本文は choices[0].message.content、思考は reasoning_content(本文には混ぜない)
 * - 速度は timings.predicted_per_second / prompt_per_second
 * - 1 リクエストずつしか処理しないので、こちらもキューで直列化する
 * - stream: true で受ける。非ストリームだと思考が長いとき応答ヘッダーが 300 秒以上来ず、
 *   Node の fetch(undici)の headersTimeout 既定 300 秒で "fetch failed" になるため。
 *   ストリームなら順番待ちの間も ": keep-alive" が届き、本文も少しずつ届く(2026-12-24 実機で確認)
 */

import { stripThinkBlocks, type ChatResult } from "./ollama.js";

export interface OpenAIChatOptions {
  model: string;
  systemPrompt: string;
  userContent: string;
  temperature: number;
  timeoutMs: number;
  baseUrl: string;
  apiKey: string;
}

export type OpenAIErrorCode = "CONNECTION_FAILED" | "TIMEOUT" | "HTTP_ERROR" | "BAD_RESPONSE";

export class OpenAIError extends Error {
  code: OpenAIErrorCode;

  constructor(code: OpenAIErrorCode, message: string) {
    super(message);
    this.name = "OpenAIError";
    this.code = code;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const get = (o: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>(
    (cur, k) => (isObj(cur) || Array.isArray(cur) ? (cur as Record<string | number, unknown>)[k] : undefined),
    o,
  );

/** `http://host:8081/v1/` → `http://host:8081/v1` */
function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

let queue: Promise<unknown> = Promise.resolve();

export function chatOpenAI(opts: OpenAIChatOptions): Promise<ChatResult> {
  const result = queue.then(() => doChat(opts));
  queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function doChat(opts: OpenAIChatOptions): Promise<ChatResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const start = Date.now();

  let res: Response;
  try {
    res = await fetch(`${trimBase(opts.baseUrl)}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({
        model: opts.model,
        messages: [
          { role: "system", content: opts.systemPrompt },
          { role: "user", content: opts.userContent },
        ],
        temperature: opts.temperature,
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new OpenAIError("HTTP_ERROR", `HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    if (!res.body) {
      throw new OpenAIError("BAD_RESPONSE", "応答に本文がありません");
    }

    const acc = await readStream(res.body);
    return {
      content: stripThinkBlocks(acc.content),
      promptTokens: acc.promptTokens ?? 0,
      evalTokens: acc.completionTokens ?? 0,
      tokPerSec: acc.tokPerSec ?? 0,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    if (err instanceof OpenAIError) throw err;
    if (controller.signal.aborted) {
      throw new OpenAIError("TIMEOUT", `リクエストが${opts.timeoutMs}ms以内に完了しませんでした`);
    }
    throw new OpenAIError("CONNECTION_FAILED", `接続できません: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

interface StreamAccumulator {
  content: string;
  promptTokens?: number;
  completionTokens?: number;
  tokPerSec?: number;
}

/** SSE の `data:` 行を読み、本文(delta.content)を連結する。思考(delta.reasoning_content)は捨てる。 */
async function readStream(body: ReadableStream<Uint8Array>): Promise<StreamAccumulator> {
  const acc: StreamAccumulator = { content: "" };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let done = false;

  const handleLine = (line: string): void => {
    if (!line.startsWith("data:")) return; // ": keep-alive" などのコメント行
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      done = true;
      return;
    }
    let chunk: unknown;
    try {
      chunk = JSON.parse(payload);
    } catch {
      throw new OpenAIError("BAD_RESPONSE", `ストリームの JSON を読めませんでした: ${payload.slice(0, 120)}`);
    }
    const error = get(chunk, "error");
    if (error !== undefined) {
      throw new OpenAIError("HTTP_ERROR", `ストリーム中のエラー: ${JSON.stringify(error).slice(0, 200)}`);
    }
    const piece = get(chunk, "choices", 0, "delta", "content");
    if (typeof piece === "string") acc.content += piece;
    acc.tokPerSec = num(get(chunk, "timings", "predicted_per_second")) ?? acc.tokPerSec;
    acc.promptTokens = num(get(chunk, "usage", "prompt_tokens")) ?? acc.promptTokens;
    acc.completionTokens = num(get(chunk, "usage", "completion_tokens")) ?? acc.completionTokens;
  };

  while (!done) {
    const { value, done: eof } = await reader.read();
    if (eof) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while (!done && (nl = buf.indexOf("\n")) >= 0) {
      handleLine(buf.slice(0, nl).replace(/\r$/, ""));
      buf = buf.slice(nl + 1);
    }
  }
  buf += decoder.decode();
  if (!done && buf.trim()) handleLine(buf.trim());
  await reader.cancel().catch(() => undefined);

  if (!done) {
    throw new OpenAIError("BAD_RESPONSE", "ストリームが [DONE] の前に切れました");
  }
  return acc;
}

export interface OpenAIHealthResult {
  modelAvailable: boolean;
  models: string[];
  error?: string;
}

/** `/models` を叩き、指定モデルが返ってくるかを見る。止まっていてもエラーにはしない。 */
export async function checkHealthOpenAI(
  baseUrl: string,
  apiKey: string,
  model: string,
): Promise<OpenAIHealthResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${trimBase(baseUrl)}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { modelAvailable: false, models: [], error: `HTTP ${res.status} from /models` };
    }
    const list = get(await res.json(), "data");
    const models = Array.isArray(list)
      ? list.map((m) => get(m, "id")).filter((id): id is string => typeof id === "string")
      : [];
    return { modelAvailable: models.includes(model), models };
  } catch (err) {
    return { modelAvailable: false, models: [], error: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}
