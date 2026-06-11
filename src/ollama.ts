/**
 * Ollama ネイティブAPI (`/api/chat`, `/api/tags`, `/api/ps`) クライアント。
 * - think:false + <think> 除去の二重防御
 * - AbortController によるタイムアウト
 * - eval_count/eval_duration から tok/s を算出
 * - 同時実行はキューで1に直列化(VRAM超過防止)
 */

export interface ChatOptions {
  model: string;
  systemPrompt: string;
  userContent: string;
  temperature: number;
  numCtx: number;
  timeoutMs: number;
  baseUrl: string;
}

export interface ChatResult {
  content: string;
  promptTokens: number;
  evalTokens: number;
  tokPerSec: number;
  durationMs: number;
}

export type OllamaErrorCode = "CONNECTION_FAILED" | "TIMEOUT" | "HTTP_ERROR";

export class OllamaError extends Error {
  code: OllamaErrorCode;

  constructor(code: OllamaErrorCode, message: string) {
    super(message);
    this.name = "OllamaError";
    this.code = code;
  }
}

/**
 * Qwen3.5 の Thinking モード対策の二重防御(後処理側)。
 * `<think>...</think>` を除去し、閉じタグの無い場合は `<think>` 以降を全て除去する。
 */
export function stripThinkBlocks(text: string): string {
  let result = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  result = result.replace(/<think>[\s\S]*$/i, "");
  return result.trim();
}

// 同時実行を1に直列化するためのキュー
let queue: Promise<unknown> = Promise.resolve();

export function chat(opts: ChatOptions): Promise<ChatResult> {
  const result = queue.then(() => doChat(opts));
  queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function doChat(opts: ChatOptions): Promise<ChatResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const start = Date.now();

  let res: Response;
  try {
    res = await fetch(`${opts.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: opts.model,
        messages: [
          { role: "system", content: opts.systemPrompt },
          { role: "user", content: opts.userContent },
        ],
        stream: false,
        think: false,
        keep_alive: "30m",
        options: {
          temperature: opts.temperature,
          num_ctx: opts.numCtx,
        },
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new OllamaError(
        "TIMEOUT",
        `Ollamaへのリクエストが${opts.timeoutMs}ms以内に完了しませんでした`,
      );
    }
    throw new OllamaError(
      "CONNECTION_FAILED",
      `Ollamaに接続できません: ${(err as Error).message}`,
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    throw new OllamaError("HTTP_ERROR", `Ollamaがエラーを返しました: HTTP ${res.status}`);
  }

  const data = (await res.json()) as {
    message?: { content?: string };
    prompt_eval_count?: number;
    eval_count?: number;
    eval_duration?: number;
  };

  const durationMs = Date.now() - start;
  const evalTokens = data.eval_count ?? 0;
  const evalDuration = data.eval_duration ?? 0;
  const tokPerSec = evalDuration > 0 ? evalTokens / (evalDuration / 1e9) : 0;

  return {
    content: stripThinkBlocks(data.message?.content ?? ""),
    promptTokens: data.prompt_eval_count ?? 0,
    evalTokens,
    tokPerSec,
    durationMs,
  };
}

export interface HealthResult {
  modelAvailable: boolean;
  loaded: boolean;
  gpuPercent?: number;
  sizeVram?: number;
  error?: string;
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `/api/tags`・`/api/ps` を叩き、モデル存在・ロード状態・GPU比率を返す。
 * Ollama未起動時もエラーにはせず、loaded:false として返す(local_health自体が死活確認のため)。
 */
export async function checkHealth(baseUrl: string, model: string): Promise<HealthResult> {
  try {
    const tagsRes = await fetchWithTimeout(`${baseUrl}/api/tags`, 5000);
    if (!tagsRes.ok) {
      return { modelAvailable: false, loaded: false, error: `HTTP ${tagsRes.status} from /api/tags` };
    }
    const tagsData = (await tagsRes.json()) as { models?: { name: string }[] };
    const modelAvailable = (tagsData.models ?? []).some((m) => m.name === model);

    const psRes = await fetchWithTimeout(`${baseUrl}/api/ps`, 5000);
    if (!psRes.ok) {
      return { modelAvailable, loaded: false, error: `HTTP ${psRes.status} from /api/ps` };
    }
    const psData = (await psRes.json()) as {
      models?: { name: string; size?: number; size_vram?: number }[];
    };
    const loadedModel = (psData.models ?? []).find((m) => m.name === model);

    let gpuPercent: number | undefined;
    if (loadedModel && loadedModel.size && loadedModel.size_vram !== undefined) {
      gpuPercent = Math.round((loadedModel.size_vram / loadedModel.size) * 100);
    }

    return {
      modelAvailable,
      loaded: !!loadedModel,
      sizeVram: loadedModel?.size_vram,
      gpuPercent,
    };
  } catch (err) {
    return {
      modelAvailable: false,
      loaded: false,
      error: (err as Error).message,
    };
  }
}
