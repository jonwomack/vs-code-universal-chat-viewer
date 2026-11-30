"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const manifest = require("../package.json");

const extensionPath = path.join(__dirname, "..", "extension.js");
const extensionSource = fs.readFileSync(extensionPath, "utf8");
const extensionRequire = createRequire(extensionPath);

async function activateViewer(pending = {}, options = {}) {
  const commands = new Map();
  const executed = [];
  const errors = [];
  const information = [];
  const copied = [];
  const opened = [];
  let onConfigurationChange;
  const disposable = { dispose() {} };
  const configuration = {
    inspect: () => undefined,
    get: (key, fallback) => options.configuration?.[key] ?? fallback
  };
  const context = {
    subscriptions: [],
    globalStorageUri: { fsPath: options.globalStoragePath || "/unused/viewer-storage" },
    globalState: {
      get: (key) => pending[key],
      update: async (key, value) => { pending[key] = value; }
    }
  };
  let provider;
  const vscode = {
    env: {
      appName: "VS Code",
      clipboard: { writeText: async (text) => { copied.push(text); } }
    },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    Uri: {
      file: (value) => ({ fsPath: value, scheme: "file" }),
      parse: (value) => ({
        scheme: new URL(value).protocol.slice(0, -1),
        fsPath: new URL(value).pathname
      })
    },
    workspace: {
      workspaceFolders: [{ uri: { scheme: "file", fsPath: "/project" } }],
      getConfiguration: () => configuration,
      onDidChangeConfiguration: (callback) => {
        onConfigurationChange = callback;
        return disposable;
      }
    },
    window: {
      createOutputChannel: () => ({ appendLine() {}, clear() {}, dispose() {} }),
      registerWebviewViewProvider: (_, value) => {
        provider = value;
        return disposable;
      },
      showErrorMessage: (message) => errors.push(message),
      showWarningMessage: (message) => errors.push(message),
      showInformationMessage: (message) => information.push(message),
      showTextDocument: async (...args) => { opened.push(args); }
    },
    commands: {
      registerCommand: (name, callback) => {
        commands.set(name, callback);
        return disposable;
      },
      getCommands: async () => options.availableCommands || [
        "workbench.action.chat.openSessionInEditorGroup",
        "workbench.action.chat.newChat",
        "workbench.action.chat.newLocalChat",
        "workbench.action.chat.open"
      ],
      executeCommand: async (...args) => { executed.push(args); }
    }
  };
  const sandbox = {
    module: { exports: {} },
    process,
    Buffer,
    setImmediate,
    setTimeout,
    clearTimeout,
    require: (name) => {
      if (name === "vscode") return vscode;
      if (name === "node:fs") {
        return {
          ...fs,
          promises: {
            ...fs.promises,
            readFile: async (filePath, ...args) => {
              if (filePath === path.join(os.tmpdir(),
                `universal-chat-viewer-${typeof process.getuid === "function" ? process.getuid() : "user"}.json`
              )) {
                throw Object.assign(new Error("No handoff file"), { code: "ENOENT" });
              }
              return fs.promises.readFile(filePath, ...args);
            }
          }
        };
      }
      return extensionRequire(name);
    }
  };
  vm.runInNewContext(extensionSource, sandbox, { filename: extensionPath });
  await sandbox.module.exports.activate(context);
  await new Promise((resolve) => setImmediate(resolve));
  return { provider, commands, executed, errors, context, information, copied, opened, onConfigurationChange };
}

test("contributes only viewer commands and settings, not prompt routing", () => {
  assert.deepEqual(manifest.contributes.commands.map((command) => command.command), [
    "crossWorkspaceChatViewer.open",
    "crossWorkspaceChatViewer.refresh"
  ]);
  assert.equal(
    Object.keys(manifest.contributes.configuration.properties)
      .some((name) => /rout|semantic|embedding/i.test(name)),
    false
  );
  assert.equal(manifest.activationEvents.some((name) => /rout|semantic|embedding/i.test(name)), false);
});

test("activation ignores old pending prompts and starts only the viewer", async () => {
  const pendingRoute = {
    sessionId: "old-route",
    workspaceUri: "file:///project",
    prompt: "Do not insert this draft",
    savedAt: Date.now()
  };
  const { commands, executed, errors } = await activateViewer({
    "crossWorkspaceChatViewer.pendingRoute": pendingRoute
  });
  assert.deepEqual([...commands.keys()].sort(),
    manifest.contributes.commands.map((command) => command.command).sort());
  assert.deepEqual(executed, []);
  assert.deepEqual(errors, []);
});

test("existing native chats still continue from selection and across reload", async () => {
  const { provider, executed, errors } = await activateViewer({
    "crossWorkspaceChatViewer.pendingSession": [{
      id: "pending-chat",
      workspaceUri: "file:///project",
      savedAt: Date.now()
    }]
  });
  assert.deepEqual(executed.map(([command]) => command), [
    "workbench.view.extension.crossWorkspaceChatViewer",
    "workbench.action.chat.openSessionInEditorGroup"
  ]);
  const pendingResource = executed[1][1].resource;
  assert.equal(pendingResource.fsPath, `/${Buffer.from("pending-chat").toString("base64url")}`);

  executed.length = 0;
  provider.sessions = [{
    key: "selected",
    id: "selected-chat",
    workspaceUri: "file:///project",
    workspaceExists: true,
    sourceProduct: "stable"
  }];
  await provider.handleMessage({ type: "selectSession", key: "selected" });
  assert.deepEqual(executed.map(([command]) => command), [
    "workbench.action.chat.openSessionInEditorGroup"
  ]);
  assert.equal(executed[0][1].resource.fsPath,
    `/${Buffer.from("selected-chat").toString("base64url")}`);
  assert.deepEqual(errors, []);
});

