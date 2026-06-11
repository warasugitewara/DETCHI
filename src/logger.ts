/**
 * 1呼び出し1行のJSONL監査ログ。本文(入力・出力)は記録せずメトリクスのみ。
 * シリアライズは必ず JSON.stringify で行う(文字列連結によるJSON組み立ては禁止)。
 */
import { promises as fs } from "node:fs";
import path from "node:path";

export interface LogEntry {
  ts: string;
  tool: string;
  model: string;
  prompt_tokens: number;
  eval_tokens: number;
  tok_per_s: number;
  duration_ms: number;
  input_truncated: boolean;
  ok: boolean;
  error?: string;
}

function formatDateYYYYMMDD(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

/**
 * ログ書き込みに失敗してもサーバープロセスやツール呼び出しには影響させない。
 */
export async function logInvocation(logDir: string, entry: LogEntry): Promise<void> {
  try {
    await fs.mkdir(logDir, { recursive: true });
    const fileName = `detchi-${formatDateYYYYMMDD(new Date())}.jsonl`;
    const filePath = path.join(logDir, fileName);
    await fs.appendFile(filePath, JSON.stringify(entry) + "\n", "utf-8");
  } catch (err) {
    console.error("[detchi] failed to write log:", err);
  }
}
