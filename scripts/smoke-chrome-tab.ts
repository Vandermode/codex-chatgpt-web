import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium, type BrowserContext, type Worker } from "playwright-core";
import { observeChatGptAttachmentUploads } from "../src/adapters/chatgpt-web/attachment-upload";
import { ChatGptBrowserWorker, resolveChatGptToolConfirmation } from "../src/adapters/chatgpt-web/browser-worker";
import { TurnBroker } from "../src/adapters/chatgpt-web/turn-broker";
import { CHROME_TAB_EXTENSION_ID, CHROME_TAB_HOST, chromeTabExtensionPath, chromeTabSocket, installChromeTabHost } from "../src/chrome-native-host";
import { type ChromeTabBroker, chromeTabStatus, startChromeTabBroker } from "../src/chrome-tab-broker";

// Use playwright chromium (Chrome for Testing) and an isolated profile. Route all
// site traffic to a fixture so this needs neither a real account nor its cookies.
assert.equal(process.platform, "darwin", "This smoke test expects macOS Chrome for Testing.");
const executable = process.env.CHATGPT_DOM_TEST_BROWSER || chromium.executablePath();
assert.match(executable, /Google Chrome for Testing\.app/);
const work = mkdtempSync("/tmp/codex-web-tab-");
let broker: ChromeTabBroker | undefined;
let context: BrowserContext | undefined;
const toolSocket = join(work, "runtime", "tool-test.sock");
const toolBroker = TurnBroker.forSocket(toolSocket);
const mcp = new Client({ name: "chrome-tab-smoke", version: "1.0.0" });
let token: string;
const wait = async (condition: () => Promise<boolean>, name: string) => {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + name);
    await Bun.sleep(100);
  }
};

async function clickExtension(worker: Worker, url: string): Promise<void> {
  await worker.evaluate(async (targetUrl: string) => {
    // The test-only host permission supplies tab metadata in lieu of chrome.action's
    // real user gesture. The same action handler is invoked as in the shipped code.
    const fixture = globalThis as unknown as {
      chrome: { tabs: { query(filter: object): Promise<Array<{ url: string }>> } };
      testClick(tab: { url: string }): void;
    };
    const tab = (await fixture.chrome.tabs.query({})).find(entry => entry.url === targetUrl);
    if (!tab) throw new Error("Fixture tab is missing.");
    fixture.testClick(tab);
  }, url);
}

