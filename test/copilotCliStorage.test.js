"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  parseCopilotCliSession,
  scanCopilotCliSessions
} = require("../src/copilotCliStorage");
const { scanStorageRoots } = require("../src/chatStorage");

function rename(title, content = "", summary) {
  return {
    type: "assistant.message",
    data: {
      content,
      toolRequests: [{ name: "rename_chat", arguments: { title, summary } }]
    }
  };
}

for (const fixture of [
  {
    name: "recognizes tool-only renames",
    events: [rename("Renamed conversation")],
    title: "Renamed conversation",
    response: ""
  },
  {
    name: "processes mixed-content renames without exposing fallback summaries",
    events: [rename("Renamed conversation", "I renamed this conversation.", "Fallback summary")],
    title: "Renamed conversation",
    response: "I renamed this conversation."
  },
  {
    name: "lets a later mixed-content rename override a tool-only rename",
    events: [
      rename("Earlier title"),
      rename("Latest title", "Updated the conversation title.")
    ],
    title: "Latest title",
    response: "Updated the conversation title."
  },
  {
    name: "preserves rename order within and across assistant events",
    events: [
      rename("Earlier title", "First narration."),
      {
        type: "assistant.message",
        data: {
          content: "Second narration.",
          toolRequests: [
            { name: "rename_chat", arguments: { title: "Intermediate title" } },
            { name: "rename_chat", arguments: { title: "  Latest title  " } }
          ]
        }
      },
      rename(" "),
      rename(42),
      {
        type: "assistant.message",
        data: { toolRequests: [null, { name: "other_tool", arguments: { title: "Not a rename" } }] }
      }
    ],
    title: "Latest title",
    response: "First narration.\n\nSecond narration."
  },
  {
    name: "uses tool summaries for whitespace-only assistant content",
    events: [rename("Renamed conversation", " \n ", "Fallback summary")],
    title: "Renamed conversation",
    response: "Fallback summary"
  },
  {
    name: "prefers later narration over earlier fallback summaries",
    events: [
      rename("Earlier title", "", "Fallback summary"),
      rename("Latest title", "Narrated response.")
    ],
    title: "Latest title",
    response: "Narrated response."
  },
  {
    name: "falls back to metadata when no rename exists",
    events: [{ type: "assistant.message", data: { content: "Narrated response." } }],
    title: "Original metadata title",
    response: "Narrated response."
  },
  {
    name: "falls back to the first prompt without metadata",
    metadata: "",
    events: [],
    title: "Original prompt",
    response: ""
  },
  {
    name: "falls back to the default title without metadata or prompts",
    metadata: "",
    prompt: "",
    events: [],
    title: "Untitled CLI chat",
    response: ""
  },
  {
    name: "normalizes and truncates renamed titles",
    events: [rename(`  ${"word ".repeat(30)}  `, "Narrated response.")],
    title: `${"word ".repeat(30).trim().slice(0, 99)}...`,
    response: "Narrated response."
  }
]) {
  test(fixture.name, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-title-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(
      path.join(directory, "workspace.yaml"),
      fixture.metadata ?? "name: Original metadata title\n"
    );
    const eventsPath = path.join(directory, "events.jsonl");
    fs.writeFileSync(eventsPath, [
      { type: "user.message", data: { content: fixture.prompt ?? "Original prompt" } },
      ...fixture.events
    ].map((event) => JSON.stringify(event)).join("\n"));

    const session = await parseCopilotCliSession(directory, fs.statSync(eventsPath));

    assert.equal(session.title, fixture.title);
    assert.equal(session.messages[0].response, fixture.response);
    assert.equal(session.responseCount, fixture.response ? 1 : 0);
    assert.ok(session.searchableText.includes(fixture.title.toLowerCase()));
    if (!fixture.response.includes("Fallback summary")) {
      assert.doesNotMatch(session.searchableText, /fallback summary/i);
    }
    assert.equal("fallbackResponseParts" in session.messages[0], false);
  });
}

