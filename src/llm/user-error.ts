/**
 * What the user sees when a turn fails. Provider errors can carry request ids, organisation names, pieces of a key or a
 * whole JSON body, so the raw text goes to the trace (redacted) and the user gets the cause and what to do about it.
 */
export function userFacingError(err: unknown): string {
  const e = err as { message?: unknown; status?: unknown; code?: unknown; cause?: { code?: unknown; message?: unknown } } | null;
  const msg = `${typeof e?.message === "string" ? e.message : String(err ?? "")} ${String(e?.cause?.code ?? "")} ${String(e?.cause?.message ?? "")}`;
  const status = typeof e?.status === "number" ? e.status : Number(/\((\d{3})\)|\bHTTP (\d{3})\b|^(\d{3})\b/.exec(msg)?.slice(1).find(Boolean) ?? 0);

  if (/No LLM API key configured|Missing TAVILY_API_KEY/.test(msg)) return msg.trim();
  if (status === 401 || status === 403 || /invalid.{0,12}key|unauthori[sz]ed/i.test(msg)) return "The model provider rejected the API key. Check it in the server's .env file, then restart.";
  if (status === 402 || /credit balance|insufficient.{0,10}(quota|credit)|billing/i.test(msg)) return "The model provider reports a billing or quota problem on this account.";
  if (status === 404 || /model.{0,40}not.{0,5}found/i.test(msg)) return "The model provider doesn't recognise the configured model. Check the MODEL_* settings.";
  if (status === 429 || /rate.?limit|too many requests/i.test(msg)) return "The model provider is rate limiting requests. Wait a moment and try again.";
  if (status === 413 || /context.{0,12}(length|window)|too many tokens|prompt is too long/i.test(msg)) return "This chat is too long for the model. Start a new chat or send a shorter message.";
  if (status >= 500 || /overloaded/i.test(msg)) return "The model provider is having problems right now. Try again shortly.";
  if (/timed? ?out|timeout|stalled|no output for/i.test(msg)) return "The model took too long to respond. Try again.";
  if (/fetch failed|ENOTFOUND|ECONN|EAI_AGAIN|socket|network|terminated|connection/i.test(msg)) return "Couldn't reach the model provider. Check the network connection and try again.";
  if (status === 400) return "The model provider rejected the request. The run's trace has the details.";
  return "Something went wrong while answering. The run's trace has the details.";
}
