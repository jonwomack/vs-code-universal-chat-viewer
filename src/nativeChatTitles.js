"use strict";

// Native VS Code title metadata for Copilot session-state transcripts.
//
// A Copilot session-state transcript (events.jsonl + workspace.yaml) does not
// always carry the title VS Code shows for that conversation. For agent-host
// sessions (workspace.yaml client_name: vscode-agent-host) VS Code stores its
// title in its own native databases instead:
//
//   <VS Code user-data>/<product>/agentSessionData/*/session.db
//
// Each session.db has a session_metadata table (key TEXT, value TEXT) with
// rows such as:
//
//   peerChatBacking = ahp-chat://default/<base64>
//       where base64 decodes to "copilotcli:/<session-id>"; the original
//       session's native database points at its backing chat this way.
//   customChatTitle:ahp-chat://<authority>/<base64> = <title>
//   customChatTitleSource:ahp-chat://<authority>/<base64> = auto|agent|user
//       the backing chat's database holds the title VS Code displays, keyed
//       by the peer-chat URI whose payload is the session id.
//   customTitle = <title>
//   customTitleSource = auto|agent|user
//       the title on the session's own native database, linked to a
//       transcript through defaultChatProviderData /
//       agentHost.chatProviderData JSON ({ "sdkSessionId": "<session-id>" })
//       or because the database directory is named after the session id.
//
// Title precedence for a transcript (highest first):
//   1. customChatTitle for the session id, authority "default" first
//   2. bare customTitle linked to the session id
//   3. customChatTitle for the session id from any other authority
//   4. the same three, reached through peerChatBacking (the backing chat's
//      database, when the transcript's own database only holds the link)
//   5. the transcript's own rename_chat / workspace.yaml name / first prompt
//      (resolved by copilotCliStorage.js, unchanged)
//
// The transcript's identity and the backing chat's identity stay separate:
// a title is only applied when the decoded peer-URI payload names exactly
// the transcript being resolved (or its backing session, for the chain).
//
// Dedup note (checked against live data 2026-11-11): the extension's two
// indexes have disjoint id spaces — VS Code chatSessions ids never coincide
// with Copilot session-state ids, and no sdkSessionId link appears in both
// — so no alias-aware deduplication of indexed sessions is needed. The
// alias links above are used for title resolution only, never to merge or
// drop an indexed session.
//
// Reads are strictly read-only. The primary reader is the sqlite3 CLI,
// invoked with an immutable=1 URI and only SELECT statements, so it never
// creates -shm / -wal sidecar files next to VS Code's live databases and
// never writes. When the CLI is unavailable (notably Windows, which ships
// no sqlite3 executable), the reader falls back to a bundled pure-JavaScript
// SQLite implementation (sql.js, WebAssembly) that reads each database file
// into memory and runs the same SELECT. The fallback is only used when a
// CLI batch returns nothing at all, and once it has produced a title the
// resolver keeps using it instead of spawning a missing CLI on every scan.
// One caveat of both readers is that a title VS Code has only just written
// (still in the database's WAL, uncheckpointed) may not be visible until VS
// Code checkpoints; the next refresh then picks it up. Any failure
// (sqlite3 missing, corrupt or locked database, malformed metadata) resolves
// to "no native title" so existing transcript-based titles keep working.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const FIELD_SEPARATOR = "";
const SQLITE_TIMEOUT_MS = 10000;
const MAX_SQLITE_OUTPUT_BYTES = 64 * 1024 * 1024;

function defaultUserDataRoots() {
  const home = os.homedir();
  if (process.platform === "darwin") {
    return [
      path.join(home, "Library", "Application Support", "Code"),
      path.join(home, "Library", "Application Support", "Code - Insiders")
    ];
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (!appData) {
      return [];
    }
    return [
      path.join(appData, "Code"),
      path.join(appData, "Code - Insiders")
    ];
  }
  return [
    path.join(home, ".config", "Code"),
    path.join(home, ".config", "Code - Insiders")
  ];
}

