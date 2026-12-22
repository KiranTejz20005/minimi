/* What "Retry" must do after a run failed. Pure, so the cases are unit-tested (test/retry.test.ts). */

export type RetryPlan = { kind: "regen"; turnId: string } | { kind: "send" };

type Stored = { id: string; content: string; role: "user" | "assistant"; turn_id: string | null };

/**
 * `stored` is the conversation as the server has it now, `knownIds` the messages that were there before the failed run.
 * - The question was stored: answer that same turn again, whether or not it has an answer row.
 * - It never arrived: send it. Regenerating the last answer instead would redo the PREVIOUS question.
 */
export function retryPlan(stored: Stored[], knownIds: ReadonlySet<string>, kind: "send" | "regen", message: string): RetryPlan {
  const question = stored.filter((m) => m.role === "user").at(-1);
  const turnId = question?.turn_id ?? null;
  if (!question || !turnId) return { kind: "send" };
  if (kind === "regen" || (!knownIds.has(question.id) && question.content.trim() === message.trim())) return { kind: "regen", turnId };
  return { kind: "send" };
}