test("webview retains search and previews with no prompt composer", async () => {
  const { provider } = await activateViewer();
  const webview = {
    cspSource: "vscode-webview:",
    onDidReceiveMessage() {}
  };
  provider.resolveWebviewView({ webview });
  assert.doesNotMatch(webview.html, /composer|textarea|sendPrompt|routePrompt|indexStatus/);

  function element() {
    return {
      value: "",
      checked: false,
      scrollTop: 0,
      children: [],
      listeners: {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      addEventListener(name, callback) { this.listeners[name] = callback; },
      querySelector() { return undefined; },
      scrollIntoView() {}
    };
  }
  const elements = new Map(
    ["search", "showEmpty", "sessions", "summary", "listHeader",
      "detailHeader", "detailActions", "back"].map((id) => [id, element()])
  );
  const messages = [];
  let onMessage;
  const script = webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ postMessage: (message) => messages.push(message) }),
    document: {
      getElementById: (id) => {
        assert.ok(elements.has(id), `Unexpected UI element: ${id}`);
        return elements.get(id);
      },
      createElement: element,
      addEventListener() {}
    },
    window: { addEventListener: (_, callback) => { onMessage = callback; } },
    requestAnimationFrame: (callback) => callback(),
    setTimeout: (callback) => callback()
  });
  assert.equal(messages[0].type, "ready");
  onMessage({ data: {
    type: "snapshot",
    sessions: [{
      key: "cli",
      title: "CLI transcript",
      sourceLabel: "GitHub Copilot CLI",
      workspaceName: "A project with a long workspace name",
      canContinue: false,
      messageCount: 1,
      modifiedAt: Date.now(),
      messages: [{ prompt: "Search this prompt", response: "Read this response" }]
    }]
  } });
  const search = elements.get("search");
  const container = elements.get("sessions");
  const missingWorkspaceMetadata = "1 prompts · just now · GitHub Copilot CLI · A project with a long workspace name (missing)";
  assert.equal(container.children[0].children[0].children[1].textContent, missingWorkspaceMetadata);
  search.value = "missing text";
  search.listeners.input();
  assert.equal(container.children[0].textContent, "No chats match this search.");
  search.value = "read this response";
  search.listeners.input();
  container.children[0].children[0].listeners.click();
  assert.equal(messages.at(-1).type, "selectSession");
  assert.equal(elements.get("detailHeader").hidden, false);
  assert.equal(container.className, "detail-view");
  assert.equal(container.children[1].textContent, missingWorkspaceMetadata);
  assert.equal(container.children.at(-1).children[1].textContent, "Read this response");
  const actions = elements.get("detailActions").children;
  for (const label of ["Continue as new chat", "Copy transcript path", "Raw transcript"]) {
    assert.ok(actions.some((button) => button.textContent === label));
  }
  actions.find((button) => button.textContent === "Continue as new chat").listeners.click();
  assert.equal(messages.at(-1).type, "continueAsNew");
  actions.find((button) => button.textContent === "Copy transcript path").listeners.click();
  assert.equal(messages.at(-1).type, "copyTranscriptPath");
  elements.get("back").listeners.click();
  assert.equal(container.className, "card-list");

  onMessage({ data: { type: "snapshot", sessions: [{
    key: "native",
    title: "Native chat",
    sourceLabel: "VS Code",
    workspaceName: "Project",
    workspaceExists: true,
    sourceProductAvailable: true,
    messageCount: 1,
    modifiedAt: Date.now(),
    messages: [{ prompt: "Search this prompt", response: "Read this response" }]
  }] } });
  const nativeMetadata = "1 prompts · just now · VS Code · Project";
  assert.equal(container.children[0].children[0].children[1].textContent, nativeMetadata);
  container.children[0].children[1].children[0].listeners.click();
  assert.equal(messages.at(-1).type, "previewSession");
  assert.equal(elements.get("detailHeader").hidden, false);
  assert.equal(container.children[1].textContent, nativeMetadata);
  assert.ok(elements.get("detailActions").children.some((button) => button.textContent === "Continue chat"));
});

test("previewing a native chat does not reopen it, and transcript actions use the original path", async () => {
  const { provider, executed, copied, opened, information } = await activateViewer();
  provider.sessions = [{
    key: "native",
    id: "native",
    filePath: "/chat storage/original.jsonl",
    workspaceUri: "file:///project",
    workspaceExists: true,
    sourceProduct: "stable"
  }];
  await provider.handleMessage({ type: "previewSession", key: "native" });
  assert.deepEqual(executed, []);
  await provider.handleMessage({ type: "copyTranscriptPath", key: "native" });
  assert.deepEqual(copied, ["/chat storage/original.jsonl"]);
  assert.equal(information.length, 1);
  await provider.handleMessage({ type: "openRaw", key: "native" });
  assert.equal(opened[0][0].fsPath, "/chat storage/original.jsonl");
});