function base64Variants(text) {
  const standard = Buffer.from(text, "utf8").toString("base64");
  const urlSafe = standard.replace(/\+/g, "-").replace(/\//g, "_");
  return [...new Set([
    standard,
    standard.replace(/=+$/, ""),
    urlSafe,
    urlSafe.replace(/=+$/, "")
  ])];
}

function encodePeerPayload(sessionId, scheme = "copilotcli") {
  return Buffer.from(`${scheme}:/${sessionId}`, "utf8").toString("base64");
}

function decodeBase64Lenient(text) {
  if (typeof text !== "string" || !text) {
    return undefined;
  }
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded)) {
    return undefined;
  }
  let decoded;
  try {
    decoded = Buffer.from(padded, "base64").toString("utf8");
  } catch {
    return undefined;
  }
  // Reject inputs that only decode because invalid bytes were dropped.
  const roundTrip = Buffer.from(decoded, "utf8").toString("base64").replace(/=+$/, "");
  if (roundTrip !== normalized.replace(/=+$/, "")) {
    return undefined;
  }
  return decoded;
}

// Parses "ahp-chat://<authority>/<base64>" where the payload decodes to
// "copilotcli:/<id>" or "ahp-session:/<id>". Returns undefined when the
// value is missing or malformed; never throws.
function decodePeerUri(value) {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = value.match(/^ahp-chat:\/\/([^/]+)\/(.+)$/);
  if (!match) {
    return undefined;
  }
  const [, authority, payload] = match;
  const decoded = decodeBase64Lenient(payload);
  if (!decoded) {
    return undefined;
  }
  const inner = decoded.match(/^(copilotcli|ahp-session):\/(.+)$/);
  if (!inner) {
    return undefined;
  }
  return {
    scheme: inner[1],
    id: inner[2],
    authority,
    payload,
    uri: value
  };
}

function cleanTitle(value) {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = value.replace(/\s+/g, " ").trim();
  return cleaned || undefined;
}

function parseProviderData(value) {
  if (typeof value !== "string" || !value) {
    return undefined;
  }
  try {
    const data = JSON.parse(value);
    return typeof data?.sdkSessionId === "string" && data.sdkSessionId
      ? data.sdkSessionId
      : undefined;
  } catch {
    return undefined;
  }
}

function sqliteEscape(value) {
  return value.replace(/'/g, "''");
}

// Reads session_metadata (key, value) from each database path in one sqlite3
// process, feeding it a script over stdin. (execFile's `input` option does
// not reliably reach the child's stdin on current Node, so spawn is used
// directly.) Returns Map<dbPath, Map<key, value> | undefined>; a path maps
// to undefined when it could not be read (missing table, corrupt file,
// sqlite3 unavailable). Never throws.
async function readSessionMetadataBatch(dbPaths, options = {}) {
  const unique = [...new Set(dbPaths.filter(Boolean))];
  const results = new Map(unique.map((dbPath) => [dbPath, undefined]));
  if (unique.length === 0) {
    return results;
  }
  const sqlite3Path = options.sqlite3Path || "sqlite3";
  const spawnFn = options.spawnFn || spawn;
  const timeoutMs = options.timeoutMs || SQLITE_TIMEOUT_MS;
  const lines = [".bail off", ".mode list", `.separator ${FIELD_SEPARATOR}`];
  unique.forEach((dbPath, index) => {
    const alias = `db${index}`;
    lines.push(`ATTACH 'file:${sqliteEscape(dbPath)}?immutable=1' AS "${alias}";`);
    lines.push(`SELECT '${index}', key, hex(value) FROM "${alias}".session_metadata;`);
    lines.push(`DETACH "${alias}";`);
  });
  const script = `${lines.join("\n")}\n`;
  let stdout = "";
  try {
    stdout = await new Promise((resolvePromise) => {
      let child;
      try {
        child = spawnFn(sqlite3Path, [":memory:"], { windowsHide: true });
      } catch {
        resolvePromise("");
        return;
      }
      let settled = false;
      const done = (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolvePromise(value);
        }
      };
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        done(stdout);
      }, timeoutMs);
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
        if (stdout.length > MAX_SQLITE_OUTPUT_BYTES) {
          child.kill("SIGTERM");
          done(stdout);
        }
      });
      child.stderr.on("data", () => {});
      child.on("error", () => done(stdout));
      child.on("close", () => done(stdout));
      child.stdin.on("error", () => {});
      child.stdin.write(script);
      child.stdin.end();
    });
  } catch {
    return results;
  }
  for (const line of stdout.split("\n")) {
    if (!line) {
      continue;
    }
    const parts = line.split(FIELD_SEPARATOR);
    if (parts.length !== 3) {
      continue;
    }
    const index = Number(parts[0]);
    if (!Number.isInteger(index) || index < 0 || index >= unique.length) {
      continue;
    }
    let value;
    try {
      value = Buffer.from(parts[2], "hex").toString("utf8");
    } catch {
      continue;
    }
    const dbPath = unique[index];
    if (!results.get(dbPath)) {
      results.set(dbPath, new Map());
    }
    results.get(dbPath).set(parts[1], value);
  }
  return results;
}