test("labels Copilot event storage without assuming which client created it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-sessions-"));
  const sessionDirectory = path.join(root, "session-id");
  const workspace = path.join(root, "project");
  fs.mkdirSync(sessionDirectory);
  fs.mkdirSync(workspace);
  fs.writeFileSync(
    path.join(sessionDirectory, "workspace.yaml"),
    [
      "id: session-id",
      `cwd: ${workspace}`,
      "name: Pi touchscreen research",
      "created_at: 2026-09-16T04:50:47.896Z"
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(sessionDirectory, "events.jsonl"),
    [
      JSON.stringify({
        type: "user.message",
        data: { content: "Should I add a touchscreen?" },
        timestamp: "2026-09-16T05:00:00.000Z"
      }),
      JSON.stringify({
        type: "assistant.message",
        data: { content: "Use a lightweight DSI controller." },
        timestamp: "2026-09-16T05:00:01.000Z"
      }),
      JSON.stringify({
        type: "tool.execution_complete",
        data: { result: { content: "SECRET_TOOL_OUTPUT" } },
        timestamp: "2026-09-16T05:00:02.000Z"
      }),
      JSON.stringify({
        type: "assistant.message",
        data: { content: "Avoid a second Chromium dashboard." },
        timestamp: "2026-09-16T05:00:03.000Z"
      })
    ].join("\n")
  );

  const result = await scanCopilotCliSessions(root);

  assert.equal(result.errors.length, 0);
  assert.equal(result.sessions.length, 1);
  const session = result.sessions[0];
  assert.equal(session.id, "session-id");
  assert.equal(session.title, "Pi touchscreen research");
  assert.equal(session.workspaceName, "project");
  assert.equal(session.sourceLabel, "Copilot session history");
  assert.equal(session.sourceKind, "copilot-cli");
  assert.equal(session.canContinue, false);
  assert.equal(session.messageCount, 1);
  assert.equal(session.responseCount, 1);
  assert.match(session.messages[0].response, /lightweight DSI controller/);
  assert.match(session.messages[0].response, /second Chromium dashboard/);
  assert.doesNotMatch(session.searchableText, /SECRET_TOOL_OUTPUT/);
});

test("falls back to tool summaries/results when assistant content is empty", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-fallback-"));
  const sessionDirectory = path.join(root, "session-id");
  const workspace = path.join(root, "project");
  fs.mkdirSync(sessionDirectory);
  fs.mkdirSync(workspace);
  fs.writeFileSync(
    path.join(sessionDirectory, "workspace.yaml"),
    [
      "id: session-id",
      `cwd: ${workspace}`,
      "name: Original long first-prompt title",
      "user_named: false",
      "created_at: 2026-09-16T04:50:47.896Z"
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(sessionDirectory, "events.jsonl"),
    [
      JSON.stringify({
        type: "user.message",
        data: { content: "Check the cache state" },
        timestamp: "2026-09-16T05:00:00.000Z"
      }),
      JSON.stringify({
        type: "assistant.message",
        data: {
          content: "",
          toolRequests: [
            {
              name: "rename_chat",
              arguments: { title: "Cache purge investigation", automatic: true }
            },
            {
              name: "some_tool",
              arguments: { summary: "Inspecting the full-server cache." }
            }
          ]
        },
        timestamp: "2026-09-16T05:00:01.000Z"
      }),
      JSON.stringify({
        type: "tool.execution_complete",
        data: { result: { content: "Found a stale 12.7 KB cache entry." } },
        timestamp: "2026-09-16T05:00:02.000Z"
      }),
      JSON.stringify({
        type: "session.task_complete",
        data: { summary: "Purge and recovery verified as consistent." },
        timestamp: "2026-09-16T05:00:03.000Z"
      })
    ].join("\n")
  );

  const result = await scanCopilotCliSessions(root);

  assert.equal(result.errors.length, 0);
  const session = result.sessions[0];
  assert.equal(session.title, "Cache purge investigation");
  assert.match(session.messages[0].response, /Inspecting the full-server cache/);
  assert.match(session.messages[0].response, /stale 12\.7 KB cache entry/);
  assert.match(session.messages[0].response, /Purge and recovery verified/);
  assert.match(session.searchableText, /stale 12\.7 kb cache entry/);
});