test("continues either supported storage format in a new unsent chat without switching workspace", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-new-chat-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const nativePath = path.join(root, "native.json");
  fs.writeFileSync(nativePath, JSON.stringify({
    requests: [{ message: { text: "Original prompt" }, response: [{ value: "Original reply" }] }]
  }));
  const eventDirectory = path.join(root, "event-session");
  fs.mkdirSync(eventDirectory);
  const eventPath = path.join(eventDirectory, "events.jsonl");
  fs.writeFileSync(eventPath, JSON.stringify({
    type: "user.message", data: { content: "Event prompt" }
  }));
  const { provider, executed, errors } = await activateViewer({}, { globalStoragePath: path.join(root, "storage") });
  provider.sessions = [
    { key: "native", filePath: nativePath, sourceLabel: "VS Code", workspaceExists: false },
    { key: "events", filePath: eventPath, sourceKind: "copilot-cli", canContinue: false }
  ];
  await provider.handleMessage({ type: "selectSession", key: "events" });
  assert.deepEqual(executed, []);
  for (const session of provider.sessions) {
    executed.length = 0;
    await provider.handleMessage({ type: "continueAsNew", key: session.key });
    assert.deepEqual(executed.map(([command]) => command), [
      "workbench.action.chat.newLocalChat",
      "workbench.action.chat.open"
    ]);
    const options = executed[1][1];
    assert.equal(options.isPartialQuery, true);
    assert.equal(options.attachFiles.length, 1);
    assert.match(fs.readFileSync(options.attachFiles[0].fsPath, "utf8"),
      session.key === "native" ? /Original reply/ : /Event prompt/);
  }
  assert.deepEqual(errors, []);
});

test("falls back to the older new-chat command and fails explicitly if attachment commands are unavailable", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-chat-compat-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filePath = path.join(root, "native.json");
  fs.writeFileSync(filePath, JSON.stringify({ requests: [{ message: { text: "Prompt" } }] }));
  const session = { key: "native", filePath };
  const older = await activateViewer({}, {
    globalStoragePath: path.join(root, "storage"),
    availableCommands: ["workbench.action.chat.newChat", "workbench.action.chat.open"]
  });
  older.provider.sessions = [session];
  await older.provider.handleMessage({ type: "continueAsNew", key: "native" });
  assert.equal(older.executed[0][0], "workbench.action.chat.newChat");

  const unsupported = await activateViewer({}, { availableCommands: [] });
  unsupported.provider.sessions = [session];
  await assert.rejects(
    unsupported.provider.handleMessage({ type: "continueAsNew", key: "native" }),
    /Copy transcript path/
  );
  assert.deepEqual(unsupported.executed, []);
});

test("scans configured roots, deduplicates paths, and includes them in cache identity", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "viewer-storage-roots-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copilotRoot = path.join(root, "copilot");
  const sessionDirectory = path.join(copilotRoot, "session");
  fs.mkdirSync(sessionDirectory, { recursive: true });
  fs.writeFileSync(path.join(sessionDirectory, "events.jsonl"),
    JSON.stringify({ type: "user.message", data: { content: "Custom root chat" } }));
  const vscodeRoot = path.join(root, "vscode");
  const storageDirectory = path.join(vscodeRoot, "workspace");
  fs.mkdirSync(path.join(storageDirectory, "chatSessions"), { recursive: true });
  fs.writeFileSync(path.join(storageDirectory, "workspace.json"),
    JSON.stringify({ folder: pathToFileURL(root).toString() }));
  fs.writeFileSync(path.join(storageDirectory, "chatSessions", "native.json"),
    JSON.stringify({ requests: [{ message: { text: "Native root chat" } }] }));
  const configuration = {
    storageRoots: [vscodeRoot],
    copilotSessionRoots: [copilotRoot, path.join(copilotRoot, ".")],
    additionalStorageRoots: []
  };
  const { provider, onConfigurationChange } = await activateViewer({}, {
    configuration,
    globalStoragePath: path.join(root, "storage")
  });
  t.after(() => provider.dispose());
  assert.deepEqual(Array.from(provider.copilotSessionRoots()), [copilotRoot]);
  await provider.scan();
  assert.equal(provider.sessions.length, 2);
  assert.ok(provider.sessions.some((session) => session.messages[0].prompt === "Custom root chat"));
  assert.ok(provider.sessions.some((session) => session.messages[0].prompt === "Native root chat"));
  assert.equal(provider.watchers.length, 3);
  const signature = provider.storageRootsSignature();
  configuration.copilotSessionRoots = [];
  assert.notEqual(provider.storageRootsSignature(), signature);
  configuration.storageRoots = [];
  await provider.scan();
  assert.equal(provider.sessions.length, 0);
  assert.equal(provider.watchers.length, 0);
  const activeScan = Promise.resolve();
  provider.refreshPromise = activeScan;
  let refreshed = false;
  provider.refresh = async () => { refreshed = true; };
  onConfigurationChange({
    affectsConfiguration: (key) => key === "crossWorkspaceChatViewer.copilotSessionRoots"
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshed, true);
});

