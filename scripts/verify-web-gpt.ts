import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dir, "..");
const browser = process.env.CHATGPT_DOM_TEST_BROWSER || chromium.executablePath();
if (!existsSync(browser)) {
  throw new Error("Install the test browser with bun x --no-install playwright-core install chromium, or set CHATGPT_DOM_TEST_BROWSER.");
}

async function run(args: string[]): Promise<void> {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: root,
    env: { ...process.env, CHATGPT_DOM_TEST_BROWSER: browser },
    stdout: "inherit",
    stderr: "inherit",
  });
  const exit = await child.exited;
  if (exit !== 0) throw new Error(`Web GPT verification failed (${exit}): bun ${args.join(" ")}`);
}

await run(["run", "typecheck"]);
const bridgeTests = [
  "./tests/chrome-conversations.test.ts",
  "./tests/chatgpt-session.test.ts",
  "./tests/chatgpt-web-models.test.ts",
  "./tests/model-catalog.test.ts",
  "./tests/tool-approval-dom.test.ts",
  "./tests/browser-live-progress.test.ts",
  "./tests/browser-turn-binding.test.ts",
  "./tests/browser-response-dom.test.ts",
  "./tests/chatgpt-web-markdown.test.ts",
  "./tests/browser-worker-contract.test.ts",
  "./tests/delivery-timeout.test.ts",
  "./tests/server-compaction.test.ts",
  "./tests/server-lifecycle.test.ts",
  "./tests/server-predictions.test.ts",
  "./tests/chatgpt-web-harness.test.ts",
  "./tests/retained-compaction.test.ts",
  "./tests/service-lifecycle.test.ts",
  "./tests/setup-lifecycle.test.ts",
  "./tests/runtime-layout.test.ts",
  "./tests/tunnel.test.ts",
  "./tests/tunnel-service.test.ts",
];
// These browser picker suites use separate test processes and disposable profiles.
const results = await Promise.allSettled([
  run(["test", ...bridgeTests]),
  run(["test", "./tests/chatgpt-effort-browser.test.ts"]),
  run(["test", "./tests/chatgpt-model-family-browser.test.ts"]),
]);
const failure = results.find(result => result.status === "rejected");
if (failure) throw failure.reason;
if (process.platform === "darwin") {
  await run(["run", "scripts/smoke-chrome-tab.ts"]);
} else {
  console.info("The macOS Native Messaging smoke runs on the macOS CI runner.");
}
