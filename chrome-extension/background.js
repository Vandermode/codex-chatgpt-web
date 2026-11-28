/* Chrome binds this worker only after an explicit click on the extension action. */
const CHATGPT_ORIGIN = "https://chatgpt.com";
const NATIVE_HOST = "io.github.codex_chatgpt_web.chrome_tab";
const MAX_COMMAND_CHARS = 64 * 1024 * 1024;

// Deliberately omit browser-level commands, cookie reads and arbitrary target attachment.
const PAGE_COMMANDS = new Set([
  "Runtime.enable", "Runtime.evaluate", "Runtime.callFunctionOn", "Runtime.getProperties",
  "Runtime.releaseObject", "Runtime.releaseObjectGroup", "Runtime.runIfWaitingForDebugger",
  "Page.enable", "Page.getFrameTree", "Page.setLifecycleEventsEnabled", "Page.createIsolatedWorld",
  "Page.addScriptToEvaluateOnNewDocument", "Page.removeScriptToEvaluateOnNewDocument",
  "Page.navigate", "Page.stopLoading", "Page.getLayoutMetrics", "Page.captureScreenshot",
  "Log.enable", "Network.enable", "Network.getResponseBody", "Network.streamResourceContent",
  "DOM.enable", "DOM.getDocument", "DOM.describeNode", "DOM.resolveNode", "DOM.requestNode",
  "DOM.getContentQuads", "DOM.scrollIntoViewIfNeeded", "DOM.getFrameOwner", "DOM.focus",
  "DOM.setFileInputFiles", "DOM.getBoxModel", "DOM.getNodeForLocation",
  "Input.dispatchKeyEvent", "Input.dispatchMouseEvent", "Input.dispatchTouchEvent", "Input.insertText",
  "Input.imeSetComposition",
]);

let binding;

function isChatGptUrl(value) {
  try { return new URL(value).origin === CHATGPT_ORIGIN; }
  catch { return false; }
}

function setIndicator(tabId, text, title) {
  void chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  void chrome.action.setTitle({ tabId, title }).catch(() => {});
}

async function requireSelectedTab(state) {
  if (binding !== state) throw new Error("The Chrome tab is no longer connected.");
  const tab = await chrome.tabs.get(state.tabId);
  if (!isChatGptUrl(tab.url) || (tab.pendingUrl && !isChatGptUrl(tab.pendingUrl))) {
    disconnect(state, "Select a ChatGPT tab to reconnect Web GPT.");
    throw new Error("Web GPT refuses to control a tab outside ChatGPT.");
  }
}

async function detach(state) {
  if (!state.attached) return;
  state.attached = false;
  state.responses.clear();
  state.requests.clear();
  await chrome.debugger.detach({ tabId: state.tabId }).catch(() => {});
}

function disconnect(state, title) {
  if (binding !== state) return;
  binding = undefined;
  state.port.disconnect();
  void detach(state);
  setIndicator(state.tabId, title ? "!" : "", title || "Connect this ChatGPT tab to Web GPT");
}

async function handleRequest(state, request) {
  if (request.action === "detach") {
    await detach(state);
    return {};
  }
  await requireSelectedTab(state);
  const target = { tabId: state.tabId };
  if (request.action === "attach") {
    if (state.attached) throw new Error("The selected Chrome tab is already in use.");
    await chrome.debugger.attach(target, "1.3");
    state.attached = true;
    try {
      await requireSelectedTab(state);
      const { targetInfo } = await chrome.debugger.sendCommand(target, "Target.getTargetInfo");
      if (!targetInfo || targetInfo.type !== "page" || !isChatGptUrl(targetInfo.url)) {
        throw new Error("The selected Chrome tab is not a ChatGPT page.");
      }
      return { targetId: targetInfo.targetId, url: targetInfo.url };
    } catch (error) {
      await detach(state);
      throw error;
    }
  }
  if (request.action !== "cdp" || !state.attached || !PAGE_COMMANDS.has(request.method)) {
    throw new Error("This browser command is outside the selected-tab connection.");
  }
  const params = request.params ?? {};
  if (request.method === "Page.navigate" && !isChatGptUrl(params.url)) {
    throw new Error("Web GPT can navigate only within ChatGPT.");
  }
  if (["Network.getResponseBody", "Network.streamResourceContent"].includes(request.method)
    && !state.responses.has(params.requestId)) {
    throw new Error("Web GPT can read only responses from this ChatGPT tab.");
  }
  // Playwright needs an isolated world for its DOM operations, not cross-origin access.
  const options = request.method === "Page.createIsolatedWorld" ? { ...params, grantUniveralAccess: false } : params;
  return await chrome.debugger.sendCommand(target, request.method, options) ?? {};
}