test("startup sweep removes stale cache temp files but keeps fresh ones and the cache", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-temp-sweep-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storage = path.join(root, "storage");
  fs.mkdirSync(storage, { recursive: true });
  const cachePath = path.join(storage, "chat-viewer-cache.json");
  fs.writeFileSync(cachePath, "{}");
  const stale = path.join(storage, "chat-viewer-cache.json.123.deadbeef.tmp");
  const fresh = path.join(storage, "chat-viewer-cache.json.123.fresh.tmp");
  const unrelated = path.join(storage, "chat-viewer-cache.json.bak");
  fs.writeFileSync(stale, "stale");
  fs.writeFileSync(fresh, "fresh");
  fs.writeFileSync(unrelated, "keep");
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(stale, twoHoursAgo, twoHoursAgo);
  fs.utimesSync(unrelated, twoHoursAgo, twoHoursAgo);

  const { provider } = await activateViewer({}, { globalStoragePath: storage });
  t.after(() => provider.dispose());

  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(unrelated), true);
  assert.equal(fs.existsSync(cachePath), true);
});

test("concurrent persistCache calls coalesce and leave no temp files", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-persist-coalesce-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { provider } = await activateViewer({}, { globalStoragePath: path.join(root, "storage") });
  t.after(() => provider.dispose());
  provider.hasLoaded = true;
  provider.sessions = [{ key: "a", title: "One" }];

  await Promise.all([
    provider.persistCache(),
    provider.persistCache(),
    provider.persistCache(),
    provider.persistCache(),
    provider.persistCache()
  ]);

  const stored = JSON.parse(fs.readFileSync(provider.cachePath, "utf8"));
  assert.equal(stored.sessions.length, 1);
  assert.equal(stored.sessions[0].title, "One");
  const leftovers = fs.readdirSync(path.dirname(provider.cachePath))
    .filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
});

test("failed persistCache rename cleans up its temp file", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-persist-failure-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { provider } = await activateViewer({}, { globalStoragePath: path.join(root, "storage") });
  t.after(() => provider.dispose());
  provider.hasLoaded = true;
  // Point the cache at an existing directory so the rename must fail.
  provider.cachePath = path.join(root, "cache-as-directory");
  fs.mkdirSync(provider.cachePath, { recursive: true });

  await provider.persistCache();

  const leftovers = fs.readdirSync(root).filter((name) => name.includes(".tmp"));
  assert.deepEqual(leftovers, []);
});

for (const version of [3, 4, 5]) {
  test(`reparses unchanged Copilot histories when upgrading cache version ${version}`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-cache-upgrade-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const copilotRoot = path.join(root, "copilot");
    const sessionDirectory = path.join(copilotRoot, "session");
    fs.mkdirSync(sessionDirectory, { recursive: true });
    fs.writeFileSync(path.join(sessionDirectory, "workspace.yaml"), "name: Original prompt\n");
    const eventsPath = path.join(sessionDirectory, "events.jsonl");
    fs.writeFileSync(eventsPath, [
      { type: "user.message", data: { content: "Original prompt" } },
      {
        type: "assistant.message",
        data: {
          content: "Updated the title.",
          toolRequests: [{ name: "rename_chat", arguments: { title: "Renamed conversation" } }]
        }
      }
    ].map((event) => JSON.stringify(event)).join("\n"));
    const stats = fs.statSync(eventsPath);
    const options = {
      globalStoragePath: path.join(root, "storage"),
      configuration: { storageRoots: [], copilotSessionRoots: [copilotRoot] }
    };
    const initial = await activateViewer({}, options);
    t.after(() => initial.provider.dispose());
    await initial.provider.scan();
    initial.provider.dispose();
    const cachePath = initial.provider.cachePath;
    const stored = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const currentVersion = stored.version;
    assert.ok(currentVersion > version);
    stored.version = version;
    stored.sessions[0].title = "Original prompt";
    stored.sessions[0].searchableText = "original prompt";
    fs.writeFileSync(cachePath, JSON.stringify(stored));

    const upgraded = await activateViewer({}, options);
    t.after(() => upgraded.provider.dispose());
    await upgraded.provider.loadCache();
    assert.equal(upgraded.provider.hasLoaded, false);
    await upgraded.provider.handleMessage({ type: "ready" });

    assert.equal(upgraded.provider.sessions.length, 1);
    assert.equal(upgraded.provider.sessions[0].title, "Renamed conversation");
    assert.match(upgraded.provider.sessions[0].searchableText, /renamed conversation/);
    const persisted = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    assert.equal(persisted.version, currentVersion);
    assert.equal(persisted.sessions[0].title, "Renamed conversation");
    assert.equal(fs.statSync(eventsPath).size, stats.size);
    assert.equal(fs.statSync(eventsPath).mtimeMs, stats.mtimeMs);
    upgraded.provider.dispose();

    const reloaded = await activateViewer({}, options);
    t.after(() => reloaded.provider.dispose());
    await reloaded.provider.loadCache();
    assert.equal(reloaded.provider.hasLoaded, true);
    assert.equal(reloaded.provider.sessions[0].title, "Renamed conversation");
  });
}

