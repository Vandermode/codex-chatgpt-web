import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../../config";
import type { CodexMessage, CodexParsedRequest } from "../../types";
import { retainedConversationResumeRequest } from "./conversation-key";

export interface ChromeConversationHead {
  conversationId: string;
  user: string;
  assistant: string;
  visibleAnswerHash: string;
}

interface ChromeConversationRecord extends ChromeConversationHead {
  historyHash: string;
}

export interface ChromeConversationTurn {
  key: string;
  priorHistoryHash?: string;
  completedHistoryHash(answer: string): string;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digest = /^[a-f0-9]{64}$/;

export function chromeConversationHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function chromeConversationId(url: string): string | undefined {
  const page = URL.parse(url);
  if (page?.origin !== "https://chatgpt.com" || page.searchParams.has("temporary-chat")) return undefined;
  const id = page.pathname.match(/^\/c\/([^/]+)\/?$/)?.[1];
  return id && uuid.test(id) ? id : undefined;
}

export function chromeConversationUrl(id: string): string {
  if (!uuid.test(id)) throw new Error("Invalid ChatGPT conversation ID");
  return `https://chatgpt.com/c/${id}`;
}

function conversationHistory(messages: CodexMessage[]): unknown[] {
  return messages.flatMap<unknown>(message => {
    if (message.role === "assistant" && message.phase !== "commentary") {
      const text = message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("").trim();
      return text ? [{ role: "assistant", text }] : [];
    }
    if (message.role === "user" || message.role === "agentMessage") {
      const { timestamp: _timestamp, ...content } = message;
      return [content];
    }
    // Codex can regroup tool calls, outputs and commentary into separate Responses rounds.
    // The browser already carries their results. Hash the stable dialogue prefix.
    return [];
  });
}

export function prepareChromeConversation(
  parsed: CodexParsedRequest,
  threadId: string,
  connector: string,
): { turn: ChromeConversationTurn; resumeInput?: CodexParsedRequest } {
  const resumeInput = retainedConversationResumeRequest(parsed);
  const messages = parsed.context.messages;
  const history = conversationHistory(messages);
  const prior = resumeInput ? conversationHistory(messages.slice(0, messages.length - resumeInput.context.messages.length)) : undefined;
  return {
    turn: {
      key: chromeConversationHash(JSON.stringify([connector, threadId])),
      ...(prior ? { priorHistoryHash: chromeConversationHash(JSON.stringify(prior)) } : {}),
      completedHistoryHash(answer) {
        return chromeConversationHash(JSON.stringify([...history, { role: "assistant", text: answer.trim() }]));
      },
    },
    ...(resumeInput ? { resumeInput } : {}),
  };
}

function recordPath(directory: string, key: string): string {
  if (!digest.test(key)) throw new Error("Invalid Codex conversation key");
  return join(directory, `${key}.json`);
}

export function readChromeConversation(
  directory: string,
  turn: ChromeConversationTurn,
): ChromeConversationRecord | undefined {
  if (!turn.priorHistoryHash) return undefined;
  try {
    const record = JSON.parse(readFileSync(recordPath(directory, turn.key), "utf8")) as Partial<ChromeConversationRecord> | null;
    if (!record || record.historyHash !== turn.priorHistoryHash
      || typeof record.conversationId !== "string" || !uuid.test(record.conversationId)
      || typeof record.user !== "string" || !record.user
      || typeof record.assistant !== "string" || !record.assistant
      || typeof record.visibleAnswerHash !== "string" || !digest.test(record.visibleAnswerHash)) return undefined;
    return record as ChromeConversationRecord;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("[chatgpt-web] could not read the selected Chrome conversation checkpoint");
    }
  }
}

export function saveChromeConversation(
  directory: string,
  turn: ChromeConversationTurn,
  head: ChromeConversationHead,
  answer: string,
): void {
  atomicWriteFile(recordPath(directory, turn.key), JSON.stringify({
    ...head,
    historyHash: turn.completedHistoryHash(answer),
  }), { durable: true });
}
