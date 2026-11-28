import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, createConnection, type Socket } from "node:net";
import { dirname } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { ChatGptWebAdapterError } from "./adapters/chatgpt-web/adapter-error";
import { assertPrivateSocket, chromeTabSocket, nativeFrame, readNativeFrames } from "./chrome-native-host";

const TO_CHROME_LIMIT = 1024 * 1024;
const CDP_MESSAGE_LIMIT = 64 * 1024 * 1024;
const RPC_TIMEOUT = 15_000;
const CDP_TAB_SESSION = "selected-chatgpt-tab";
const CDP_CLIENT_SCOPE = "selected-tab-client-scope";
const CDP_OBSERVER_SESSION = "selected-tab-network-observer";
const OBSERVER_COMMANDS = new Set(["Page.getFrameTree", "Network.enable", "Network.streamResourceContent",
  "Network.getResponseBody", "Runtime.runIfWaitingForDebugger"]);

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function chatGptPage(value: unknown): boolean {
  try { return typeof value === "string" && new URL(value).origin === "https://chatgpt.com"; }
  catch { return false; }
}

class TabConnection {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: Timer }>();
  onEvent?: (method: string, params: unknown) => void;

  constructor(readonly socket: Socket) {}

  write(value: unknown): void {
    this.socket.write(nativeFrame(value, TO_CHROME_LIMIT));
  }

  private writeRequest(request: object): void {
    const data = JSON.stringify(request);
    const bytes = Buffer.byteLength(data);
    if (bytes <= TO_CHROME_LIMIT) {
      this.write(request);
      return;
    }
    if (bytes > CDP_MESSAGE_LIMIT) throw new Error("The Chrome tab command exceeds its message limit.");
    // Native Messaging caps each host-to-Chrome frame at 1 MiB. String slices
    // leave room for the largest JSON escapes and preserve the original payload.
    const partSize = 128 * 1024;
    for (let start = 0; start < data.length; start += partSize) {
      this.write({ type: "request-part", data: data.slice(start, start + partSize),
        final: start + partSize >= data.length });
    }
  }

  request(action: "attach" | "detach" | "cdp", command: Record<string, unknown> = {}): Promise<unknown> {
    if (this.socket.destroyed) return Promise.reject(new Error("The Chrome tab disconnected."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("The Chrome extension did not answer in time."));
        this.socket.destroy();
      }, RPC_TIMEOUT);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try { this.writeRequest({ type: "request", id, action, ...command }); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  receive(message: Record<string, unknown>): void {
    if (message.type === "event" && typeof message.method === "string") {
      this.onEvent?.(message.method, message.params);
    }
    if (message.type !== "result" || typeof message.id !== "number") return;
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    this.pending.delete(message.id);
    if (typeof message.error === "string") waiting.reject(new Error(message.error));
    else waiting.resolve(message.result);
  }

  close(): void {
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error("The Chrome tab disconnected."));
    }
    this.pending.clear();
  }
}

export interface ChromeTabLease {
  page: Page;
  release(): Promise<void>;
}

function tabUnavailable(message: string, cause?: unknown): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(message, {
    status: 409, errorType: "invalid_request_error", code: "chatgpt_selected_tab_unavailable", retryable: false, cause,
  });
}

export class ChromeTabBroker {
  private bound?: TabConnection;
  private leased = false;
  private readonly sockets = new Set<Socket>();
  private readonly server = createServer(socket => this.accept(socket));

  constructor(readonly path: string) {}