test("view state persists the search query in global state", async () => {
  const pending = {};
  const { provider } = await activateViewer(pending);
  await provider.handleMessage({ type: "saveViewState", query: "plankton", showEmpty: true });
  assert.equal(pending["crossWorkspaceChatViewer.viewState"].query, "plankton");
  assert.equal(pending["crossWorkspaceChatViewer.viewState"].showEmpty, true);
  assert.equal(provider.getViewState().query, "plankton");
  assert.equal(provider.getViewState().showEmpty, true);
  await provider.handleMessage({ type: "saveViewState", query: "", showEmpty: false });
  assert.equal(pending["crossWorkspaceChatViewer.viewState"], undefined);
  assert.equal(provider.getViewState().query, "");
  assert.equal(provider.getViewState().showEmpty, false);
});

test("webview restores and saves the search query", async () => {
  const { provider } = await activateViewer();
  const webview = {
    cspSource: "vscode-webview:",
    onDidReceiveMessage() {}
  };
  provider.resolveWebviewView({ webview });

  function element() {
    return {
      value: "",
      checked: false,
      scrollTop: 0,
      children: [],
      listeners: {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      addEventListener(name, callback) { this.listeners[name] = callback; },
      querySelector() { return undefined; },
      scrollIntoView() {}
    };
  }
  const elements = new Map(
    ["search", "showEmpty", "sessions", "summary", "listHeader",
      "detailHeader", "detailActions", "back"].map((id) => [id, element()])
  );
  const messages = [];
  let storedState = { query: "saved query", showEmpty: true };
  let onMessage;
  const script = webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({
      postMessage: (message) => messages.push(message),
      getState: () => storedState,
      setState: (state) => { storedState = state; }
    }),
    document: {
      getElementById: (id) => {
        assert.ok(elements.has(id), `Unexpected UI element: ${id}`);
        return elements.get(id);
      },
      createElement: element,
      addEventListener() {}
    },
    window: { addEventListener: (_, callback) => { onMessage = callback; } },
    requestAnimationFrame: (callback) => callback(),
    setTimeout: (callback) => callback()
  });
  const search = elements.get("search");
  const showEmpty = elements.get("showEmpty");
  assert.equal(messages[0].type, "ready");
  assert.equal(search.value, "saved query");
  assert.equal(showEmpty.checked, true);

  // The host copy (which survives restarts) applies when the user has
  // not already typed in this freshly created webview.
  onMessage({ data: { type: "viewState", query: "host query", showEmpty: false } });
  assert.equal(search.value, "host query");
  assert.equal(showEmpty.checked, false);
  assert.equal(storedState.query, "host query");
  assert.equal(storedState.showEmpty, false);

  // Typing updates both the webview state and the host-persisted copy.
  search.value = "typed query";
  search.listeners.input();
  assert.equal(storedState.query, "typed query");
  assert.equal(storedState.showEmpty, false);
  assert.equal(messages.at(-1).type, "saveViewState");
  assert.equal(messages.at(-1).query, "typed query");
  assert.equal(messages.at(-1).showEmpty, false);

  // Once the user has typed, a late host state must not overwrite it.
  onMessage({ data: { type: "viewState", query: "stale query", showEmpty: true } });
  assert.equal(search.value, "typed query");
  assert.equal(showEmpty.checked, false);
});

test("cached Copilot titles refresh when native titles change", async (t) => {
  const copilotRoot = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-native-cache-"));
  const globalStoragePath = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-native-storage-"));
  t.after(() => {
    fs.rmSync(copilotRoot, { recursive: true, force: true });
    fs.rmSync(globalStoragePath, { recursive: true, force: true });
  });
  const sessionDirectory = path.join(copilotRoot, "session-1");
  fs.mkdirSync(sessionDirectory);
  fs.writeFileSync(
    path.join(sessionDirectory, "workspace.yaml"),
    ["id: session-1", "name: Original prompt title"].join("\n")
  );
  const eventsPath = path.join(sessionDirectory, "events.jsonl");
  fs.writeFileSync(
    eventsPath,
    JSON.stringify({ type: "user.message", data: { content: "Original prompt title" } })
  );
  const stats = fs.statSync(eventsPath);

  const { provider } = await activateViewer({}, {
    configuration: { storageRoots: [], copilotSessionRoots: [copilotRoot] },
    globalStoragePath
  });
  fs.writeFileSync(
    path.join(globalStoragePath, "chat-viewer-cache.json"),
    JSON.stringify({
      version: 6, // Must match VIEWER_CACHE_VERSION in extension.js.
      roots: provider.storageRootsSignature(),
      sessions: [{
        key: `copilot-cli:${eventsPath}`,
        id: "session-1",
        title: "Original prompt title",
        workspaceName: "copilotRoot",
        workspacePath: copilotRoot,
        workspaceFolders: [],
        workspaceExists: true,
        sourceProduct: "copilot-cli",
        sourceLabel: "Copilot session history",
        sourceKind: "copilot-cli",
        canContinue: false,
        storageDirectory: sessionDirectory,
        filePath: eventsPath,
        createdAt: stats.birthtimeMs,
        modifiedAt: stats.mtimeMs,
        fileSizeBytes: stats.size,
        messageCount: 1,
        responseCount: 0,
        searchableText: "original prompt title",
        messages: [{ prompt: "Original prompt title", response: "" }]
      }],
      workspaces: [],
      activity: []
    })
  );

  // The native title changes even though events.jsonl is untouched.
  provider.nativeTitleResolver = () => ({
    async resolve() {
      return { title: "Native new title", source: "auto", fingerprint: "fp-new" };
    },
    async resolveMany(sessionIds) {
      return new Map(sessionIds.map((id) => [
        id,
        { title: "Native new title", source: "auto", fingerprint: "fp-new" }
      ]));
    }
  });

  await provider.loadCache();
  assert.equal(provider.sessions[0].title, "Original prompt title");
  await provider.reconcileCache();
  try {
    assert.equal(provider.sessions[0].title, "Native new title");
    assert.equal(provider.sessions[0].nativeTitleFingerprint, "fp-new");
    const persisted = JSON.parse(
      fs.readFileSync(path.join(globalStoragePath, "chat-viewer-cache.json"), "utf8")
    );
    assert.equal(persisted.sessions[0].title, "Native new title");
  } finally {
    for (const watcher of provider.watchers) {
      watcher.close();
    }
  }
});

