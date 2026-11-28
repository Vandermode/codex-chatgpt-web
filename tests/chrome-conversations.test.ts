import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { ChatGptBrowserWorker, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import {
  chromeConversationHash, chromeConversationId, chromeConversationUrl,
  prepareChromeConversation, readChromeConversation, saveChromeConversation,
} from "../src/adapters/chatgpt-web/chrome-conversations";
import { parseRequest } from "../src/responses/parser";
import { compileChatGptWebPrompt } from "../src/adapters/chatgpt-web/prompt";

const firstId = "01384927-d34d-4f10-9bf2-ca8214f1c391";
const secondId = "02863475-062c-4bbd-9296-57acfe73cc9a";
const connector = "Codex Native2";
const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const reply = (text: string, phase = "final_answer") => ({
  type: "message", role: "assistant", phase, content: [{ type: "output_text", text }],
});
const request = (...input: unknown[]) => parseRequest({ model: "gpt-5.6-sol", input });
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
    const prompt = compileChatGptWebPrompt(resumeA.resumeInput!,
      { localToolsEnabled: false, solAvailable: true, proAvailable: false },
      undefined, { resumeCodexConversation: true });
    expect(prompt.text).toContain("Read it together with the earlier Codex context blocks and replies");
    expect(prompt.text).toContain("The continuation of the task context is complete.");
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

const browserPath = process.env.CHATGPT_DOM_TEST_BROWSER;
test.skipIf(!browserPath)("the Chrome worker switches A, B, A and waits for a saved answer to hydrate", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-chrome-reopen-"));
  const previousHome = process.env.CODEX_CHATGPT_WEB_HOME;
  process.env.CODEX_CHATGPT_WEB_HOME = home;
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage();
  try {
    const directory = join(home, "runtime", "chrome-conversations");
    const worker = Object.create(ChatGptBrowserWorker.prototype) as {
      runChromeTurn(turn: BrowserTurn, page: Page): Promise<string>;
      runBrowserTurn(turn: BrowserTurn, surface: undefined, page: Page, reused?: boolean): Promise<string>;
    };
    worker.runBrowserTurn = async (_turn, _surface, selected, reused) => {
      expect(selected).toBe(page);
      expect(reused).toBe(true);
      return selected.url();
    };
    await page.route("https://chatgpt.com/**", route => {
      const id = chromeConversationId(route.request().url());
      const author = id === firstId ? "A" : "B";
      return route.fulfill({ contentType: "text/html", body: `
        <div data-turn-key="${author}">
          <div data-user-message-bubble>Remember marker ${author}</div>
          <div data-content-search-unit-key="answer">
            <h4 data-conversation-role="assistant"></h4>
            <div data-markdown-text-style="assistant-message"></div>
          </div>
        </div>
        <textarea id="prompt-textarea"></textarea>
        <script>setTimeout(() => {
          document.querySelector('[data-markdown-text-style]').innerHTML = '<p>Ready ${author}</p>';
        }, 350)</script>` });
    });
    const turns = [firstId, secondId].map((id, index) => {
      const label = index === 0 ? "A" : "B";
      const threadId = `thread-${label}`;
      const saved = prepareChromeConversation(request(user(label)), threadId, connector);
      saveChromeConversation(directory, saved.turn, {
        conversationId: id, user: `group:user:${label}`, assistant: `group:assistant:${label}`,
        visibleAnswerHash: chromeConversationHash(`Ready ${label}`),
      }, `Ready ${label}`);
      const resumed = prepareChromeConversation(request(user(label), reply(`Ready ${label}`), user("Continue")), threadId, connector);
      return { id, resumed };
    });
    for (const { id, resumed } of [turns[0]!, turns[1]!, turns[0]!]) {
      const context = compileChatGptWebPrompt(resumed.resumeInput!,
        { localToolsEnabled: false, solAvailable: true, proAvailable: false });
      const prepare = async () => ({ ...context, release: () => {} });
      expect(await worker.runChromeTurn({
        traceId: "chrome-reopen-fixture", modelId: "gpt-5.6-sol",
        capabilities: { localToolsEnabled: false, solAvailable: true, proAvailable: false },
        chromeConversation: resumed.turn, prepare, prepareResume: prepare, onTextDelta: () => {},
      }, page)).toBe(chromeConversationUrl(id));
    }
  } finally {
    await browser.close();
    if (previousHome === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME;
    else process.env.CODEX_CHATGPT_WEB_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
}, 10_000);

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