test("continues scanning when a CLI event stream is malformed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-errors-"));
  const validDirectory = path.join(root, "valid");
  const invalidDirectory = path.join(root, "invalid");
  fs.mkdirSync(validDirectory);
  fs.mkdirSync(invalidDirectory);
  fs.writeFileSync(
    path.join(validDirectory, "events.jsonl"),
    JSON.stringify({
      type: "user.message",
      data: { content: "Valid session" },
      timestamp: "2026-09-16T05:00:00.000Z"
    })
  );
  fs.writeFileSync(path.join(invalidDirectory, "events.jsonl"), "{not-json");

  const result = await scanCopilotCliSessions(root, { concurrency: 1 });

  assert.equal(result.sessions.length, 1);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /invalid JSON on line 1/);
});

// Native VS Code title tests (appended for the agent-host title fix).

function fakeNativeTitles(titlesById) {
  return {
    calls: { resolve: [], resolveMany: [] },
    async resolve(sessionId) {
      this.calls.resolve.push(sessionId);
      return titlesById[sessionId];
    },
    async resolveMany(sessionIds) {
      this.calls.resolveMany.push([...sessionIds]);
      return new Map(sessionIds.map((id) => [id, titlesById[id]]));
    }
  };
}

function agentHostFixture({ id, name, promptCount = 1, rename } = {}) {
  const sessionId = id || "22b3c5d1-6ae9-4d6b-96b1-841b1f78c359";
  const events = [];
  for (let index = 0; index < promptCount; index += 1) {
    events.push({
      type: "user.message",
      data: { content: index === 0 ? name : `Follow-up prompt ${index + 1}` },
      timestamp: `2026-11-10T10:${String(index).padStart(2, "0")}:00.000Z`
    });
    events.push({
      type: "assistant.message",
      data: { content: `Response ${index + 1}.` },
      timestamp: `2026-11-10T10:${String(index).padStart(2, "0")}:01.000Z`
    });
  }
  if (rename) {
    events.push({
      type: "assistant.message",
      data: { content: "", toolRequests: [{ name: "rename_chat", arguments: { title: rename } }] }
    });
  }
  return { sessionId, events };
}

test("uses the native VS Code title for an agent-host session", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-native-title-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { sessionId, events } = agentHostFixture({
    promptCount: 22,
    name: "https://msazure.visualstudio.com/One/_git/AzureUX-ARM-PostDeployment/pullrequest/15494148 Check the feature flags for sami recovery"
  });
  fs.writeFileSync(
    path.join(directory, "workspace.yaml"),
    [
      `id: ${sessionId}`,
      "cwd: /Users/jonwomack/projects/azure-arm",
      "client_name: vscode-agent-host",
      "name: https://msazure.visualstudio.com/One/_git/AzureUX-ARM-PostDeployment/pullrequest/15494148 Check the feature flags for sami recovery",
      "created_at: 2026-11-10T10:00:00.000Z"
    ].join("\n")
  );
  const eventsPath = path.join(directory, "events.jsonl");
  fs.writeFileSync(eventsPath, events.map((event) => JSON.stringify(event)).join("\n"));

  const nativeTitles = fakeNativeTitles({
    [sessionId]: {
      title: "Check feature flags for sami recovery",
      source: "auto",
      origin: "peerChatBacking:customChatTitle:default",
      fingerprint: "native-fingerprint-v1"
    }
  });
  const session = await parseCopilotCliSession(directory, fs.statSync(eventsPath), { nativeTitles });

  assert.equal(session.id, sessionId);
  assert.equal(session.title, "Check feature flags for sami recovery");
  assert.equal(session.nativeTitle, "Check feature flags for sami recovery");
  assert.equal(session.nativeTitleSource, "auto");
  assert.equal(session.nativeTitleOrigin, "peerChatBacking:customChatTitle:default");
  assert.equal(session.nativeTitleFingerprint, "native-fingerprint-v1");
  assert.equal(session.messageCount, 22);
  assert.equal(session.key, `copilot-cli:${eventsPath}`);
  assert.ok(session.searchableText.includes("check feature flags for sami recovery"));
  assert.ok(session.searchableText.includes("15494148"));
});