test("cached Copilot titles keep their fingerprint without a rescan", async (t) => {
  const copilotRoot = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-native-fp-"));
  const globalStoragePath = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-native-fp-storage-"));
  t.after(() => {
    fs.rmSync(copilotRoot, { recursive: true, force: true });
    fs.rmSync(globalStoragePath, { recursive: true, force: true });
  });
  const sessionDirectory = path.join(copilotRoot, "session-1");
  fs.mkdirSync(sessionDirectory);
  fs.writeFileSync(
    path.join(sessionDirectory, "workspace.yaml"),
    ["id: session-1", "name: Original prompt title"].join("\n")
  );
  const eventsPath = path.join(sessionDirectory, "events.jsonl");
  fs.writeFileSync(
    eventsPath,
    JSON.stringify({ type: "user.message", data: { content: "Original prompt title" } })
  );
  const stats = fs.statSync(eventsPath);

  const { provider } = await activateViewer({}, {
    configuration: { storageRoots: [], copilotSessionRoots: [copilotRoot] },
    globalStoragePath
  });
  fs.writeFileSync(
    path.join(globalStoragePath, "chat-viewer-cache.json"),
    JSON.stringify({
      version: 6, // Must match VIEWER_CACHE_VERSION in extension.js.
      roots: provider.storageRootsSignature(),
      sessions: [{
        key: `copilot-cli:${eventsPath}`,
        id: "session-1",
        title: "Native title",
        nativeTitle: "Native title",
        nativeTitleSource: "auto",
        nativeTitleFingerprint: "fp-old",
        workspaceName: "copilotRoot",
        workspacePath: copilotRoot,
        workspaceFolders: [],
        workspaceExists: true,
        sourceProduct: "copilot-cli",
        sourceLabel: "Copilot session history",
        sourceKind: "copilot-cli",
        canContinue: false,
        storageDirectory: sessionDirectory,
        filePath: eventsPath,
        createdAt: stats.birthtimeMs,
        modifiedAt: stats.mtimeMs,
        fileSizeBytes: stats.size,
        messageCount: 1,
        responseCount: 0,
        searchableText: "native title",
        messages: [{ prompt: "Original prompt title", response: "" }]
      }],
      workspaces: [],
      activity: []
    })
  );

  // Same title, new fingerprint (database touched, title unchanged).
  provider.nativeTitleResolver = () => ({
    async resolve() {
      return { title: "Native title", source: "auto", fingerprint: "fp-new" };
    },
    async resolveMany(sessionIds) {
      return new Map(sessionIds.map((id) => [
        id,
        { title: "Native title", source: "auto", fingerprint: "fp-new" }
      ]));
    }
  });

  await provider.loadCache();
  await provider.reconcileCache();
  try {
    assert.equal(provider.sessions[0].title, "Native title");
    assert.equal(provider.sessions[0].nativeTitleFingerprint, "fp-new");
  } finally {
    for (const watcher of provider.watchers) {
      watcher.close();
    }
  }
});

// Delegated-chat regression tests: a persisted delegated child must be
// findable by its title without opening (or even loading) its parent, be
// labelled as delegated with its parent task retained, open its own
// transcript, and never duplicate when several roots find it.

function delegatedCopilotRoot(t, rootName = "viewer-delegated-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), rootName));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copilotRoot = path.join(root, "copilot");
  const sessionDirectory = path.join(
    copilotRoot,
    "69a70cc3-6288-49d4-905a-d3fa00a504cb"
  );
  fs.mkdirSync(sessionDirectory, { recursive: true });
  fs.writeFileSync(path.join(sessionDirectory, "workspace.yaml"), [
    "id: 69a70cc3-6288-49d4-905a-d3fa00a504cb",
    "cwd: /tmp/AzureUX-ARM",
    "client_name: vscode-agent-host",
    "name: |-",
    "  Delegated triage: stable #8 AzureUX-ARM PR 17872514",
    "",
    "  Triage the stable branch PR and report back.",
    "created_at: 2026-11-30T10:00:00.000Z"
  ].join("\n"));
  const eventsPath = path.join(sessionDirectory, "events.jsonl");
  fs.writeFileSync(eventsPath, [
    JSON.stringify({
      type: "user.message",
      data: {
        content: "Please triage PR 17872514 on the stable branch.",
        parentAgentTaskId: "task-1"
      },
      timestamp: "2026-11-30T10:00:00.000Z"
    }),
    JSON.stringify({
      type: "assistant.message",
      data: { content: "Triaged." },
      timestamp: "2026-11-30T10:00:01.000Z"
    }),
    JSON.stringify({
      type: "user.message",
      data: {
        content: "Follow-up for PR 17872514.",
        parentAgentTaskId: "task-2"
      },
      timestamp: "2026-11-30T10:01:00.000Z"
    })
  ].join("\n"));
  return { root, copilotRoot, sessionDirectory, eventsPath };
}