// Pure-JavaScript reader for environments without the sqlite3 CLI. Reads
// each database file into memory with sql.js (WebAssembly) and runs the
// same SELECT as the CLI batch. Returns Map<dbPath, Map<key, value> |
// undefined>; a path maps to undefined when it could not be read (missing
// file, missing table, corrupt file, sql.js unavailable). Never throws.
async function readSessionMetadataViaSqlJs(dbPaths, options = {}) {
  const unique = [...new Set(dbPaths.filter(Boolean))];
  const results = new Map(unique.map((dbPath) => [dbPath, undefined]));
  if (unique.length === 0) {
    return results;
  }
  let SQL;
  try {
    const initSqlJs = options.initSqlJs || require("sql.js");
    SQL = await initSqlJs({
      locateFile: (file) => path.join(__dirname, "..", "node_modules", "sql.js", "dist", file)
    });
  } catch {
    return results;
  }
  for (const dbPath of unique) {
    let db;
    try {
      const bytes = fs.readFileSync(dbPath);
      db = new SQL.Database(bytes);
      const execResult = db.exec("SELECT key, value FROM session_metadata");
      if (execResult.length > 0) {
        const metadata = new Map();
        for (const row of execResult[0].values) {
          const [key, value] = row;
          if (typeof key === "string") {
            metadata.set(key, value == null ? "" : String(value));
          }
        }
        results.set(dbPath, metadata);
      }
    } catch {
      // Unreadable or corrupt database: stays undefined.
    } finally {
      try {
        if (db) {
          db.close();
        }
      } catch {}
    }
  }
  return results;
}

function fingerprintFor(title, source, dbStates) {
  const fingerprint = crypto.createHash("sha1").update(JSON.stringify({
    title: title || undefined,
    source: source || undefined,
    dbs: [...dbStates]
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
      .map((state) => ({
        path: state.path,
        exists: state.exists,
        mtimeMs: state.exists ? state.mtimeMs : undefined,
        size: state.exists ? state.size : undefined
      }))
  })).digest("hex");
  return fingerprint;
}

// True when a freshly resolved native title should replace the title a
// cached session is currently displayed with.
function shouldRefreshForNativeTitle(cachedSession, resolved) {
  if (!resolved || typeof resolved.title !== "string" || !resolved.title.trim()) {
    return false;
  }
  if (!cachedSession || typeof cachedSession.title !== "string") {
    return false;
  }
  return resolved.title !== cachedSession.title;
}

function leadingUuid(name) {
  const match = String(name).match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return match ? match[1] : undefined;
}

class NativeTitleResolver {
  constructor(options = {}) {
    this.userDataRoots = options.userDataRoots || defaultUserDataRoots();
    this.readMetadata = options.readMetadata || null;
    this.cliReader = options.cliReader || null;
    this.wasmReader = options.wasmReader || null;
    this.sqlite3Path = options.sqlite3Path || "sqlite3";
    this.timeoutMs = options.timeoutMs || SQLITE_TIMEOUT_MS;
    this.spawnFn = options.spawnFn || spawn;
    // True once the pure-JS reader has produced a title after the CLI
    // produced nothing: later batches skip the (missing) CLI entirely.
    this.wasmOnly = false;
    // dbPath -> { exists, mtimeMs, size, metadata: Map | undefined }
    this.dbStates = new Map();
    // agentSessionData dir -> [entry names], cached per resolver lifetime
    this.dirListings = new Map();
    this.sqliteUnavailable = false;
    this.aliasIndex = undefined;
  }