test("prefers the native title over a transcript rename", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-native-beats-rename-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { sessionId, events } = agentHostFixture({
    name: "Original prompt",
    rename: "Renamed in transcript"
  });
  fs.writeFileSync(
    path.join(directory, "workspace.yaml"),
    [`id: ${sessionId}`, "name: Original metadata title"].join("\n")
  );
  const eventsPath = path.join(directory, "events.jsonl");
  fs.writeFileSync(eventsPath, events.map((event) => JSON.stringify(event)).join("\n"));

  const session = await parseCopilotCliSession(directory, fs.statSync(eventsPath), {
    nativeTitles: fakeNativeTitles({
      [sessionId]: { title: "Native VS Code title", source: "user", fingerprint: "fp-1" }
    })
  });
  assert.equal(session.title, "Native VS Code title");
});

test("applies a native title update on re-parse", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-native-update-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { sessionId, events } = agentHostFixture({ name: "Original prompt" });
  fs.writeFileSync(
    path.join(directory, "workspace.yaml"),
    [`id: ${sessionId}`, "name: Original metadata title"].join("\n")
  );
  const eventsPath = path.join(directory, "events.jsonl");
  fs.writeFileSync(eventsPath, events.map((event) => JSON.stringify(event)).join("\n"));

  const first = await parseCopilotCliSession(directory, fs.statSync(eventsPath), {
    nativeTitles: fakeNativeTitles({
      [sessionId]: { title: "First native title", source: "auto", fingerprint: "fp-1" }
    })
  });
  assert.equal(first.title, "First native title");
  assert.equal(first.nativeTitleFingerprint, "fp-1");

  const second = await parseCopilotCliSession(directory, fs.statSync(eventsPath), {
    nativeTitles: fakeNativeTitles({
      [sessionId]: { title: "Renamed native title", source: "user", fingerprint: "fp-2" }
    })
  });
  assert.equal(second.title, "Renamed native title");
  assert.equal(second.nativeTitleFingerprint, "fp-2");
  assert.notEqual(second.nativeTitleFingerprint, first.nativeTitleFingerprint);
});

test("falls back when native metadata is missing, empty, or unreadable", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-native-fallback-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { sessionId, events } = agentHostFixture({ name: "Original prompt" });
  fs.writeFileSync(
    path.join(directory, "workspace.yaml"),
    [`id: ${sessionId}`, "name: Original metadata title"].join("\n")
  );
  const eventsPath = path.join(directory, "events.jsonl");
  fs.writeFileSync(eventsPath, events.map((event) => JSON.stringify(event)).join("\n"));

  for (const nativeTitles of [
    fakeNativeTitles({}),
    fakeNativeTitles({ [sessionId]: { title: "   ", fingerprint: "fp-empty" } }),
    fakeNativeTitles({ [sessionId]: { title: undefined, fingerprint: "fp-undefined" } }),
    {
      async resolve() {
        throw new Error("native databases unavailable");
      },
      async resolveMany() {
        throw new Error("native databases unavailable");
      }
    }
  ]) {
    const session = await parseCopilotCliSession(directory, fs.statSync(eventsPath), { nativeTitles });
    assert.equal(session.title, "Original metadata title");
  }
});

test("scan pre-warms native titles once for all sessions", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-native-scan-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const sessionId of ["session-a", "session-b"]) {
    const sessionDirectory = path.join(root, sessionId);
    fs.mkdirSync(sessionDirectory);
    fs.writeFileSync(
      path.join(sessionDirectory, "workspace.yaml"),
      [`id: ${sessionId}`, `name: Metadata ${sessionId}`].join("\n")
    );
    fs.writeFileSync(
      path.join(sessionDirectory, "events.jsonl"),
      JSON.stringify({ type: "user.message", data: { content: `Prompt ${sessionId}` } })
    );
  }
  const nativeTitles = fakeNativeTitles({
    "session-a": { title: "Native A", fingerprint: "fp-a" },
    "session-b": { title: "Native B", fingerprint: "fp-b" }
  });
  const result = await scanCopilotCliSessions(root, { nativeTitles });
  assert.equal(result.errors.length, 0);
  assert.deepEqual(
    result.sessions.map((session) => session.title).sort(),
    ["Native A", "Native B"]
  );
  assert.equal(nativeTitles.calls.resolveMany.length, 1);
  assert.deepEqual([...nativeTitles.calls.resolveMany[0]].sort(), ["session-a", "session-b"]);
});

