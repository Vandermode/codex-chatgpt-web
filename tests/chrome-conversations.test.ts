import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromeConversationHash, chromeConversationId, chromeConversationUrl,
  prepareChromeConversation, readChromeConversation, saveChromeConversation,
} from "../src/adapters/chatgpt-web/chrome-conversations";
import { parseRequest } from "../src/responses/parser";

const firstId = "01384927-d34d-4f10-9bf2-ca8214f1c391";
const secondId = "02863475-062c-4bbd-9296-57acfe73cc9a";
const connector = "Codex Native2";
const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const reply = (text: string, phase = "final_answer") => ({
  type: "message", role: "assistant", phase, content: [{ type: "output_text", text }],
});
const request = (...input: unknown[]) => parseRequest({ model: "chatgpt-web/gpt-6.2-sol", input });
const head = (conversationId: string) => ({
  conversationId, user: "user-id", assistant: "assistant-id", visibleAnswerHash: chromeConversationHash("Ready"),
});

test("selected Chrome conversations persist independently and resume the exact native history prefix", () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-chrome-conversations-"));
  try {
    const a = prepareChromeConversation(request(user("A")), "thread-a", connector);
    const b = prepareChromeConversation(request(user("B")), "thread-b", connector);
    saveChromeConversation(directory, a.turn, head(firstId), "Ready");
    saveChromeConversation(directory, b.turn, head(secondId), "Ready");
    if (process.platform !== "win32") {
      expect(statSync(join(directory, `${a.turn.key}.json`)).mode & 0o777).toBe(0o600);
    }

    const followUp = (...history: unknown[]) => request(...history, user("What was the marker?"));
    const resumeA = prepareChromeConversation(followUp(user("A"), reply("Working", "commentary"), reply("Ready")), "thread-a", connector);
    const resumeB = prepareChromeConversation(followUp(user("B"), reply("Ready")), "thread-b", connector);
    expect(readChromeConversation(directory, resumeA.turn)).toMatchObject(head(firstId));
    expect(readChromeConversation(directory, resumeB.turn)).toMatchObject(head(secondId));
    expect(resumeA.resumeInput?.context.messages).toMatchObject([
      { role: "user", content: "What was the marker?" },
    ]);
    const edited = prepareChromeConversation(followUp(user("A, edited"), reply("Ready")), "thread-a", connector);
    const otherReply = prepareChromeConversation(followUp(user("A"), reply("Different answer")), "thread-a", connector);
    const otherThread = prepareChromeConversation(followUp(user("A"), reply("Ready")), "thread-c", connector);
    for (const item of [edited, otherReply, otherThread]) {
      expect(readChromeConversation(directory, item.turn)).toBeUndefined();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("continuations reopen only canonical regular ChatGPT conversation URLs", () => {
  expect(chromeConversationId(chromeConversationUrl(firstId))).toBe(firstId);
  for (const url of [
    "https://chatgpt.com/",
    `https://chatgpt.com/c/${firstId}?temporary-chat=true`,
    `https://example.com/c/${firstId}`,
    `https://chatgpt.com/share/${firstId}`,
    "https://chatgpt.com/c/%2e%2e",
    "invalid",
  ]) {
    expect(chromeConversationId(url)).toBeUndefined();
  }
});