  agentSessionDataDir(userDataRoot) {
    return path.join(userDataRoot, "agentSessionData");
  }

  async listAgentSessionData(directory) {
    if (this.dirListings.has(directory)) {
      return this.dirListings.get(directory);
    }
    let entries = [];
    try {
      entries = await fs.promises.readdir(directory);
    } catch {
      entries = [];
    }
    this.dirListings.set(directory, entries);
    return entries;
  }

  // Database paths that may hold a native title for this session id:
  // the database directory named after the id (including "<id>-<base64>"
  // composite directories), and peer-chat directories whose name ends in
  // the base64 of "copilotcli:/<id>" (or "ahp-session:/<id>").
  async candidateDbPaths(sessionId) {
    const paths = [];
    const payloads = [
      ...base64Variants(`copilotcli:/${sessionId}`),
      ...base64Variants(`ahp-session:/${sessionId}`)
    ];
    for (const root of this.userDataRoots) {
      const directory = this.agentSessionDataDir(root);
      paths.push(path.join(directory, sessionId, "session.db"));
      const entries = await this.listAgentSessionData(directory);
      for (const entry of entries) {
        if (entry === sessionId || entry.startsWith(`${sessionId}-`)) {
          paths.push(path.join(directory, entry, "session.db"));
          continue;
        }
        if (payloads.some((payload) => entry.endsWith(`-${payload}`))) {
          paths.push(path.join(directory, entry, "session.db"));
        }
      }
    }
    return [...new Set(paths)];
  }

  // Database path for a peer-chat URI: "<authority>-<base64>" under
  // agentSessionData, e.g. "default-<base64>".
  peerDirPaths(peer) {
    return this.userDataRoots.map((root) => path.join(
      this.agentSessionDataDir(root),
      `${peer.authority}-${peer.payload}`,
      "session.db"
    ));
  }

  // One metadata batch through the pure-JS reader. Never throws.
  async readViaWasm(dbPaths) {
    try {
      const read = this.wasmReader
        ? await this.wasmReader(dbPaths)
        : await readSessionMetadataViaSqlJs(dbPaths);
      return read instanceof Map ? read : new Map();
    } catch {
      return new Map();
    }
  }

  // One metadata batch: the sqlite3 CLI first, falling back to the bundled
  // pure-JS reader when the CLI returns nothing at all for every database
  // (the usual sign the CLI is missing, e.g. on Windows). A batch that
  // returns even one database through the CLI never touches the fallback,
  // so platforms with a working CLI keep their existing behavior exactly.
  // Once the fallback has produced a title, later batches skip the CLI.
  async readBatch(dbPaths) {
    if (this.wasmOnly) {
      return this.readViaWasm(dbPaths);
    }
    let read;
    try {
      read = this.cliReader
        ? await this.cliReader(dbPaths, {
          sqlite3Path: this.sqlite3Path,
          timeoutMs: this.timeoutMs,
          spawnFn: this.spawnFn
        })
        : await readSessionMetadataBatch(dbPaths, {
          sqlite3Path: this.sqlite3Path,
          timeoutMs: this.timeoutMs,
          spawnFn: this.spawnFn
        });
    } catch {
      read = new Map();
    }
    if (!(read instanceof Map)) {
      read = new Map();
    }
    if (dbPaths.every((dbPath) => read.get(dbPath) === undefined)) {
      const wasmRead = await this.readViaWasm(dbPaths);
      if (dbPaths.some((dbPath) => wasmRead.get(dbPath) !== undefined)) {
        this.wasmOnly = true;
        return wasmRead;
      }
    }
    return read;
  }

