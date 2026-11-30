"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { pathToFileURL } = require("node:url");
const { createNativeTitleResolver } = require("./nativeChatTitles");

function defaultCopilotCliRoot() {
  return path.join(os.homedir(), ".copilot", "session-state");
}

function parseScalarValue(rawValue) {
  const value = rawValue.trim();
  if (!value) {
    return undefined;
  }
  if (value.startsWith("\"") || value.startsWith("'")) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

// Minimal parser for the flat subset of YAML that Copilot clients write
// into workspace.yaml: top-level `key: value` lines plus literal (|) and
// folded (>) block scalars. Agent-host sessions write long task text as a
// block scalar:
//
//   name: |-
//     Delegated triage: stable #8 AzureUX-ARM PR 17872514
//
//     Triage the stable branch PR and report back.
//
// A single-line regex over the raw text returns the block indicator ("|-")
// as the value. That string is truthy, so it used to win over the first
// prompt and become the displayed (and searched) title, making the session
// unfindable by its real title whenever no native title resolved. Block
// content is the indented lines that follow, de-indented by the first
// content line's indent; a non-blank line at or below the key's indent
// ends the block. Chomping follows YAML: "-" strips the trailing newline,
// "+" keeps trailing blank lines, and the default clips to one newline.
function parseWorkspaceYaml(text) {
  const values = {};
  const lines = text.split(/\r?\n/);
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    index += 1;
    if (!line.trim() || line.trimStart().startsWith("#")) {
      continue;
    }
    const match = line.match(/^([A-Za-z0-9_-]+):(?:\s+(.*))?\s*$/);
    if (!match) {
      continue;
    }
    const [, key, rawValue] = match;
    const value = (rawValue || "").trim();
    const block = value.match(/^([|>])([+-]?)$/);
    if (!block) {
      const parsed = parseScalarValue(value);
      if (parsed !== undefined) {
        values[key] = parsed;
      }
      continue;
    }
    const [, style, chomping] = block;
    const content = [];
    let contentIndent;
    let trailingBlanks = 0;
    while (index < lines.length) {
      const candidate = lines[index];
      if (!candidate.trim()) {
        content.push("");
        trailingBlanks += 1;
        index += 1;
        continue;
      }
      const indent = candidate.match(/^( *)/)[1].length;
      if (indent === 0) {
        break;
      }
      if (contentIndent === undefined) {
        contentIndent = indent;
      }
      if (indent < contentIndent) {
        break;
      }
      trailingBlanks = 0;
      content.push(candidate.slice(contentIndent));
      index += 1;
    }
    while (content.length > 0 && content[content.length - 1] === "") {
      content.pop();
    }
    let joined;
    if (style === "|") {
      joined = content.join("\n");
    } else {
      // Folded: a single newline between non-blank lines becomes a space;
      // blank lines (paragraph breaks) keep their newlines.
      joined = content.join("\n").replace(/([^\n])\n([^\n])/g, "$1 $2");
    }
    if (chomping === "-") {
      values[key] = joined;
    } else if (chomping === "+") {
      values[key] = joined + "\n".repeat(trailingBlanks + 1);
    } else {
      values[key] = joined ? `${joined}\n` : "";
    }
  }
  return values;
}

