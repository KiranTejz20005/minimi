import { z } from "zod";

/** Longest message accepted. Far above anything typed; the prompt itself keeps the first and last part of long ones. */
export const MAX_MESSAGE_CHARS = 100_000;
const MAX_ATTACHMENTS = 50;

const id = z.string().min(1).max(100);
/** Missing, null and "" all mean "not given". */
const optionalId = z.preprocess((v) => (v === null || v === "" ? undefined : v), id.optional());

const ChatBody = z.object({
  message: z
    .string({ required_error: "message required", invalid_type_error: "message must be text" })
    .trim()
    .min(1, "message required")
    .max(MAX_MESSAGE_CHARS, `message is too long (max ${MAX_MESSAGE_CHARS.toLocaleString("en-US")} characters); attach it as a file instead`),
  conversationId: optionalId,
  regenerateTurnId: optionalId,
  tz: z.string().max(100).nullish(),
  model: z.enum(["auto", "main", "fast", "smart"]).optional().catch(undefined),
  approval: z.boolean().optional().catch(undefined),
  /** Validated by parseApprovalMode, which falls back to the safe default. */
  approvalMode: z.unknown(),
  attachmentIds: z
    .array(z.unknown())
    .nullish()
    .transform((a) => (a ?? []).filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 100))
    .refine((a) => a.length <= MAX_ATTACHMENTS, `at most ${MAX_ATTACHMENTS} attachments per message`),
});
export type ChatInput = z.output<typeof ChatBody>;

export function parseChatBody(raw: unknown): { ok: true; body: ChatInput } | { ok: false; error: string } {
  const p = ChatBody.safeParse(raw ?? {});
  if (p.success) return { ok: true, body: p.data };
  const issue = p.error.issues[0]!;
  const field = String(issue.path[0] ?? "body");
  return { ok: false, error: issue.message.startsWith(field) || issue.message.startsWith("at most") ? issue.message : `${field}: ${issue.message}` };
}

const ImportBody = z.object({
  conversations: z
    .array(
      z.object({
        title: z.string().max(500).optional(),
        messages: z.array(
          z.object({
            role: z.enum(["user", "assistant"]),
            content: z.string(),
            at: z.string().refine((s) => !Number.isNaN(Date.parse(s)), "not a date"),
          }),
        ),
      }),
    )
    .max(10_000),
});

export function parseImportBody(raw: unknown): { ok: true; body: z.output<typeof ImportBody> } | { ok: false; error: string } {
  const p = ImportBody.safeParse(raw);
  if (p.success) return { ok: true, body: p.data };
  const issue = p.error.issues[0]!;
  return { ok: false, error: `${issue.path.join(".") || "body"}: ${issue.message}` };
}