  async loadDbs(dbPaths) {
    const unique = [...new Set(dbPaths.filter(Boolean))];
    const states = new Map();
    const toRead = [];
    await Promise.all(unique.map(async (dbPath) => {
      let stats;
      try {
        stats = await fs.promises.stat(dbPath);
      } catch {
        const state = { path: dbPath, exists: false, mtimeMs: undefined, size: undefined, metadata: undefined };
        this.dbStates.set(dbPath, state);
        states.set(dbPath, state);
        return;
      }
      const cached = this.dbStates.get(dbPath);
      const state = {
        path: dbPath,
        exists: true,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        metadata: cached && cached.exists && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size
          ? cached.metadata
          : undefined
      };
      this.dbStates.set(dbPath, state);
      states.set(dbPath, state);
      if (state.metadata === undefined) {
        toRead.push(dbPath);
      }
    }));
    if (toRead.length > 0 && !this.sqliteUnavailable) {
      let read;
      try {
        read = this.readMetadata
          ? await this.readMetadata(toRead)
          : await this.readBatch(toRead);
      } catch {
        read = new Map();
      }
      for (const dbPath of toRead) {
        const state = states.get(dbPath);
        state.metadata = read instanceof Map ? read.get(dbPath) : undefined;
      }
      if (!this.readMetadata && toRead.every((dbPath) => states.get(dbPath).metadata === undefined)) {
        // A batch that returns nothing at all through either reader usually
        // means no SQLite access is available; do not keep probing.
        this.sqliteUnavailable = true;
      }
    }
    return states;
  }

  // Parsed view of one database's session_metadata rows.
  static parseMetadata(dbPath, metadata) {
    const parsed = {
      dbPath,
      dirName: path.basename(path.dirname(dbPath)),
      bareTitle: undefined,
      bareTitleSource: undefined,
      chatTitles: [],
      peerBacking: undefined,
      sdkSessionIds: new Set()
    };
    if (!(metadata instanceof Map)) {
      return parsed;
    }
    for (const [key, value] of metadata.entries()) {
      if (key === "customTitle") {
        parsed.bareTitle = cleanTitle(value);
      } else if (key === "customTitleSource") {
        parsed.bareTitleSource = typeof value === "string" && value.trim() ? value.trim() : undefined;
      } else if (key.startsWith("customChatTitle:")) {
        const uri = key.slice("customChatTitle:".length);
        const decoded = decodePeerUri(uri);
        if (!decoded) {
          continue;
        }
        parsed.chatTitles.push({
          id: decoded.id,
          authority: decoded.authority,
          uri,
          title: cleanTitle(value),
          source: cleanTitle(metadata.get(`customChatTitleSource:${uri}`))
        });
      } else if (key === "peerChatBacking") {
        parsed.peerBacking = decodePeerUri(value);
      } else if (key === "defaultChatProviderData" || key === "agentHost.chatProviderData") {
        const sdkSessionId = parseProviderData(value);
        if (sdkSessionId) {
          parsed.sdkSessionIds.add(sdkSessionId);
        }
      }
    }
    return parsed;
  }