async function readMetadata(sessionDirectory) {
  try {
    const text = await fs.promises.readFile(
      path.join(sessionDirectory, "workspace.yaml"),
      "utf8"
    );
    const values = parseWorkspaceYaml(text);
    const textValue = (value) => (
      typeof value === "string" && value.trim() ? value : undefined
    );
    return {
      id: textValue(values.id)?.trim(),
      cwd: textValue(values.cwd)?.trim(),
      name: textValue(values.name),
      createdAt: textValue(values.createdAt)?.trim()
    };
  } catch (error) {
    if (error.code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

async function pathExists(value) {
  if (!value) {
    return false;
  }
  try {
    await fs.promises.access(value, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function truncate(value, maximum) {
  const normalized = String(value).replace(/\s+/g, " ").trim();
  return normalized.length > maximum
    ? `${normalized.slice(0, maximum - 1)}...`
    : normalized;
}

async function parseCopilotCliSession(sessionDirectory, stats, options = {}) {
  const eventsPath = path.join(sessionDirectory, "events.jsonl");
  const metadata = await readMetadata(sessionDirectory);
  const messages = [];
  let firstTimestamp;
  let lineNumber = 0;
  let latestRenameTitle;
  // A delegated (sub-agent) session records the parent agent task that
  // delegated each turn in its user-message metadata
  // (`data.parentAgentTaskId`). A session can be delegated repeatedly, so
  // keep the distinct task ids in first-seen order; their presence is what
  // marks the session as delegated. The task id is the only parent
  // association the transcript itself carries — it is not a parent session
  // id, and no parent session is fabricated from it.
  const parentAgentTaskIds = [];
  const seenParentAgentTaskIds = new Set();
  const noteParentAgentTaskId = (value) => {
    if (typeof value !== "string") {
      return;
    }
    const taskId = value.trim();
    if (!taskId || seenParentAgentTaskIds.has(taskId)) {
      return;
    }
    seenParentAgentTaskIds.add(taskId);
    parentAgentTaskIds.push(taskId);
  };
  const lines = readline.createInterface({
    input: fs.createReadStream(eventsPath, { encoding: "utf8" }),
    crlfDelay: Infinity
  });

  for await (const rawLine of lines) {
    lineNumber += 1;
    if (!rawLine.trim()) {
      continue;
    }
    let event;
    try {
      event = JSON.parse(rawLine);
    } catch (error) {
      throw new Error(`invalid JSON on line ${lineNumber}: ${error.message}`);
    }
    noteParentAgentTaskId(event.data?.parentAgentTaskId);
    if (!firstTimestamp && event.timestamp) {
      firstTimestamp = Date.parse(event.timestamp);
    }
    if (event.type === "user.message" && typeof event.data?.content === "string") {
      messages.push({
        prompt: event.data.content,
        response: "",
        timestamp: event.timestamp ? Date.parse(event.timestamp) : undefined,
        fallbackResponseParts: []
      });
    } else if (
      event.type === "assistant.message"
      && messages.length > 0
    ) {
      const message = messages.at(-1);
      if (typeof event.data?.content === "string" && event.data.content.trim()) {
        message.response = [message.response, event.data.content]
          .filter(Boolean)
          .join("\n\n");
      }
      if (Array.isArray(event.data?.toolRequests)) {
        for (const toolRequest of event.data.toolRequests) {
          const summary = toolRequest?.arguments?.summary;
          if (typeof summary === "string" && summary.trim()) {
            message.fallbackResponseParts.push(summary);
          }
          if (
            toolRequest?.name === "rename_chat"
            && typeof toolRequest?.arguments?.title === "string"
            && toolRequest.arguments.title.trim()
          ) {
            latestRenameTitle = toolRequest.arguments.title.trim();
          }
        }
      }
    } else if (
      event.type === "tool.execution_complete"
      && typeof event.data?.result?.content === "string"
      && event.data.result.content.trim()
      && messages.length > 0
    ) {
      messages.at(-1).fallbackResponseParts.push(event.data.result.content);
    } else if (
      event.type === "session.task_complete"
      && typeof event.data?.summary === "string"
      && event.data.summary.trim()
      && messages.length > 0
    ) {
      messages.at(-1).fallbackResponseParts.push(event.data.summary);
    }
  }

  // Some turns never emit narrated assistant content (e.g. tool-call-only
  // turns like automatic chat renames). For those, fall back to the text
  // surfaced via tool-call summaries, tool results, or the task-complete
  // summary so the turn isn't indexed/displayed as blank.
  for (const message of messages) {
    if (!message.response.trim() && message.fallbackResponseParts.length > 0) {
      message.response = message.fallbackResponseParts.join("\n\n");
    }
    delete message.fallbackResponseParts;
  }

  const id = metadata.id || path.basename(sessionDirectory);
  const workspacePath = metadata.cwd;
  const workspaceExists = await pathExists(workspacePath);
  const workspaceName = workspacePath ? path.basename(workspacePath) : "No workspace";
  const createdAt = Date.parse(metadata.createdAt || "") || firstTimestamp || stats.birthtimeMs;
  // VS Code's own title for an agent-host conversation lives in its native
  // session databases, not in this transcript: see nativeChatTitles.js. It
  // takes precedence over the transcript rename / workspace.yaml name /
  // first prompt, matching what VS Code displays. Any failure resolves to
  // no native title, preserving the previous behavior.
  const nativeTitles = options.nativeTitles
    || createNativeTitleResolver(options.nativeTitleOptions);
  let nativeTitle;
  try {
    nativeTitle = await nativeTitles.resolve(id);
    if (!nativeTitle?.title && path.basename(sessionDirectory) !== id) {
      const byDirectory = await nativeTitles.resolve(path.basename(sessionDirectory));
      if (byDirectory?.title) {
        nativeTitle = byDirectory;
      }
    }
  } catch {
    nativeTitle = undefined;
  }
  // A native title is already normalized by the resolver, but a caller
  // supplied resolver could return a blank one; never let whitespace win
  // over the transcript fallbacks.
  const nativeTitleText = typeof nativeTitle?.title === "string"
    ? nativeTitle.title.trim()
    : undefined;
  const title = truncate(
    nativeTitleText || latestRenameTitle || metadata.name
      || messages.find((message) => message.prompt.trim())?.prompt
      || "Untitled CLI chat",
    100
  );

  return {
    key: `copilot-cli:${eventsPath}`,
    id,
    title,
    nativeTitle: nativeTitleText || undefined,
    nativeTitleSource: nativeTitle?.source,
    nativeTitleOrigin: nativeTitle?.origin,
    nativeTitleFingerprint: nativeTitle?.fingerprint,
    workspaceName,
    workspaceUri: workspacePath ? pathToFileURL(workspacePath).toString() : undefined,
    workspacePath,
    workspaceFolders: workspacePath ? [{
      name: workspaceName,
      location: workspacePath,
      uri: pathToFileURL(workspacePath).toString()
    }] : [],
    workspaceExists,
    sourceProduct: "copilot-cli",
    sourceLabel: "Copilot session history",
    sourceKind: "copilot-cli",
    // Delegated children are real, persisted conversations, not top-level
    // chats: surface them as their own results (never nested under, or
    // replaced by, a parent) and keep the parent task association so a
    // match stays findable without first opening the parent chat.
    isDelegated: parentAgentTaskIds.length > 0,
    parentAgentTaskId: parentAgentTaskIds[0],
    parentAgentTaskIds,
    canContinue: false,
    storageDirectory: sessionDirectory,
    filePath: eventsPath,
    createdAt,
    modifiedAt: stats.mtimeMs,
    fileSizeBytes: stats.size,
    messageCount: messages.length,
    responseCount: messages.filter((message) => message.response).length,
    searchableText: [
      title,
      // The displayed title can be a native title that says nothing about
      // the stored task text (e.g. "PR #8 — Hamid feedback..." over a
      // "Delegated triage..." workspace.yaml name): keep the transcript
      // rename and name searchable too, so the chat stays findable by
      // either its real title or its task text.
      metadata.name,
      latestRenameTitle,
      workspaceName,
      "Copilot session history",
      ...(parentAgentTaskIds.length > 0 ? ["delegated", ...parentAgentTaskIds] : []),
      ...messages.flatMap((message) => [message.prompt, message.response])
    ].filter(Boolean).join("\n").toLowerCase(),
    messages
  };
}

async function scanCopilotCliSessions(root = defaultCopilotCliRoot(), options = {}) {
  const sessions = [];
  const errors = [];
  let entries;
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") {
      errors.push(`${root}: ${error.message}`);
    }
    return { sessions, errors };
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const sessionDirectory = path.join(root, entry.name);
    const eventsPath = path.join(sessionDirectory, "events.jsonl");
    try {
      const stats = await fs.promises.stat(eventsPath);
      candidates.push({ sessionDirectory, eventsPath, stats });
    } catch (error) {
      if (error.code !== "ENOENT") {
        errors.push(`${eventsPath}: ${error.message}`);
      }
    }
  }
  candidates.sort((left, right) => right.stats.mtimeMs - left.stats.mtimeMs);

  const nativeTitles = options.nativeTitles
    || createNativeTitleResolver(options.nativeTitleOptions);
  try {
    await nativeTitles.resolveMany(candidates.map((candidate) => path.basename(candidate.sessionDirectory)));
  } catch {
    // Native titles are best-effort; the scan continues without them.
  }

  const concurrency = Math.max(1, Math.min(options.concurrency || 4, candidates.length || 1));
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < candidates.length && options.shouldContinue?.() !== false) {
      const candidate = candidates[nextIndex];
      nextIndex += 1;
      try {
        const session = await parseCopilotCliSession(
          candidate.sessionDirectory,
          candidate.stats,
          { nativeTitles }
        );
        if (options.shouldContinue?.() === false) {
          continue;
        }
        sessions.push(session);
        await options.onSession?.(session);
      } catch (error) {
        errors.push(`${candidate.eventsPath}: ${error.message}`);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  sessions.sort((left, right) => right.modifiedAt - left.modifiedAt);
  return { sessions, errors };
}

module.exports = {
  defaultCopilotCliRoot,
  parseCopilotCliSession,
  scanCopilotCliSessions
};