// Delegated-session fixtures: the repro shape — a persisted agent-host
// session whose workspace.yaml name is a YAML block scalar (displayed
// title first, then additional task text) and whose user messages carry
// parentAgentTaskId metadata. Fixture content is invented; no private
// conversation content is copied here.

const noNativeTitles = {
  async resolve() {
    return undefined;
  },
  async resolveMany(ids) {
    return new Map(ids.map((id) => [id, undefined]));
  }
};

function delegatedSessionDirectory(t, {
  id = "69a70cc3-6288-49d4-905a-d3fa00a504cb",
  nameLines = [
    "name: |-",
    "  Delegated triage: stable #8 AzureUX-ARM PR 17872514",
    "",
    "  Triage the stable branch PR and report back."
  ],
  tasks = ["task-1", "task-2"],
  prompt = "Please triage PR 17872514 on the stable branch."
} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-delegated-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, "workspace.yaml"), [
    `id: ${id}`,
    "cwd: /tmp/AzureUX-ARM",
    "client_name: vscode-agent-host",
    ...nameLines,
    "created_at: 2026-11-30T10:00:00.000Z"
  ].join("\n"));
  const events = tasks.flatMap((taskId, index) => [
    {
      type: "user.message",
      data: {
        content: index === 0 ? prompt : `Follow-up ${index + 1} for PR 17872514.`,
        parentAgentTaskId: taskId
      },
      timestamp: `2026-11-30T10:0${index}:00.000Z`
    },
    {
      type: "assistant.message",
      data: { content: `Triaged part ${index + 1}.` },
      timestamp: `2026-11-30T10:0${index}:01.000Z`
    }
  ]);
  const eventsPath = path.join(directory, "events.jsonl");
  fs.writeFileSync(eventsPath, events.map((event) => JSON.stringify(event)).join("\n"));
  return { id, directory, eventsPath };
}

test("resolves a delegated session's block-scalar name instead of showing '|-'", async (t) => {
  const { directory, eventsPath } = delegatedSessionDirectory(t);
  const session = await parseCopilotCliSession(
    directory,
    fs.statSync(eventsPath),
    { nativeTitles: noNativeTitles }
  );

  assert.notEqual(session.title, "|-");
  assert.ok(session.title.startsWith("Delegated triage: stable #8 AzureUX-ARM PR 17872514"));
  assert.match(session.title, /Triage the stable branch PR/);
  assert.ok(session.searchableText.includes("delegated triage"));
  assert.ok(session.searchableText.includes("stable #8"));
  assert.ok(session.searchableText.includes("17872514"));
  assert.equal(session.isDelegated, true);
  assert.equal(session.parentAgentTaskId, "task-1");
  assert.deepEqual(session.parentAgentTaskIds, ["task-1", "task-2"]);
  assert.ok(session.searchableText.includes("delegated"));
  assert.ok(session.searchableText.includes("task-1"));
  assert.equal(session.messageCount, 2);
  assert.equal(session.workspaceName, "AzureUX-ARM");
});

test("a native title still wins over a delegated session's block-scalar name", async (t) => {
  const { directory, eventsPath } = delegatedSessionDirectory(t);
  const session = await parseCopilotCliSession(
    directory,
    fs.statSync(eventsPath),
    {
      nativeTitles: fakeNativeTitles({
        "69a70cc3-6288-49d4-905a-d3fa00a504cb": {
          title: "Delegated triage: stable #8 AzureUX-ARM PR 17872514",
          source: "agent",
          fingerprint: "fp-delegated"
        }
      })
    }
  );
  assert.equal(session.title, "Delegated triage: stable #8 AzureUX-ARM PR 17872514");
  assert.equal(session.isDelegated, true);
});