test("webview finds a delegated child by title without its parent loaded", async () => {
  const { provider } = await activateViewer();
  const webview = {
    cspSource: "vscode-webview:",
    onDidReceiveMessage() {}
  };
  provider.resolveWebviewView({ webview });

  function element() {
    return {
      value: "",
      checked: false,
      scrollTop: 0,
      children: [],
      listeners: {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      addEventListener(name, callback) { this.listeners[name] = callback; },
      querySelector() { return undefined; },
      scrollIntoView() {}
    };
  }
  const elements = new Map(
    ["search", "showEmpty", "sessions", "summary", "listHeader",
      "detailHeader", "detailActions", "back"].map((id) => [id, element()])
  );
  const messages = [];
  let onMessage;
  const script = webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ postMessage: (message) => messages.push(message) }),
    document: {
      getElementById: (id) => {
        assert.ok(elements.has(id), `Unexpected UI element: ${id}`);
        return elements.get(id);
      },
      createElement: element,
      addEventListener() {}
    },
    window: { addEventListener: (_, callback) => { onMessage = callback; } },
    requestAnimationFrame: (callback) => callback(),
    setTimeout: (callback) => callback()
  });
  const search = elements.get("search");
  const container = elements.get("sessions");
  const cardMeta = (index) =>
    container.children[index].children[0].children[1].textContent;
  const cardTitle = (index) =>
    container.children[index].children[0].children[0].children[0].textContent;
  const searchFor = (query) => {
    search.value = query;
    search.listeners.input();
  };

  // Only the delegated child and one unrelated top-level chat are loaded;
  // no parent chat exists anywhere in this snapshot.
  onMessage({ data: {
    type: "snapshot",
    sessions: [
      {
        key: "delegated",
        id: "69a70cc3-6288-49d4-905a-d3fa00a504cb",
        title: "Delegated triage: stable #8 AzureUX-ARM PR 17872514 Triage the stable branch PR and report back.",
        sourceLabel: "Copilot session history",
        workspaceName: "AzureUX-ARM",
        workspaceExists: true,
        sourceKind: "copilot-cli",
        canContinue: false,
        isDelegated: true,
        parentAgentTaskId: "task-1",
        parentAgentTaskIds: ["task-1", "task-2"],
        messageCount: 2,
        modifiedAt: Date.now(),
        messages: [{ prompt: "Please triage PR 17872514 on the stable branch.", response: "Triaged." }]
      },
      {
        key: "top",
        id: "top-level-chat",
        title: "Unrelated top-level chat",
        sourceLabel: "VS Code",
        workspaceName: "Other project",
        workspaceExists: true,
        messageCount: 1,
        modifiedAt: Date.now() - 60000,
        messages: [{ prompt: "Something else entirely", response: "Reply." }]
      }
    ]
  } });
  assert.equal(container.children.length, 2);
  assert.match(cardMeta(0), /Delegated/);
  assert.doesNotMatch(cardMeta(1), /Delegated/);

  searchFor("delegated triage");
  assert.equal(container.children.length, 1);
  assert.equal(cardTitle(0), "Delegated triage: stable #8 AzureUX-ARM PR 17872514 Triage the stable branch PR and report back.");

  searchFor("DELEGATED TRIAGE");
  assert.equal(container.children.length, 1);

  searchFor("stable #8");
  assert.equal(container.children.length, 1);

  searchFor("task-1");
  assert.equal(container.children.length, 1);

  searchFor("azureux-arm");
  assert.equal(container.children.length, 1);

  searchFor("top-level");
  assert.equal(container.children.length, 1);
  assert.equal(cardTitle(0), "Unrelated top-level chat");

  searchFor("zzz-no-match");
  assert.equal(container.children[0].textContent, "No chats match this search.");

  searchFor("");
  assert.equal(container.children.length, 2);

  // Selecting the delegated result opens its own transcript detail, with
  // the parent task retained — not the parent chat, and not an empty chat.
  container.children[0].children[0].listeners.click();
  assert.equal(messages.at(-1).type, "selectSession");
  assert.equal(messages.at(-1).key, "delegated");
  assert.equal(elements.get("detailHeader").hidden, false);
  assert.match(container.children[1].textContent, /Delegated/);
  assert.match(container.children[1].textContent, /task-1/);
  assert.match(container.children.at(-1).children[1].textContent, /Triaged\./);
});

