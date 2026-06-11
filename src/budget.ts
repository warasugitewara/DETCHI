/**
 * 入力トークン見積もりとトランケーション。
 * 1 token ≈ 3 chars の保守的係数で日英混在テキストを概算する。
 */

const CHARS_PER_TOKEN = 3;
const INPUT_BUDGET_RATIO = 0.6;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function getInputBudgetTokens(numCtx: number): number {
  return Math.floor(numCtx * INPUT_BUDGET_RATIO);
}

export interface TruncateResult {
  text: string;
  truncated: boolean;
}

/**
 * num_ctx の60%を超える入力を head+tail 方式で切り詰める。
 * 中央に `...[truncated N chars]...` マーカーを挿入する。
 */
export function truncateToBudget(text: string, numCtx: number): TruncateResult {
  const budgetChars = getInputBudgetTokens(numCtx) * CHARS_PER_TOKEN;
  if (text.length <= budgetChars) {
    return { text, truncated: false };
  }

  const headChars = Math.floor(budgetChars * 0.6);
  const tailChars = budgetChars - headChars;
  const omitted = text.length - headChars - tailChars;
  const marker = `...[truncated ${omitted} chars]...`;

  const head = text.slice(0, headChars);
  const tail = tailChars > 0 ? text.slice(text.length - tailChars) : "";

  return { text: `${head}${marker}${tail}`, truncated: true };
}