test("parses folded block scalars and falls back from an empty block name", async (t) => {
  const folded = delegatedSessionDirectory(t, {
    nameLines: [
      "name: >-",
      "  Delegated triage: stable #8",
      "  AzureUX-ARM PR 17872514"
    ]
  });
  const foldedSession = await parseCopilotCliSession(
    folded.directory,
    fs.statSync(folded.eventsPath),
    { nativeTitles: noNativeTitles }
  );
  assert.equal(
    foldedSession.title,
    "Delegated triage: stable #8 AzureUX-ARM PR 17872514"
  );

  const empty = delegatedSessionDirectory(t, {
    id: "aaaaaaaa-1111-2222-3333-444444444444",
    nameLines: ["name: |-"]
  });
  const emptySession = await parseCopilotCliSession(
    empty.directory,
    fs.statSync(empty.eventsPath),
    { nativeTitles: noNativeTitles }
  );
  assert.notEqual(emptySession.title, "|-");
  assert.ok(emptySession.title.startsWith("Please triage PR 17872514"));
});

test("records distinct parent agent task ids across delegated follow-ups", async (t) => {
  const { directory, eventsPath } = delegatedSessionDirectory(t, {
    tasks: ["task-a", "task-b", "task-a"]
  });
  const session = await parseCopilotCliSession(
    directory,
    fs.statSync(eventsPath),
    { nativeTitles: noNativeTitles }
  );
  assert.equal(session.isDelegated, true);
  assert.equal(session.parentAgentTaskId, "task-a");
  assert.deepEqual(session.parentAgentTaskIds, ["task-a", "task-b"]);

  const topLevel = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-toplevel-"));
  t.after(() => fs.rmSync(topLevel, { recursive: true, force: true }));
  fs.writeFileSync(path.join(topLevel, "workspace.yaml"), "name: Top-level chat\n");
  const topLevelEvents = path.join(topLevel, "events.jsonl");
  fs.writeFileSync(topLevelEvents, JSON.stringify({
    type: "user.message",
    data: { content: "A top-level prompt" }
  }));
  const plain = await parseCopilotCliSession(
    topLevel,
    fs.statSync(topLevelEvents),
    { nativeTitles: noNativeTitles }
  );
  assert.equal(plain.isDelegated, false);
  assert.equal(plain.parentAgentTaskId, undefined);
  assert.deepEqual(plain.parentAgentTaskIds, []);
});

test("finds a delegated child in the Copilot scan without any parent session on disk", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-delegated-scan-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { id, directory } = delegatedSessionDirectory(t);
  fs.cpSync(directory, path.join(root, id), { recursive: true });

  // The ordinary top-level (native chatSessions) listing has no such
  // session: delegated children are not native top-level chats.
  const native = await scanStorageRoots([{
    path: path.join(root, "empty-native"),
    id: "stable",
    label: "VS Code"
  }]);
  assert.equal(native.sessions.length, 0);

  const result = await scanCopilotCliSessions(root, { nativeTitles: noNativeTitles });
  assert.equal(result.errors.length, 0);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].id, id);
  assert.equal(result.sessions[0].isDelegated, true);
  assert.ok(result.sessions[0].title.startsWith("Delegated triage: stable #8"));
});

test("keeps duplicate titles with distinct session ids as separate sessions", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-duplicate-titles-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const id of [
    "11111111-1111-1111-1111-111111111111",
    "22222222-2222-2222-2222-222222222222"
  ]) {
    const { directory } = delegatedSessionDirectory(t, { id });
    fs.cpSync(directory, path.join(root, id), { recursive: true });
  }
  const result = await scanCopilotCliSessions(root, { nativeTitles: noNativeTitles });
  assert.equal(result.sessions.length, 2);
  assert.deepEqual(
    result.sessions.map((session) => session.id).sort(),
    [
      "11111111-1111-1111-1111-111111111111",
      "22222222-2222-2222-2222-222222222222"
    ]
  );
  assert.ok(result.sessions.every((session) =>
    session.title.startsWith("Delegated triage: stable #8")));
  assert.equal(new Set(result.sessions.map((session) => session.key)).size, 2);
});