test("does not duplicate a delegated session found through overlapping roots", async (t) => {
  const { root, copilotRoot, sessionDirectory } = delegatedCopilotRoot(t, "viewer-dedup-");
  const aliasRoot = path.join(root, "copilot-alias");
  try {
    fs.symlinkSync(copilotRoot, aliasRoot, "dir");
  } catch {
    t.skip("symlinks are unavailable in this environment");
    return;
  }
  const { provider } = await activateViewer({}, {
    configuration: {
      storageRoots: [],
      copilotSessionRoots: [copilotRoot, aliasRoot],
      additionalStorageRoots: []
    },
    globalStoragePath: path.join(root, "storage")
  });
  t.after(() => provider.dispose());
  // Copy into this realm first: the provider runs in a vm context, so its
  // arrays fail a strict deepEqual against literals from this file.
  assert.deepEqual(
    [...provider.copilotSessionRoots()].sort(),
    [copilotRoot, aliasRoot].sort()
  );
  await provider.scan();
  assert.equal(provider.sessions.length, 1);
  assert.equal(provider.sessions[0].id, "69a70cc3-6288-49d4-905a-d3fa00a504cb");
  assert.equal(provider.sessions[0].isDelegated, true);
  assert.ok(provider.sessions[0].title.startsWith("Delegated triage: stable #8"));
  assert.ok(fs.existsSync(sessionDirectory));
});

test("rescans a stale '|-' title cached under cache version 5", async (t) => {
  const { root, copilotRoot } = delegatedCopilotRoot(t, "viewer-stale-title-");
  const options = {
    globalStoragePath: path.join(root, "storage"),
    configuration: { storageRoots: [], copilotSessionRoots: [copilotRoot] }
  };
  const initial = await activateViewer({}, options);
  t.after(() => initial.provider.dispose());
  await initial.provider.scan();
  assert.equal(initial.provider.sessions.length, 1);
  assert.ok(initial.provider.sessions[0].title.startsWith("Delegated triage: stable #8"));
  const cachePath = initial.provider.cachePath;
  const stored = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  stored.version = 5;
  stored.sessions[0].title = "|-";
  stored.sessions[0].searchableText = "|-";
  delete stored.sessions[0].isDelegated;
  delete stored.sessions[0].parentAgentTaskIds;
  fs.writeFileSync(cachePath, JSON.stringify(stored));
  initial.provider.dispose();

  const upgraded = await activateViewer({}, options);
  t.after(() => upgraded.provider.dispose());
  await upgraded.provider.loadCache();
  assert.equal(upgraded.provider.hasLoaded, false);
  await upgraded.provider.handleMessage({ type: "ready" });

  assert.equal(upgraded.provider.sessions.length, 1);
  assert.ok(upgraded.provider.sessions[0].title.startsWith("Delegated triage: stable #8"));
  assert.equal(upgraded.provider.sessions[0].isDelegated, true);
  assert.deepEqual(upgraded.provider.sessions[0].parentAgentTaskIds, ["task-1", "task-2"]);
  const persisted = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  assert.equal(persisted.version, 6);
  assert.ok(persisted.sessions[0].title.startsWith("Delegated triage: stable #8"));
});

test("a delegated session survives extension reload from the cache", async (t) => {
  const { root, copilotRoot } = delegatedCopilotRoot(t, "viewer-reload-");
  const options = {
    globalStoragePath: path.join(root, "storage"),
    configuration: { storageRoots: [], copilotSessionRoots: [copilotRoot] }
  };
  const first = await activateViewer({}, options);
  t.after(() => first.provider.dispose());
  await first.provider.scan();
  assert.equal(first.provider.sessions.length, 1);
  first.provider.dispose();

  const second = await activateViewer({}, options);
  t.after(() => second.provider.dispose());
  await second.provider.loadCache();
  assert.equal(second.provider.hasLoaded, true);
  assert.equal(second.provider.sessions.length, 1);
  assert.equal(second.provider.sessions[0].isDelegated, true);
  assert.deepEqual(
    [...second.provider.sessions[0].parentAgentTaskIds],
    ["task-1", "task-2"]
  );
  assert.ok(second.provider.sessions[0].title.startsWith("Delegated triage: stable #8"));
});

test("continuing a delegated chat as new attaches its own transcript", async (t) => {
  const { root, eventsPath } = delegatedCopilotRoot(t, "viewer-continue-delegated-");
  const { provider, executed, errors } = await activateViewer({}, {
    globalStoragePath: path.join(root, "storage")
  });
  t.after(() => provider.dispose());
  provider.sessions = [{
    key: `copilot-cli:${eventsPath}`,
    filePath: eventsPath,
    sourceKind: "copilot-cli",
    canContinue: false
  }];
  await provider.handleMessage({
    type: "continueAsNew",
    key: `copilot-cli:${eventsPath}`
  });
  assert.deepEqual(executed.map(([command]) => command), [
    "workbench.action.chat.newLocalChat",
    "workbench.action.chat.open"
  ]);
  const attached = fs.readFileSync(executed[1][1].attachFiles[0].fsPath, "utf8");
  assert.match(attached, /Delegated triage: stable #8 AzureUX-ARM PR 17872514/);
  assert.match(attached, /Please triage PR 17872514 on the stable branch\./);
  assert.match(attached, /Triaged\./);
  assert.deepEqual(errors, []);
});