  // Best native title for targetId among already-loaded databases, in the
  // documented precedence order. `kind` is "direct" or "peerChatBacking"
  // and is only used for the returned origin label.
  rankFromCache(targetId, dbPaths, kind) {
    const prefix = kind === "peerChatBacking" ? "peerChatBacking:" : "";
    const parsed = dbPaths
      .map((dbPath) => NativeTitleResolver.parseMetadata(
        dbPath,
        this.dbStates.get(dbPath)?.metadata
      ))
      .filter((entry) => entry.bareTitle || entry.chatTitles.length > 0 || entry.peerBacking || entry.sdkSessionIds.size > 0);
    const byPath = (left, right) => (left.dbPath < right.dbPath ? -1 : left.dbPath > right.dbPath ? 1 : 0);
    const chatTitles = parsed
      .flatMap((entry) => entry.chatTitles.map((title) => ({ ...title, dbPath: entry.dbPath })))
      .filter((title) => title.id === targetId && title.title)
      .sort((left, right) => {
        const authorityRank = (title) => (title.authority === "default" ? 0 : 1);
        return authorityRank(left) - authorityRank(right)
          || (left.uri < right.uri ? -1 : left.uri > right.uri ? 1 : 0)
          || (left.dbPath < right.dbPath ? -1 : left.dbPath > right.dbPath ? 1 : 0);
      });
    const defaultChatTitle = chatTitles.find((title) => title.authority === "default");
    if (defaultChatTitle) {
      return {
        title: defaultChatTitle.title,
        source: defaultChatTitle.source,
        origin: `${prefix}customChatTitle:default`
      };
    }
    const bare = parsed
      .filter((entry) => entry.bareTitle)
      .filter((entry) => (
        entry.dirName === targetId
        || entry.dirName.startsWith(`${targetId}-`)
        || entry.sdkSessionIds.has(targetId)
      ))
      .sort(byPath)[0];
    if (bare) {
      return {
        title: bare.bareTitle,
        source: bare.bareTitleSource,
        origin: `${prefix}customTitle`
      };
    }
    const otherChatTitle = chatTitles[0];
    if (otherChatTitle) {
      return {
        title: otherChatTitle.title,
        source: otherChatTitle.source,
        origin: `${prefix}customChatTitle`
      };
    }
    return undefined;
  }

  peerFromCache(dbPaths) {
    const parsed = dbPaths
      .map((dbPath) => NativeTitleResolver.parseMetadata(
        dbPath,
        this.dbStates.get(dbPath)?.metadata
      ))
      .filter((entry) => entry.peerBacking);
    parsed.sort((left, right) => {
      // The database directory named after the session owns the link.
      const rank = (entry) => (leadingUuid(entry.dirName) ? 0 : 1);
      return rank(left) - rank(right)
        || (left.dbPath < right.dbPath ? -1 : left.dbPath > right.dbPath ? 1 : 0);
    });
    return parsed[0]?.peerBacking;
  }

  aliasesFor(dbPaths) {
    const vscodeSessionIds = new Set();
    const backingSessionIds = new Set();
    const sdkSessionIds = new Set();
    for (const dbPath of dbPaths) {
      const parsed = NativeTitleResolver.parseMetadata(
        dbPath,
        this.dbStates.get(dbPath)?.metadata
      );
      const dirUuid = leadingUuid(parsed.dirName);
      if (dirUuid) {
        vscodeSessionIds.add(dirUuid);
      }
      for (const title of parsed.chatTitles) {
        backingSessionIds.add(title.id);
      }
      if (parsed.peerBacking) {
        backingSessionIds.add(parsed.peerBacking.id);
      }
      for (const sdkSessionId of parsed.sdkSessionIds) {
        sdkSessionIds.add(sdkSessionId);
      }
    }
    return {
      vscodeSessionIds: [...vscodeSessionIds].sort(),
      backingSessionIds: [...backingSessionIds].sort(),
      sdkSessionIds: [...sdkSessionIds].sort()
    };
  }

  finish(ranked, consultedPaths) {
    const states = consultedPaths.map((dbPath) => {
      const state = this.dbStates.get(dbPath) || { path: dbPath, exists: false };
      return {
        path: state.path,
        exists: Boolean(state.exists),
        mtimeMs: state.mtimeMs,
        size: state.size
      };
    });
    return {
      title: ranked?.title,
      source: ranked?.source,
      origin: ranked?.origin,
      fingerprint: fingerprintFor(ranked?.title, ranked?.source, states),
      aliases: this.aliasesFor(consultedPaths)
    };
  }

