import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromeConversationHash, chromeConversationUrl } from "../src/adapters/chatgpt-web/chrome-conversations";
import { chromeTabStatus } from "../src/chrome-tab-broker";
import { getConfigDir, loadConfig } from "../src/config";
import { augmentNativeModelCatalog } from "../src/model-catalog";

const codex = process.argv[2] ?? (process.platform === "darwin"
  ? "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"
  : "codex");
const config = loadConfig();
assert(config.browserHost === "chrome-tab" && !config.useTemporaryChats && !config.experimentalFreshConversationPerTurn,
  "The live test requires a selected Chrome tab configured with --ordinary-chats --retained-conversation.");
assert(config.solAvailable, "The live test requires GPT-6.2 (Web) availability.");
const origin = `http://${config.host}:${config.port}`;
const workspace = mkdtempSync(join(tmpdir(), "codex-chrome-history-smoke-"));
const catalogPath = join(workspace, "model-catalog.json");
const model = "chatgpt-web/gpt-6.2-sol";
const modelOptions = [
  "--ignore-user-config", "--skip-git-repo-check", "--json", "--model", model,
  "-c", `openai_base_url=${JSON.stringify(origin + "/v1")}`,
  "-c", `model_catalog_json=${JSON.stringify(catalogPath)}`,
  "-c", 'model_reasoning_effort="medium"', "-c", 'web_search="disabled"',
];

async function waitForIdle() {
  const deadline = Date.now() + 30_000;
  do {
    const tab = await chromeTabStatus();
    assert(tab.bound, "Connect an idle ChatGPT tab with the Web GPT Chrome extension before running the live test.");
    const response = await fetch(origin + "/healthz", { signal: AbortSignal.timeout(3_000) });
    assert(response.ok, `Responses health check failed (${response.status}).`);
    const health = await response.json() as { active_http_turns: number; active_browser_turns: number };
    if (!tab.busy && !health.active_http_turns && !health.active_browser_turns) return;
    await Bun.sleep(350);
  } while (Date.now() < deadline);
  throw new Error("Web GPT did not become idle within 30 seconds.");
}

interface CodexEvent {
  type: string;
  thread_id?: string;
  item?: { type: string; text?: string };
  error?: { message: string };
}

async function runTurn(label: string, prompt: string, answer: string, thread?: string) {
  await waitForIdle();
  const command = [codex, "exec", "--sandbox", "read-only", "--cd", workspace,
    ...(thread ? ["resume"] : []), ...modelOptions, ...(thread ? [thread] : []), prompt];
  const child = Bun.spawn(command, { cwd: workspace, stdout: "pipe", stderr: "pipe", timeout: 180_000 });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  const events = stdout.split("\n").filter(Boolean).map(line => JSON.parse(line) as CodexEvent);
  const failure = events.find(event => event.type === "turn.failed")?.error?.message;
  assert.equal(exit, 0, `${label} failed: ${failure ?? stderr.trim().slice(-800)}`);
  assert(events.some(event => event.type === "turn.completed"), `${label} did not complete`);
  const threadId = events.find(event => event.type === "thread.started")?.thread_id;
  assert(threadId && (thread === undefined || threadId === thread), `${label} changed Codex thread`);
  const text = events.findLast(event => event.type === "item.completed" && event.item?.type === "agent_message")?.item?.text;
  assert.equal(text?.trim(), answer, `${label} did not return its own test marker`);
  await waitForIdle();
  const key = chromeConversationHash(JSON.stringify([config.automaticAppName, threadId]));
  const stored: { conversationId: string } = JSON.parse(
    readFileSync(join(getConfigDir(), "runtime", "chrome-conversations", `${key}.json`), "utf8"),
  );
  const webChat = chromeConversationUrl(stored.conversationId);
  console.info(`${label} passed`);
  return { threadId, webChat };
}

try {
  const bundled = Bun.spawnSync([codex, "debug", "models", "--bundled"], { timeout: 15_000 });
  assert.equal(bundled.exitCode, 0, bundled.stderr.toString());
  writeFileSync(catalogPath, JSON.stringify(augmentNativeModelCatalog(JSON.parse(bundled.stdout.toString()), config)));
  const markerA = `birch-${randomBytes(6).toString("hex")}`;
  const markerB = `larch-${randomBytes(6).toString("hex")}`;
  const initial = (marker: string) => `Synthetic integration test. For this conversation only, the marker is ${marker}. Reply with exactly READY. Do not use tools or update lasting memory.`;
  const followUp = "Reply with only the exact test marker from the first message of this conversation. Do not use tools.";
  console.info("Testing GPT-6.2 (Web) across two regular ChatGPT chats. The chats will appear in your history.");
  const a = await runTurn("A1", initial(markerA), "READY");
  const b = await runTurn("B1", initial(markerB), "READY");
  assert.notEqual(a.threadId, b.threadId, "Codex chats overlapped");
  assert.notEqual(a.webChat, b.webChat, "Web chats overlapped");
  const aNext = await runTurn("A2", followUp, markerA, a.threadId);
  assert.equal(aNext.webChat, a.webChat, "Switching back to A created another web chat");
  const bNext = await runTurn("B2", followUp, markerB, b.threadId);
  assert.equal(bNext.webChat, b.webChat, "Switching back to B created another web chat");
  console.info("Chrome history smoke passed: A → B → A → B reused two separate web chats.");
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