function bindTab(tab) {
  if (!Number.isInteger(tab.id) || !isChatGptUrl(tab.url)) {
    if (Number.isInteger(tab.id)) setIndicator(tab.id, "!", "Open ChatGPT before connecting Web GPT.");
    return;
  }
  if (binding) {
    if (binding.tabId === tab.id) disconnect(binding);
    else setIndicator(tab.id, "!", "Web GPT is already connected to another tab. Disconnect it there first.");
    return;
  }
  const port = chrome.runtime.connectNative(NATIVE_HOST);
  const state = { tabId: tab.id, port, attached: false, requests: new Set(), responses: new Set(), commandParts: "" };
  binding = state;
  setIndicator(tab.id, "…", "Connecting to the local Web GPT service");
  port.onDisconnect.addListener(() => {
    // Reading lastError also suppresses duplicate Chrome console noise.
    void chrome.runtime.lastError;
    disconnect(state, "Web GPT connection closed. Click here to reconnect.");
  });
  port.onMessage.addListener(message => {
    if (binding !== state || !message) return;
    if (message.type === "request-part") {
      try {
        if (typeof message.data !== "string" || state.commandParts.length + message.data.length > MAX_COMMAND_CHARS) {
          throw new Error("Chrome tab command exceeds the size limit.");
        }
        state.commandParts += message.data;
        if (!message.final) return;
        message = JSON.parse(state.commandParts);
        state.commandParts = "";
      } catch {
        disconnect(state, "Web GPT sent an invalid command. Click here to reconnect.");
        return;
      }
    }
    if (message.type === "bound") {
      setIndicator(tab.id, "ON", "Web GPT uses this tab. Click to disconnect.");
      return;
    }
    if (message.type !== "request" || !Number.isSafeInteger(message.id)) return;
    void handleRequest(state, message).then(
      result => { if (binding === state) port.postMessage({ type: "result", id: message.id, result }); },
      error => { if (binding === state) port.postMessage({ type: "result", id: message.id, error: String(error.message ?? error).slice(0, 300) }); },
    ).catch(() => disconnect(state, "Web GPT connection closed. Click here to reconnect."));
  });
  port.postMessage({ type: "bind", protocol: 1, url: tab.url });
}

chrome.action.onClicked.addListener(bindTab);
chrome.tabs.onRemoved.addListener(tabId => {
  if (binding?.tabId === tabId) disconnect(binding);
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (binding?.tabId === tabId && change.url && !isChatGptUrl(change.url)) {
    disconnect(binding, "Select a ChatGPT tab to reconnect Web GPT.");
  }
});
chrome.debugger.onDetach.addListener(source => {
  if (binding?.tabId === source.tabId && binding.attached) {
    binding.attached = false;
    disconnect(binding, "Chrome disconnected Web GPT. Click here to reconnect.");
  }
});

function omitCredentialHeaders(entry) {
  const { headers, headersText, requestHeaders, requestHeadersText, ...details } = entry;
  if (!headers) return details;
  const credentials = new Set(["authorization", "cookie", "set-cookie", "proxy-authorization"]);
  return { ...details, headers: Object.fromEntries(Object.entries(headers)
    .filter(([name]) => !credentials.has(name.toLowerCase()))) };
}

function scopedNetworkEvent(state, method, params) {
  const id = params?.requestId;
  if (method === "Network.requestWillBeSent") {
    state.responses.delete(id);
    if (!isChatGptUrl(params.request?.url)) {
      state.requests.delete(id);
      return;
    }
    state.requests.add(id);
    if (state.requests.size > 1024) state.requests.delete(state.requests.values().next().value);
    return { ...params, request: omitCredentialHeaders(params.request),
      redirectResponse: params.redirectResponse && isChatGptUrl(params.redirectResponse.url)
        ? omitCredentialHeaders(params.redirectResponse) : undefined };
  }
  if (!state.requests.has(id)) return;
  if (method === "Network.responseReceived" && isChatGptUrl(params.response?.url)) {
    state.responses.add(id);
    if (state.responses.size > 1024) state.responses.delete(state.responses.values().next().value);
    return { ...params, response: omitCredentialHeaders(params.response) };
  }
  if (["Network.dataReceived", "Network.loadingFinished", "Network.loadingFailed"].includes(method)) return params;
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const state = binding;
  if (!state?.attached || source.tabId !== state.tabId || source.sessionId) return;
  if (method === "Page.frameNavigated" && !params?.frame?.parentId && !isChatGptUrl(params?.frame?.url)) {
    disconnect(state, "Select a ChatGPT tab to reconnect Web GPT.");
    return;
  }
  if (method.startsWith("Network.")) {
    params = scopedNetworkEvent(state, method, params);
    if (!params) return;
  }
  try { state.port.postMessage({ type: "event", method, params }); }
  catch { disconnect(state, "Web GPT connection closed. Click here to reconnect."); }
});
