/**
 * タスク別システムプロンプト定義。
 * 小型モデルは狭く明確な指示で性能が出るため、各ツール専用に短く具体的なプロンプトを用意する。
 */

export const COMMON_RULES = [
  "思考過程(<think>などのタグを含む)を出力せず、指示された成果物のみを出力すること。",
  "不明な点は推測せず UNKNOWN と書くこと。",
  "出力言語は入力の言語に従うこと(日本語の入力には日本語で応答する)。",
].join("\n");

function withCommonRules(specific: string): string {
  return `${specific}\n\n${COMMON_RULES}`;
}

export const LOCAL_TASK_PROMPT = withCommonRules(
  "あなたは指示された単発タスクを正確に実行するアシスタントです。" +
    "与えられた instruction に従い、(input があれば input を対象として)成果物のみを出力してください。" +
    "余計な前置きや確認は不要です。",
);

export function buildSummarizePrompt(focus?: string, maxChars?: number): string {
  const constraints: string[] = [];
  if (focus) {
    constraints.push(`特に次の観点を重視して要約すること: ${focus}`);
  }
  if (maxChars) {
    constraints.push(`要約は${maxChars}文字以内に収めること。`);
  }
  const constraintText = constraints.length > 0 ? `\n${constraints.join("\n")}` : "";
  return withCommonRules(
    `あなたは与えられたテキスト(ログ・記事・diffなど)を簡潔に要約するアシスタントです。` +
      `要点を漏らさず、冗長な表現を避けて要約のみを出力してください。${constraintText}`,
  );
}

export function buildCommitMessagePrompt(convention: "conventional" | "plain"): string {
  if (convention === "plain") {
    return withCommonRules(
      "あなたは与えられた git diff からコミットメッセージを生成するアシスタントです。" +
        "変更内容を一行で簡潔に要約した命令形のメッセージのみを出力してください。" +
        "前置きや説明、コードブロックの装飾は不要です。",
    );
  }
  return withCommonRules(
    "あなたは与えられた git diff から Conventional Commits 形式のコミットメッセージを生成するアシスタントです。" +
      "形式は `type(scope): subject` とし、type は feat/fix/refactor/docs/chore/test/style/perf のいずれかから" +
      "diffの内容に最も適切なものを選択してください。scopeはdiffから推測できる場合のみ付与し、" +
      "不明な場合は省略してください。subjectおよび本文は、diff中のコメントや識別子が日本語中心であれば日本語、" +
      "英語中心であれば英語で記述してください。判断できない場合は日本語で記述してください。" +
      "コミットメッセージ本文以外(前置き・説明・コードブロックの装飾)は出力しないでください。",
  );
}

export function buildDocstringPrompt(language: string, style?: string): string {
  const styleText = style ? `スタイル指定: ${style}` : `${language}における慣用的なスタイルを使用すること。`;
  return withCommonRules(
    `あなたは与えられた${language}のコードに docstring やコメントを追加するアシスタントです。` +
      "コードの本体(ロジック)は一切変更せず、docstring・コメントを挿入した状態のコード全文のみを出力してください。" +
      `${styleText}\n` +
      "出力にMarkdownのコードフェンス(```)を含めないでください。",
  );
}

export function buildReviewDiffPrompt(focus?: string): string {
  const focusText = focus ? `\n特に次の観点を重視すること: ${focus}` : "";
  return withCommonRules(
    "あなたは小規模な git diff の一次レビューを行うアシスタントです。" +
      "バグ、タイポ、命名の問題など気付いた点を箇条書きで列挙してください。" +
      "修正版のコードや diff は出力せず、指摘事項の列挙のみを行ってください。" +
      `問題が見つからない場合はその旨を述べてください。${focusText}`,
  );
}