test("missing parent metadata and malformed sessions do not break delegated discovery", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-delegated-robust-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // No workspace.yaml at all; delegation is still visible from events.
  const noMetadata = path.join(root, "33333333-3333-3333-3333-333333333333");
  fs.mkdirSync(noMetadata);
  fs.writeFileSync(path.join(noMetadata, "events.jsonl"), [
    JSON.stringify({
      type: "user.message",
      data: { content: "Delegated work without metadata", parentAgentTaskId: "task-x" }
    }),
    JSON.stringify({ type: "assistant.message", data: { content: "Done." } })
  ].join("\n"));

  // Some turns carry no parentAgentTaskId; the session is still delegated
  // from the turns that do.
  const partial = path.join(root, "44444444-4444-4444-4444-444444444444");
  fs.mkdirSync(partial);
  fs.writeFileSync(path.join(partial, "workspace.yaml"), "name: Partial delegation\n");
  fs.writeFileSync(path.join(partial, "events.jsonl"), [
    JSON.stringify({ type: "user.message", data: { content: "First turn" } }),
    JSON.stringify({
      type: "user.message",
      data: { content: "Delegated turn", parentAgentTaskId: "task-y" }
    })
  ].join("\n"));

  const broken = path.join(root, "broken");
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, "events.jsonl"), "{not-json");

  const result = await scanCopilotCliSessions(root, { nativeTitles: noNativeTitles });
  assert.equal(result.sessions.length, 2);
  const byId = new Map(result.sessions.map((session) => [session.id, session]));
  assert.equal(byId.get("33333333-3333-3333-3333-333333333333").isDelegated, true);
  assert.deepEqual(
    byId.get("33333333-3333-3333-3333-333333333333").parentAgentTaskIds,
    ["task-x"]
  );
  assert.equal(byId.get("44444444-4444-4444-4444-444444444444").isDelegated, true);
  assert.deepEqual(
    byId.get("44444444-4444-4444-4444-444444444444").parentAgentTaskIds,
    ["task-y"]
  );
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /invalid JSON/);
});

// A delegated session surfaces VS Code's native title (not the stored task
// text) even when the sqlite3 CLI is missing, through the pure-JS reader:
// the reported repro — the transcript's workspace.yaml name is the full
// "Delegated triage..." task text, while VS Code displays
// "PR #8 — Hamid feedback and Wednesday prep" from its native database.
test("a delegated session surfaces its native title without the sqlite3 CLI", async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    t.skip("node:sqlite is not available");
    return;
  }
  const sessionId = "69a70cc3-6288-49d4-905a-d3fa00a504cb";
  const backingId = "fff9957d-ba20-43bc-bf09-bfbcf0397590";
  const peerUri = `ahp-chat://default/${Buffer.from(`copilotcli:/${backingId}`, "utf8").toString("base64")}`;
  const productDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-cli-native-wasm-"));
  t.after(() => fs.rmSync(productDir, { recursive: true, force: true }));
  const agentDir = path.join(productDir, "agentSessionData");
  const buildDb = (dbPath, rows) => {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE session_metadata (key TEXT PRIMARY KEY, value TEXT)");
      const insert = db.prepare("INSERT INTO session_metadata (key, value) VALUES (?, ?)");
      for (const [key, value] of Object.entries(rows)) {
        insert.run(key, value);
      }
    } finally {
      db.close();
    }
  };
  buildDb(path.join(agentDir, sessionId, "session.db"), { peerChatBacking: peerUri });
  buildDb(path.join(agentDir, backingId, "session.db"), {
    [`customChatTitle:${peerUri}`]: "PR #8 — Hamid feedback and Wednesday prep",
    [`customChatTitleSource:${peerUri}`]: "auto"
  });

  const { directory, eventsPath } = delegatedSessionDirectory(t, { id: sessionId });
  const session = await parseCopilotCliSession(
    directory,
    fs.statSync(eventsPath),
    {
      nativeTitleOptions: {
        userDataRoots: [productDir],
        spawnFn: () => {
          throw new Error("spawn sqlite3 ENOENT");
        }
      }
    }
  );

  assert.equal(session.title, "PR #8 — Hamid feedback and Wednesday prep");
  assert.equal(session.nativeTitle, "PR #8 — Hamid feedback and Wednesday prep");
  assert.equal(session.nativeTitleOrigin, "peerChatBacking:customChatTitle:default");
  assert.equal(session.isDelegated, true);
  assert.ok(session.searchableText.includes("hamid feedback"));
  assert.ok(session.searchableText.includes("delegated triage"));
});
