import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { atomicWriteFile, currentRuntimeCommand, getConfigDir } from "./config";

export const CHROME_TAB_HOST = "io.github.codex_chatgpt_web.chrome_tab";
export const CHROME_TAB_EXTENSION_ID = "blcdgeaopmcefkghdibmnilmkckjngjh";
export const CHROME_TAB_EXTENSION_ORIGIN = "chrome-extension://" + CHROME_TAB_EXTENSION_ID + "/";

export function chromeTabSocket(home = getConfigDir()): string {
  return join(home, "runtime", "chrome-tab.sock");
}

function shellArgument(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export function chromeTabExtensionPath(): string {
  // In the compiled runtime the extension is a sibling of app/. In a checkout,
  // import.meta.url points into src/, with the same relative layout.
  const path = resolve(dirname(fileURLToPath(import.meta.url)), "..", "chrome-extension");
  if (!existsSync(join(path, "manifest.json"))) throw new Error("The Chrome extension bundle is missing.");
  return path;
}

export function installChromeTabHost(
  settingsDir = process.platform === "darwin"
    ? join(homedir(), "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts")
    : join(homedir(), ".config", "google-chrome", "NativeMessagingHosts"),
  home = getConfigDir(),
  runtimeCommand = currentRuntimeCommand(),
): string {
  if (!["darwin", "linux"].includes(process.platform)) throw new Error("Selected Chrome tabs require macOS or Linux.");
  const launcher = join(home, "bin", CHROME_TAB_HOST);
  const manifestPath = join(settingsDir, CHROME_TAB_HOST + ".json");
  const existing = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : undefined;
  if (existing && (existing.path !== launcher || JSON.stringify(existing.allowed_origins) !== JSON.stringify([CHROME_TAB_EXTENSION_ORIGIN]))) {
    throw new Error("A different Chrome Native Messaging host already owns this name.");
  }
  mkdirSync(settingsDir, { mode: 0o700, recursive: true });
  atomicWriteFile(launcher, "#!/bin/sh\nexec " + [...runtimeCommand, "--home", home, "chrome-native-host"]
    .map(shellArgument).join(" ") + ' "$@"\n', { mode: 0o700 });
  atomicWriteFile(manifestPath, JSON.stringify({
    name: CHROME_TAB_HOST,
    description: "Selected ChatGPT tab connection for Codex Web GPT",
    path: launcher,
    type: "stdio",
    allowed_origins: [CHROME_TAB_EXTENSION_ORIGIN],
  }, null, 2) + "\n", { protectDirectory: false });
  return manifestPath;
}

export function assertPrivateSocket(path: string): void {
  const entry = lstatSync(path);
  const parent = lstatSync(dirname(path));
  const uid = process.getuid?.();
  if (!entry.isSocket() || !parent.isDirectory() || entry.uid !== uid || parent.uid !== uid
    || (entry.mode & 0o077) !== 0 || (parent.mode & 0o077) !== 0) {
    throw new Error("The Chrome tab socket must be owned by this account inside a private directory.");
  }
}

/** The host itself only relays framed messages over this account's private socket. */
export async function runChromeTabNativeHost(origin: string, path = chromeTabSocket()): Promise<void> {
  if (origin !== CHROME_TAB_EXTENSION_ORIGIN) throw new Error("Chrome extension origin is not authorized.");
  assertPrivateSocket(path);
  const socket = createConnection(path);
  await new Promise<void>((resolve, reject) => {
    socket.on("error", reject);
    socket.once("close", resolve);
    process.stdout.once("error", () => socket.destroy());
    process.stdin.pipe(socket);
    socket.pipe(process.stdout, { end: false });
  }).finally(() => {
    process.stdin.unpipe(socket);
    process.stdin.pause();
    socket.destroy();
  });
}

export function nativeFrame(value: unknown, maxBytes: number): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length === 0 || body.length > maxBytes) throw new Error("Chrome message exceeds its frame limit.");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

/** Buffer at most one complete frame, even if a sender fragments a large response. */
export function readNativeFrames(
  stream: Readable, maxBytes: number, onFrame: (message: unknown) => void, onInvalid: () => void,
): void {
  const header = Buffer.alloc(4);
  let headerBytes = 0;
  let body: Buffer | undefined;
  let bodyBytes = 0;
  let invalid = false;
  stream.on("data", (chunk: Buffer) => {
    if (invalid) return;
    let offset = 0;
    try {
      while (offset < chunk.length) {
        if (!body) {
          const copied = chunk.copy(header, headerBytes, offset, offset + 4 - headerBytes);
          offset += copied;
          headerBytes += copied;
          if (headerBytes < 4) return;
          const length = header.readUInt32LE(0);
          if (!length || length > maxBytes) throw new Error("Invalid frame length");
          body = Buffer.alloc(length);
        }
        const copied = chunk.copy(body, bodyBytes, offset, offset + body.length - bodyBytes);
        offset += copied;
        bodyBytes += copied;
        if (bodyBytes === body.length) {
          const message = JSON.parse(body.toString("utf8"));
          body = undefined;
          bodyBytes = 0;
          headerBytes = 0;
          onFrame(message);
        }
      }
    } catch {
      invalid = true;
      onInvalid();
    }
  });
}