  // Lazily built index over every native session database, keyed by the
  // ids a transcript can be linked through: sdkSessionId and the ids named
  // by customChatTitle keys. Only built when a targeted lookup (database
  // directory named after the session, peer-chat directory, peerChatBacking
  // chain) misses, so the common path never pays for a full scan. Live data
  // (2026-11-11) shows no session whose only link is this index, but it
  // covers databases pruned or renamed out of the targeted shapes.
  async ensureAliasIndex() {
    if (this.aliasIndex) {
      return this.aliasIndex;
    }
    const dbPaths = new Set();
    for (const root of this.userDataRoots) {
      const directory = this.agentSessionDataDir(root);
      for (const entry of await this.listAgentSessionData(directory)) {
        dbPaths.add(path.join(directory, entry, "session.db"));
      }
    }
    await this.loadDbs([...dbPaths]);
    const sdkToPaths = new Map();
    const chatTitleToPaths = new Map();
    for (const dbPath of dbPaths) {
      const parsed = NativeTitleResolver.parseMetadata(
        dbPath,
        this.dbStates.get(dbPath)?.metadata
      );
      for (const sdkSessionId of parsed.sdkSessionIds) {
        if (!sdkToPaths.has(sdkSessionId)) {
          sdkToPaths.set(sdkSessionId, []);
        }
        sdkToPaths.get(sdkSessionId).push(dbPath);
      }
      for (const title of parsed.chatTitles) {
        if (!chatTitleToPaths.has(title.id)) {
          chatTitleToPaths.set(title.id, []);
        }
        chatTitleToPaths.get(title.id).push(dbPath);
      }
    }
    this.aliasIndex = { sdkToPaths, chatTitleToPaths };
    return this.aliasIndex;
  }

  async resolve(sessionId) {
    if (!sessionId) {
      return undefined;
    }
    return (await this.resolveMany([sessionId])).get(sessionId);
  }

  async resolveMany(sessionIds) {
    const ids = [...new Set((sessionIds || []).filter(Boolean))];
    const results = new Map();
    if (ids.length === 0) {
      return results;
    }
    const directPaths = new Map();
    for (const id of ids) {
      directPaths.set(id, await this.candidateDbPaths(id));
    }
    await this.loadDbs([...new Set([...directPaths.values()].flat())]);
    const chainJobs = [];
    const unresolved = [];
    for (const id of ids) {
      const paths = directPaths.get(id);
      const ranked = this.rankFromCache(id, paths, "direct");
      if (ranked) {
        results.set(id, this.finish(ranked, paths));
        continue;
      }
      const peer = this.peerFromCache(paths);
      if (peer && peer.id !== id) {
        chainJobs.push({ id, peer, directPaths: paths });
      } else {
        unresolved.push({ id, paths });
        results.set(id, this.finish(undefined, paths));
      }
    }
    if (chainJobs.length > 0) {
      const chainPaths = new Set();
      const chainPathsById = new Map();
      for (const { id, peer } of chainJobs) {
        const paths = [
          ...(await this.candidateDbPaths(peer.id)),
          ...this.peerDirPaths(peer)
        ];
        chainPathsById.set(id, paths);
        for (const dbPath of paths) {
          chainPaths.add(dbPath);
        }
      }
      await this.loadDbs([...chainPaths]);
      for (const { id, peer, directPaths: direct } of chainJobs) {
        const paths = chainPathsById.get(id);
        const ranked = this.rankFromCache(peer.id, paths, "peerChatBacking");
        results.set(id, this.finish(ranked, [...direct, ...paths]));
      }
    }
    if (unresolved.length > 0) {
      const index = await this.ensureAliasIndex();
      for (const { id, paths } of unresolved) {
        const extraPaths = [
          ...(index.sdkToPaths.get(id) || []),
          ...(index.chatTitleToPaths.get(id) || [])
        ];
        if (extraPaths.length === 0) {
          continue;
        }
        const ranked = this.rankFromCache(id, extraPaths, "direct");
        if (ranked) {
          results.set(id, this.finish(ranked, [...paths, ...extraPaths]));
        }
      }
    }
    return results;
  }
}

function createNativeTitleResolver(options = {}) {
  return new NativeTitleResolver(options);
}

module.exports = {
  base64Variants,
  createNativeTitleResolver,
  decodeBase64Lenient,
  decodePeerUri,
  defaultUserDataRoots,
  encodePeerPayload,
  fingerprintFor,
  readSessionMetadataBatch,
  readSessionMetadataViaSqlJs,
  shouldRefreshForNativeTitle
};