  async start(): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    if (existsSync(this.path)) {
      assertPrivateSocket(this.path);
      // Remove a stale socket only after the OS confirms that nobody is listening.
      const stale = await new Promise<boolean>((resolve, reject) => {
        const probe = createConnection(this.path);
        probe.once("connect", () => { probe.destroy(); resolve(false); });
        probe.once("error", error => {
          if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") resolve(true);
          else reject(error);
        });
      });
      if (!stale) throw new Error("A Chrome tab broker already owns this socket.");
      unlinkSync(this.path);
    }
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.path, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    try {
      chmodSync(this.path, 0o600);
      assertPrivateSocket(this.path);
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    const tab = new TabConnection(socket);
    const handshake = setTimeout(() => socket.destroy(), 3_000);
    handshake.unref();
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(handshake);
      this.sockets.delete(socket);
      if (this.bound === tab) this.bound = undefined;
      tab.close();
    });
    readNativeFrames(socket, CDP_MESSAGE_LIMIT, raw => {
      const msg = object(raw);
      if (!msg) { socket.destroy(); return; }
      if (tab === this.bound) { tab.receive(msg); return; }
      if (msg.type === "status") {
        socket.end(nativeFrame({ bound: this.bound !== undefined, busy: this.leased }, TO_CHROME_LIMIT));
        return;
      }
      if (this.bound || msg.type !== "bind" || msg.protocol !== 1 || !chatGptPage(msg.url)) {
        socket.destroy();
        return;
      }
      clearTimeout(handshake);
      this.bound = tab;
      tab.write({ type: "bound" });
    }, () => socket.destroy());
  }

  async acquire(signal?: AbortSignal): Promise<ChromeTabLease> {
    signal?.throwIfAborted();
    const tab = this.bound;
    if (!tab) throw tabUnavailable("Select an authenticated ChatGPT tab with the Web GPT Chrome extension.");
    if (this.leased) throw tabUnavailable("The selected Chrome tab is already running a Web GPT task.");
    this.leased = true;
    let browser: Browser | undefined;
    let stopRelay: (() => void) | undefined;
    let attached = false;
    const release = async () => {
      // Disconnect Playwright before detaching the Chrome debugger. Closing a CDP
      // connection here closes its transport, rather than the physical tab.
      tab.onEvent = undefined;
      try {
        if (browser) await browser.close().catch(() => {});
        stopRelay?.();
        if (attached) await tab.request("detach").catch(() => {});
      } finally {
        this.leased = false;
      }
    };
    try {
      const target = object(await tab.request("attach"));
      attached = true;
      signal?.throwIfAborted();
      if (!target || typeof target.targetId !== "string" || !chatGptPage(target.url)) {
        throw new Error("Chrome did not confirm the selected ChatGPT page.");
      }
      const relay = singleTabRelay(tab, { targetId: target.targetId, url: target.url as string });
      stopRelay = relay.stop;
      browser = await chromium.connectOverCDP(relay.endpoint, { timeout: RPC_TIMEOUT, noDefaults: true });
      signal?.throwIfAborted();
      const pages = browser.contexts().flatMap(context => context.pages());
      if (pages.length !== 1 || !chatGptPage(pages[0]!.url())) {
        throw new Error("Playwright did not confirm exactly one selected ChatGPT page.");
      }
      let released: Promise<void> | undefined;
      return { page: pages[0]!, release: () => released ??= release() };
    } catch (error) {
      await release();
      signal?.throwIfAborted();
      throw tabUnavailable("Web GPT could not open the selected ChatGPT tab. Check the Chrome extension and reconnect the tab.", error);
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}

/** Expose a synthetic browser with one target, not Chrome's real browser-level CDP endpoint. */
function singleTabRelay(tab: TabConnection, target: { targetId: string; url: string }) {
  const path = "/" + crypto.randomUUID();
  const targetInfo = { ...target, browserContextId: "selected-tab-context", type: "page", title: "ChatGPT",
    attached: true, canAccessOpener: false };
  let upgraded = false;
  let announced = false;
  let observing = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, owner) {
      if (!upgraded && new URL(req.url).pathname === path && !req.headers.has("origin")
        && owner.upgrade(req)) { upgraded = true; return undefined; }
      return new Response(null, { status: 404 });
    },
    websocket: {
      maxPayloadLength: CDP_MESSAGE_LIMIT,
      open(ws) {
        tab.onEvent = (method, params) => {
          ws.send(JSON.stringify({ sessionId: CDP_TAB_SESSION, method, params }));
          if (observing && method.startsWith("Network.")) {
            ws.send(JSON.stringify({ sessionId: CDP_OBSERVER_SESSION, method, params }));
          }
        };
      },
      async message(ws, data) {
        let msg: Record<string, unknown> | undefined;
        try { msg = object(JSON.parse(data.toString())); }
        catch { ws.close(); return; }
        if (!msg || !Number.isSafeInteger(msg.id) || typeof msg.method !== "string") { ws.close(); return; }
        const { id, method, sessionId, params } = msg;
        try {
          let result: unknown = {};
          if (sessionId === undefined && method === "Browser.getVersion") {
            result = { protocolVersion: "1.3", product: "Chrome/136.0.0.0", userAgent: "Chrome" };
          } else if (sessionId === undefined && method === "Target.setAutoAttach") {
            if (!announced) {
              announced = true;
              ws.send(JSON.stringify({ method: "Target.attachedToTarget",
                params: { sessionId: CDP_TAB_SESSION, targetInfo, waitingForDebugger: false } }));
            }
          } else if (sessionId === undefined && method === "Target.getTargetInfo") {
            result = { targetInfo };
          } else if (sessionId === undefined && method === "Target.attachToBrowserTarget") {
            // Playwright's attachment observer opens a separate CDP client. Give it a
            // synthetic scope that can only subscribe to this tab's network events.
            result = { sessionId: CDP_CLIENT_SCOPE };
          } else if (sessionId === CDP_CLIENT_SCOPE && method === "Target.attachToTarget"
            && object(params)?.targetId === target.targetId && !observing) {
            observing = true;
            result = { sessionId: CDP_OBSERVER_SESSION };
          } else if (sessionId === CDP_CLIENT_SCOPE && method === "Target.detachFromTarget"
            && object(params)?.sessionId === CDP_OBSERVER_SESSION) {
            observing = false;
          } else if (sessionId === CDP_OBSERVER_SESSION && observing && OBSERVER_COMMANDS.has(method)) {
            result = await tab.request("cdp", { method, params });
          } else if (sessionId === CDP_TAB_SESSION) {
            // In-page auto-attach would grant other targets, such as child workers, to the client.
            if (method !== "Target.setAutoAttach") result = await tab.request("cdp", { method, params });
          } else {
            throw new Error("The Chrome bridge exposes only the selected tab.");
          }
          ws.send(JSON.stringify({ id, sessionId, result }));
        } catch (error) {
          ws.send(JSON.stringify({ id, sessionId, error: {
            code: -32000, message: error instanceof Error ? error.message : "Chrome tab command failed",
          } }));
        }
      },
    },
  });
  const onDisconnect = () => server.stop(true);
  tab.socket.once("close", onDisconnect);
  return {
    endpoint: "ws://127.0.0.1:" + server.port + path,
    stop: () => {
      tab.socket.off("close", onDisconnect);
      server.stop(true);
    },
  };
}

