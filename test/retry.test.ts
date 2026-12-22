/** Chat client logic that needs no DOM: what Retry does, citations in markdown, labels for every tool. */
import { describe, expect, it } from "vitest";
import { listTools } from "../src/tools/registry.js";
import { markdownToHtml } from "../web/chat/markdown.js";
import { retryPlan } from "../web/chat/retry.js";
import { approvalLines, approvalWording, TOOL_META } from "../web/chat/tools.js";

const u = (id: string, turn: string | null, content = "new question") => ({ id, role: "user" as const, turn_id: turn, content });
const a = (id: string, turn: string) => ({ id, role: "assistant" as const, turn_id: turn, content: "answer" });
const before = [u("u1", "t1", "old question"), a("a1", "t1")];
const known = new Set(["u1", "a1"]);

describe("retryPlan", () => {
  it("sends the question again when it never reached the server, instead of redoing the previous one", () => {
    expect(retryPlan(before, known, "send", "new question")).toEqual({ kind: "send" });
    expect(retryPlan([], new Set(), "send", "new question")).toEqual({ kind: "send" });
  });
  it("answers the stored question again, with or without an answer row", () => {
    expect(retryPlan([...before, u("u2", "t2"), a("a2", "t2")], known, "send", "new question")).toEqual({ kind: "regen", turnId: "t2" });
    expect(retryPlan([...before, u("u2", "t2")], known, "send", "new question")).toEqual({ kind: "regen", turnId: "t2" });
  });
  it("does not trust unknown ids alone: another question's turn is never regenerated", () => {
    expect(retryPlan(before, new Set(), "send", "new question")).toEqual({ kind: "send" });
  });
  it("repeats a failed regeneration on the same turn", () => {
    expect(retryPlan(before, known, "regen", "old question")).toEqual({ kind: "regen", turnId: "t1" });
  });
});

describe("citations in markdown", () => {
  const sources = [{ n: 1, url: "https://e.com/?a=1&b=\"x\"", title: "T <b>", published_at: null }];
  it("links known numbers in prose and escapes the source", () => {
    const h = markdownToHtml("Fact [1] and [2].", sources);
    expect(h).toContain('<sup class="cite"><a href="https://e.com/?a=1&amp;b=&quot;x&quot;" title="T &lt;b&gt;">1</a></sup>');
    expect(h).toContain("[2]");
  });
  it("leaves code alone", () => {
    const h = markdownToHtml("Use `arr[1]` here [1].\n\n```js\nconst x = arr[1];\n```", sources);
    expect(h).toContain("<code>arr[1]</code>");
    expect(h).toContain("const x = arr[1];");
    expect(h.match(/class="cite"/g)).toHaveLength(1);
  });
  it("works inside lists, bold and tables, and leaves real links alone", () => {
    expect(markdownToHtml("- **big** claim[1]\n- [1](https://x.com)", sources).match(/class="cite"/g)).toHaveLength(1);
    expect(markdownToHtml("| a |\n|---|\n| v [1] |", sources)).toContain('class="cite"');
  });
});

it("asks about tasks as tasks and about memory as memory", () => {
  const w = (...t: string[]) => approvalWording(approvalLines([], t.map((tool) => ({ tool, label: "x" }))));
  expect(w("manage_tasks")).toMatchObject({ title: "Change your tasks?", confirm: "Change tasks" });
  expect(w("save_memory")).toMatchObject({ title: "Change your memory?", confirm: "Save to memory" });
  expect(w("save_memory", "manage_tasks").confirm).toBe("Approve");
  expect(w("fetch_url")).toEqual({ title: "Allow this action?", warning: "", confirm: "Approve" });
});

it("every tool the server offers has its own labels in the UI", () => {
  expect(listTools().map((t) => t.name).filter((n) => !Object.hasOwn(TOOL_META, n))).toEqual([]);
});