try {
  const extension = join(work, "extension");
  cpSync(chromeTabExtensionPath(), extension, { recursive: true });
  const manifestPath = join(extension, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.host_permissions = ["https://chatgpt.com/*"];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const scriptPath = join(extension, "background.js");
  writeFileSync(scriptPath, readFileSync(scriptPath, "utf8")
    .replace("void chrome.runtime.lastError;", "globalThis.testLastError = chrome.runtime.lastError?.message;")
    + "\nglobalThis.testClick = bindTab;\n");
  const cli = join(import.meta.dir, "..", "src", "cli.ts");
  const settings = join(work, "profile", "NativeMessagingHosts");
  const hostManifest = installChromeTabHost(settings, work, [process.execPath, "run", cli]);
  const host = JSON.parse(readFileSync(hostManifest, "utf8")).path;
  const hostLog = join(work, "host-error.log");
  writeFileSync(host, readFileSync(host, "utf8").trimEnd() + ` 2>"${hostLog}"\n`);
  const selectedTabBroker = broker = await startChromeTabBroker(chromeTabSocket(work));
  const cwd = realpathSync(work);
  token = await toolBroker.register({
    cwd, roots: [cwd], writableRoots: [], sandboxPolicy: { type: "readOnly", networkAccess: false },
    tools: [{ name: "exec_command", description: "Run the fixture command", parameters: { type: "object" } }],
  }, 45_000, "chrome-tab-fixture");
  await mcp.connect(new StdioClientTransport({
    command: process.execPath, args: ["run", cli, "mcp", "--broker-socket", toolSocket], stderr: "pipe",
  }));
  assert.deepEqual(await chromeTabStatus(selectedTabBroker.path), { bound: false, busy: false });
  context = await chromium.launchPersistentContext(join(work, "profile"), {
    executablePath: executable,
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [
      "--disable-extensions-except=" + extension,
      "--load-extension=" + extension,
      "--host-resolver-rules=MAP chatgpt.com ~NOTFOUND, MAP example.net ~NOTFOUND",
    ],
  });
  await context.route("https://chatgpt.com/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/backend-api/files/process_upload_stream") {
      return route.fulfill({ contentType: "text/plain", body: '{"event":"file.processing.completed"}\n' });
    }
    if (path === "/fixture/pwd") {
      return route.fulfill({ contentType: "text/plain", body: JSON.stringify(await mcp.callTool({
        name: "codex_tool_call",
        arguments: { turn_token: token, wire_name: "exec_command", arguments: { cmd: "pwd" } },
      })) });
    }
    return route.fulfill({
      contentType: "text/html",
      headers: { "cache-control": "no-store" },
      body: '<form><textarea aria-label="Message" id="prompt-textarea"></textarea>'
        + '<button type="button">Send</button><output></output><input type="file"></form>'
        + '<section data-codex-approval-surface="true"><div role="alert"><p>Allow ChatGPT to use Codex Native2?</p>'
        + '<button>Deny</button><div><button id="allow">Allow once</button>'
        + '<button aria-label="Approval options">Options</button></div></div></section>'
        + '<script>document.querySelector("button").onclick = () => { document.querySelector("output").textContent = '
        + '"Echo: " + document.querySelector("textarea").value; document.querySelector("textarea").value = ""; };'
        + 'document.querySelector("#allow").onclick = async event => { document.body.dataset.allowed = "true";'
        + 'event.currentTarget.closest("section").remove();'
        + 'document.querySelector("output").textContent = (await (await fetch("/fixture/pwd")).json()).structuredContent.output; };'
        + 'document.querySelector("input").onchange = () => fetch("/backend-api/files/process_upload_stream", { '
        + 'method: "POST", headers: {"content-type":"application/json"}, '
        + 'body: JSON.stringify({file_name: document.querySelector("input").files[0].name}) });</script>',
    });
  });
  const origin = "https://chatgpt.com";
  const selectedUrl = origin + "/selected";
  const selected = context.pages()[0]!;
  const other = await context.newPage();
  await Promise.all([selected.goto(selectedUrl), other.goto(origin + "/other")]);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", { timeout: 10_000 });
  assert.equal(new URL(worker.url()).hostname, CHROME_TAB_EXTENSION_ID);
  await clickExtension(worker, selectedUrl);
  try {
    await wait(async () => {
      const error = await worker.evaluate(() => (globalThis as { testLastError?: string }).testLastError);
      if (error) throw new Error("Chrome Native Messaging: " + error);
      return (await chromeTabStatus(selectedTabBroker.path)).bound;
    }, "native extension connection");
  } catch (error) {
    if (existsSync(hostLog)) console.error(readFileSync(hostLog, "utf8"));
    throw error;
  }
  for (const task of ["first", "second"]) {
    const lease = await selectedTabBroker.acquire();
    try {
      assert.equal(lease.page.context().pages().length, 1);
      assert.equal(lease.page.url(), selected.url());
      assert.deepEqual(await chromeTabStatus(selectedTabBroker.path), { bound: true, busy: true });
      await assert.rejects(selectedTabBroker.acquire(), /already running/);
      await assert.rejects(lease.page.goto("https://example.net/"), /only within ChatGPT/);
      await lease.page.goto(origin + "/?temporary-chat=true");
      assert.equal(await lease.page.locator("output").textContent(), "");
      await lease.page.getByRole("textbox").fill(task);
      await lease.page.getByRole("button", { name: "Send" }).click();
      assert.equal(await lease.page.locator("output").textContent(), "Echo: " + task);
      assert.equal(await other.locator("output").textContent(), "");
      if (task === "second") {
        const upload = await observeChatGptAttachmentUploads(lease.page, ["fixture.txt"]);
        try {
          await lease.page.locator("input[type=file]").setInputFiles({
            name: "fixture.txt", mimeType: "text/plain", buffer: Buffer.alloc(1_500_000, "x"),
          });
          await upload.wait(AbortSignal.timeout(10_000));
        } finally {
          await upload.dispose();
        }
        const pending = Promise.withResolvers<void>();
        const approval = resolveChatGptToolConfirmation(lease.page, "Codex Native2", false, undefined, 10_000,
          undefined, async waiting => { if (waiting) pending.resolve(); });
        await pending.promise;
        assert.equal(await lease.page.locator("body").getAttribute("data-allowed"), null);
        await lease.page.getByRole("button", { name: "Allow once", exact: true }).click();
        assert.equal(await approval, true);
        const [call] = await toolBroker.nextToolBatch(token, AbortSignal.timeout(10_000));
        assert.equal(call?.wireName, "exec_command");
        assert.deepEqual(call.arguments, { cmd: "pwd" });
        // The fixture's outer tool runner accepts a single, fixed read-only command.
        const result = Bun.spawnSync(["/bin/pwd"], { cwd });
        assert.equal(result.exitCode, 0);
        const output = result.stdout.toString().trim();
        toolBroker.completeTool(token, call.callId, {
          content: [{ type: "text", text: output }], structuredContent: { output },
        });
        await lease.page.locator("output").getByText(cwd, { exact: true }).waitFor({ timeout: 10_000 });
      }
    } finally {
      await lease.release();
    }
    assert.deepEqual(await chromeTabStatus(selectedTabBroker.path), { bound: true, busy: false });
    assert.equal(selected.isClosed(), false);
  }
  const browserWorker = ChatGptBrowserWorker.forProvider({
    baseUrl: "https://chatgpt.com", adapter: "chatgpt-web",
    chatgptWeb: { browserHost: "chrome-tab", useTemporaryChats: true },
  });
  await selected.getByRole("textbox").fill("unsent personal draft");
  await assert.rejects(browserWorker.inspectSession(false), { code: "chatgpt_selected_tab_busy" });
  assert.equal(await selected.getByRole("textbox").inputValue(), "unsent personal draft");
  await selected.getByRole("textbox").clear();
  assert.deepEqual(await browserWorker.inspectSession(false), {
    authenticated: true, newChat: true, url: origin + "/?temporary-chat=true",
  });
  await clickExtension(worker, selected.url());
  await wait(async () => !(await chromeTabStatus(selectedTabBroker.path)).bound, "extension disconnect");
  await assert.rejects(selectedTabBroker.acquire(), /Select an authenticated ChatGPT tab/);
  assert.equal(selected.isClosed(), false);
  assert.equal(other.isClosed(), false);
  console.log("PASS: Chrome Native Messaging, tab reuse, cross-site rejection, attachments, manual approval, MCP round trip with local pwd, and disconnect.");
} finally {
  await context?.close();
  await mcp.close();
  await toolBroker.close();
  await broker?.close();
  rmSync(work, { recursive: true, force: true });
}