let broker: ChromeTabBroker | undefined;

export async function startChromeTabBroker(path = chromeTabSocket()): Promise<ChromeTabBroker> {
  const next = new ChromeTabBroker(path);
  await next.start();
  broker = next;
  return next;
}

export function acquireChromeTab(signal?: AbortSignal): Promise<ChromeTabLease> {
  if (!broker) throw tabUnavailable("The selected Chrome tab service is not running.");
  return broker.acquire(signal);
}

export async function chromeTabStatus(path = chromeTabSocket()): Promise<{ bound: boolean; busy: boolean }> {
  assertPrivateSocket(path);
  const socket = createConnection(path);
  return await new Promise<{ bound: boolean; busy: boolean }>((resolve, reject) => {
    socket.setTimeout(3_000, () => socket.destroy(new Error("Chrome tab status timed out.")));
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("Chrome tab status ended without a reply.")));
    socket.once("connect", () => socket.write(nativeFrame({ type: "status" }, TO_CHROME_LIMIT)));
    readNativeFrames(socket, TO_CHROME_LIMIT, msg => {
      const status = object(msg);
      if (typeof status?.bound !== "boolean" || typeof status.busy !== "boolean") reject(new Error("Invalid Chrome tab status."));
      else resolve({ bound: status.bound, busy: status.busy });
    }, () => reject(new Error("Invalid Chrome tab status frame.")));
  }).finally(() => socket.destroy());
}
