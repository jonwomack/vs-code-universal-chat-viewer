"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const {
  createNativeTitleResolver,
  decodePeerUri,
  encodePeerPayload,
  readSessionMetadataBatch,
  readSessionMetadataViaSqlJs,
  shouldRefreshForNativeTitle
} = require("../src/nativeChatTitles");

// The title VS Code displays for the reported delegated session: its native
// database holds it as a customChatTitle, while the transcript's own
// workspace.yaml name is the full delegated task text.
const REPRO_TITLE = "PR #8 — Hamid feedback and Wednesday prep";

const ORIGINAL_ID = "22b3c5d1-6ae9-4d6b-96b1-841b1f78c359";
const BACKING_ID = "fff9957d-ba20-43bc-bf09-bfbcf0397590";
const NATIVE_TITLE = "Check feature flags for sami recovery";

function peerUri(sessionId, authority = "default") {
  return `ahp-chat://${authority}/${encodePeerPayload(sessionId)}`;
}

// Builds a fake readMetadata from { dbPath: { key: value } } so the
// resolver can be tested without sqlite3 or real VS Code databases.
function fakeReader(fixture) {
  return async (dbPaths) => {
    const results = new Map();
    for (const dbPath of dbPaths) {
      results.set(dbPath, fixture[dbPath] ? new Map(Object.entries(fixture[dbPath])) : undefined);
    }
    return results;
  };
}

function fixtureRoots(t, fixture) {
  const productDir = fs.mkdtempSync(path.join(os.tmpdir(), "native-titles-"));
  t.after(() => fs.rmSync(productDir, { recursive: true, force: true }));
  const agentDir = path.join(productDir, "agentSessionData");
  fs.mkdirSync(agentDir, { recursive: true });
  const dbPaths = {};
  for (const dirName of Object.keys(fixture)) {
    const dbPath = path.join(agentDir, dirName, "session.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, "placeholder");
    dbPaths[dirName] = dbPath;
  }
  return { productDir, dbPaths };
}

test("decodes the exact backing-chat URI from the reported session", () => {
  const decoded = decodePeerUri(
    "ahp-chat://default/Y29waWxvdGNsaTovZmZmOTk1N2QtYmEyMC00M2JjLWJmMDktYmZiY2YwMzk3NTkw"
  );
  assert.deepEqual(decoded, {
    scheme: "copilotcli",
    id: BACKING_ID,
    authority: "default",
    payload: "Y29waWxvdGNsaTovZmZmOTk1N2QtYmEyMC00M2JjLWJmMDktYmZiY2YwMzk3NTkw",
    uri: "ahp-chat://default/Y29waWxvdGNsaTovZmZmOTk1N2QtYmEyMC00M2JjLWJmMDktYmZiY2YwMzk3NTkw"
  });
  assert.equal(encodePeerPayload(BACKING_ID), decoded.payload);
});

test("rejects malformed peer URIs instead of throwing", () => {
  for (const value of [
    undefined,
    "",
    "not-a-uri",
    "ahp-chat://default/not-base64!!!",
    `ahp-chat://default/${Buffer.from("http://example.com").toString("base64")}`,
    `ahp-chat://default/${Buffer.from("copilotcli:/").toString("base64")}`
  ]) {
    assert.equal(decodePeerUri(value), undefined, JSON.stringify(value));
  }
});

test("resolves the reported title through the peerChatBacking chain", async (t) => {
  const fixture = {
    [ORIGINAL_ID]: {
      peerChatBacking: peerUri(BACKING_ID),
      peerChatBackingProvider: "copilotcli"
    },
    [BACKING_ID]: {
      [`customChatTitle:${peerUri(BACKING_ID)}`]: NATIVE_TITLE,
      [`customChatTitleSource:${peerUri(BACKING_ID)}`]: "auto"
    }
  };
  const { productDir, dbPaths } = fixtureRoots(t, fixture);
  const resolver = createNativeTitleResolver({
    userDataRoots: [productDir],
    readMetadata: fakeReader(Object.fromEntries(
      Object.entries(fixture).map(([dir, rows]) => [dbPaths[dir], rows])
    ))
  });

  const viaOriginal = await resolver.resolve(ORIGINAL_ID);
  assert.equal(viaOriginal.title, NATIVE_TITLE);
  assert.equal(viaOriginal.source, "auto");
  assert.equal(viaOriginal.origin, "peerChatBacking:customChatTitle:default");
  assert.match(viaOriginal.fingerprint, /^[0-9a-f]{40}$/);
  assert.ok(viaOriginal.aliases.backingSessionIds.includes(BACKING_ID));

  // The backing transcript resolves directly, without needing the chain.
  const viaBacking = await resolver.resolve(BACKING_ID);
  assert.equal(viaBacking.title, NATIVE_TITLE);
  assert.equal(viaBacking.origin, "customChatTitle:default");
});

test("resolves a direct native title from the session's own database", async (t) => {
  const sessionId = "40b6ce1f-ee7a-4888-9498-c58f5f5d7894";
  const fixture = {
    [sessionId]: {
      [`customChatTitle:${peerUri(sessionId)}`]: "Check paused VM experiment",
      [`customChatTitleSource:${peerUri(sessionId)}`]: "user",
      customTitle: "Check paused VM experiment",
      customTitleSource: "user",
      defaultChatProviderData: JSON.stringify({ sdkSessionId: sessionId })
    }
  };
  const { productDir, dbPaths } = fixtureRoots(t, fixture);
  const resolver = createNativeTitleResolver({
    userDataRoots: [productDir],
    readMetadata: fakeReader({ [dbPaths[sessionId]]: fixture[sessionId] })
  });

  const resolved = await resolver.resolve(sessionId);
  assert.equal(resolved.title, "Check paused VM experiment");
  assert.equal(resolved.source, "user");
  assert.equal(resolved.origin, "customChatTitle:default");
});

test("resolves a bare customTitle linked only by sdkSessionId", async (t) => {
  const transcriptId = "8bde01b3-61de-44ef-8428-f4358b23e13d";
  const vscodeId = "a137658f-881a-4c46-bdd2-3d0f93a2fef9";
  const fixture = {
    [vscodeId]: {
      customTitle: "Remote agent hosts",
      customTitleSource: "agent",
      defaultChatProviderData: JSON.stringify({ sdkSessionId: transcriptId })
    }
  };
  const { productDir, dbPaths } = fixtureRoots(t, fixture);
  const resolver = createNativeTitleResolver({
    userDataRoots: [productDir],
    readMetadata: fakeReader({ [dbPaths[vscodeId]]: fixture[vscodeId] })
  });

  const resolved = await resolver.resolve(transcriptId);
  assert.equal(resolved.title, "Remote agent hosts");
  assert.equal(resolved.source, "agent");
  assert.equal(resolved.origin, "customTitle");
  assert.ok(resolved.aliases.vscodeSessionIds.includes(vscodeId));
  assert.ok(resolved.aliases.sdkSessionIds.includes(transcriptId));
});

test("prefers the default-authority title over a bare title and other authorities", async (t) => {
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const otherAuthority = "b543865a-4988-4b80-a461-563c80c20f89";
  const fixture = {
    [sessionId]: {
      [`customChatTitle:${peerUri(sessionId, otherAuthority)}`]: "Peer window title",
      [`customChatTitleSource:${peerUri(sessionId, otherAuthority)}`]: "agent",
      [`customChatTitle:${peerUri(sessionId)}`]: "Default window title",
      [`customChatTitleSource:${peerUri(sessionId)}`]: "auto",
      customTitle: "Session title",
      customTitleSource: "agent"
    }
  };
  const { productDir, dbPaths } = fixtureRoots(t, fixture);
  const resolver = createNativeTitleResolver({
    userDataRoots: [productDir],
    readMetadata: fakeReader({ [dbPaths[sessionId]]: fixture[sessionId] })
  });

  const resolved = await resolver.resolve(sessionId);
  assert.equal(resolved.title, "Default window title");
  assert.equal(resolved.origin, "customChatTitle:default");
});

test("keeps transcript and backing-chat identities separate", async (t) => {
  const otherId = "99999999-8888-7777-6666-555555555555";
  const fixture = {
    [ORIGINAL_ID]: {
      peerChatBacking: peerUri(BACKING_ID),
      [`customChatTitle:${peerUri(otherId)}`]: "Some other conversation",
      customTitle: "  "
    },
    [BACKING_ID]: {
      [`customChatTitle:${peerUri(BACKING_ID)}`]: NATIVE_TITLE
    }
  };
  const { productDir, dbPaths } = fixtureRoots(t, fixture);
  const resolver = createNativeTitleResolver({
    userDataRoots: [productDir],
    readMetadata: fakeReader(Object.fromEntries(
      Object.entries(fixture).map(([dir, rows]) => [dbPaths[dir], rows])
    ))
  });

  // A customChatTitle naming another session, and a whitespace-only bare
  // title, must not leak into this session's title.
  const resolved = await resolver.resolve(ORIGINAL_ID);
  assert.equal(resolved.title, NATIVE_TITLE);
  assert.equal(resolved.origin, "peerChatBacking:customChatTitle:default");
});

test("returns no title for missing or malformed backing metadata", async (t) => {
  const cases = [
    {
      name: "no native databases at all",
      fixture: {},
      id: ORIGINAL_ID
    },
    {
      name: "peerChatBacking with malformed base64",
      fixture: {
        [ORIGINAL_ID]: { peerChatBacking: "ahp-chat://default/%%%not-base64%%%" }
      },
      id: ORIGINAL_ID
    },
    {
      name: "peerChatBacking pointing at a missing backing database",
      fixture: {
        [ORIGINAL_ID]: { peerChatBacking: peerUri(BACKING_ID) }
      },
      id: ORIGINAL_ID
    },
    {
      name: "backing database without a title for this session",
      fixture: {
        [ORIGINAL_ID]: { peerChatBacking: peerUri(BACKING_ID) },
        [BACKING_ID]: { customTitle: "  ", isRead: "true" }
      },
      id: ORIGINAL_ID
    },
    {
      name: "customChatTitle naming a different session",
      fixture: {
        [BACKING_ID]: {
          [`customChatTitle:${peerUri("00000000-0000-0000-0000-000000000000")}`]: "Wrong session"
        }
      },
      id: BACKING_ID
    }
  ];
  for (const { name, fixture, id } of cases) {
    await t.test(name, async (inner) => {
      const { productDir, dbPaths } = fixtureRoots(inner, fixture);
      const resolver = createNativeTitleResolver({
        userDataRoots: [productDir],
        readMetadata: fakeReader(Object.fromEntries(
          Object.entries(fixture).map(([dir, rows]) => [dbPaths[dir], rows])
        ))
      });
      const resolved = await resolver.resolve(id);
      assert.equal(resolved.title, undefined);
      assert.equal(resolved.origin, undefined);
      assert.match(resolved.fingerprint, /^[0-9a-f]{40}$/);
    });
  }
});

test("does not throw when the metadata reader fails", async (t) => {
  const productDir = fs.mkdtempSync(path.join(os.tmpdir(), "native-titles-fail-"));
  t.after(() => fs.rmSync(productDir, { recursive: true, force: true }));
  const resolver = createNativeTitleResolver({
    userDataRoots: [productDir],
    readMetadata: async () => {
      throw new Error("sqlite3 unavailable");
    }
  });
  const resolved = await resolver.resolve(ORIGINAL_ID);
  assert.equal(resolved.title, undefined);
});

test("native title changes invalidate the fingerprint", async (t) => {
  const fixture = {
    [BACKING_ID]: {
      [`customChatTitle:${peerUri(BACKING_ID)}`]: NATIVE_TITLE,
      [`customChatTitleSource:${peerUri(BACKING_ID)}`]: "auto"
    }
  };
  const { productDir, dbPaths } = fixtureRoots(t, fixture);
  let rows = fixture[BACKING_ID];
  const resolver = createNativeTitleResolver({
    userDataRoots: [productDir],
    readMetadata: async (paths) => new Map(paths.map((dbPath) => [
      dbPath,
      dbPath === dbPaths[BACKING_ID] ? new Map(Object.entries(rows)) : undefined
    ]))
  });

  const first = await resolver.resolve(BACKING_ID);
  assert.equal(first.title, NATIVE_TITLE);
  const firstFingerprint = first.fingerprint;

  // The database file is touched without changing the title: the title is
  // unchanged, so no refresh is needed, but the fingerprint moves with the
  // file (the caller then stores the new fingerprint without rescanning).
  const dbPath = dbPaths[BACKING_ID];
  fs.utimesSync(dbPath, new Date(), new Date());
  const touched = await resolver.resolve(BACKING_ID);
  assert.equal(touched.title, NATIVE_TITLE);
  assert.notEqual(touched.fingerprint, firstFingerprint);
  assert.equal(shouldRefreshForNativeTitle({ title: NATIVE_TITLE }, touched), false);

  // The native title changes (and the database file changes with it).
  rows = {
    [`customChatTitle:${peerUri(BACKING_ID)}`]: "Check feature flags for sami recovery (renamed)",
    [`customChatTitleSource:${peerUri(BACKING_ID)}`]: "user"
  };
  const stats = fs.statSync(dbPath);
  fs.utimesSync(dbPath, new Date(stats.mtimeMs + 1000), new Date(stats.mtimeMs + 1000));
  const changed = await resolver.resolve(BACKING_ID);
  assert.equal(changed.title, "Check feature flags for sami recovery (renamed)");
  assert.notEqual(changed.fingerprint, firstFingerprint);
  assert.equal(
    shouldRefreshForNativeTitle({ title: NATIVE_TITLE }, changed),
    true
  );
  assert.equal(
    shouldRefreshForNativeTitle({ title: changed.title }, changed),
    false
  );
  assert.equal(shouldRefreshForNativeTitle({ title: NATIVE_TITLE }, first), false);
  assert.equal(shouldRefreshForNativeTitle({ title: NATIVE_TITLE }, { title: undefined }), false);
});

test("resolves many sessions in one batch", async (t) => {
  const fixture = {
    [BACKING_ID]: {
      [`customChatTitle:${peerUri(BACKING_ID)}`]: NATIVE_TITLE
    },
    [ORIGINAL_ID]: { peerChatBacking: peerUri(BACKING_ID) }
  };
  const { productDir, dbPaths } = fixtureRoots(t, fixture);
  let calls = 0;
  const resolver = createNativeTitleResolver({
    userDataRoots: [productDir],
    readMetadata: async (paths) => {
      calls += 1;
      return new Map(paths.map((dbPath) => [
        dbPath,
        new Map(Object.entries(
          fixture[Object.keys(dbPaths).find((dir) => dbPaths[dir] === dbPath)] || {}
        ))
      ]));
    }
  });

  const results = await resolver.resolveMany([ORIGINAL_ID, BACKING_ID, "missing-session"]);
  assert.equal(results.get(ORIGINAL_ID).title, NATIVE_TITLE);
  assert.equal(results.get(BACKING_ID).title, NATIVE_TITLE);
  assert.equal(results.get("missing-session").title, undefined);
  assert.ok(calls <= 2, `expected at most 2 metadata batches, got ${calls}`);
});

function sqliteAvailable() {
  return new Promise((resolvePromise) => {
    execFile("sqlite3", ["--version"], { timeout: 5000 }, (error) => {
      resolvePromise(!error);
    });
  });
}

test("reads real session.db fixtures through the sqlite3 CLI", { skip: false }, async (t) => {
  if (!(await sqliteAvailable())) {
    t.skip("sqlite3 CLI is not available");
    return;
  }
  const productDir = fs.mkdtempSync(path.join(os.tmpdir(), "native-titles-sqlite-"));
  t.after(() => fs.rmSync(productDir, { recursive: true, force: true }));
  const agentDir = path.join(productDir, "agentSessionData");
  const originalDb = path.join(agentDir, ORIGINAL_ID, "session.db");
  const backingDb = path.join(agentDir, BACKING_ID, "session.db");
  fs.mkdirSync(path.dirname(originalDb), { recursive: true });
  fs.mkdirSync(path.dirname(backingDb), { recursive: true });
  const runSql = (dbPath, sql) => new Promise((resolvePromise, rejectPromise) => {
    execFile("sqlite3", [dbPath, sql], { timeout: 5000 }, (error) => {
      if (error) rejectPromise(error);
      else resolvePromise();
    });
  });
  const schema = "CREATE TABLE session_metadata (key TEXT PRIMARY KEY, value TEXT);";
  await runSql(
    originalDb,
    `${schema} INSERT INTO session_metadata VALUES ('peerChatBacking', '${peerUri(BACKING_ID)}');`
  );
  await runSql(
    backingDb,
    `${schema} INSERT INTO session_metadata VALUES ('customChatTitle:${peerUri(BACKING_ID)}', '${NATIVE_TITLE}');`
      + ` INSERT INTO session_metadata VALUES ('customChatTitleSource:${peerUri(BACKING_ID)}', 'auto');`
  );

  // The batch reader itself, against the real databases.
  const batch = await readSessionMetadataBatch([originalDb, backingDb]);
  assert.equal(batch.get(originalDb).get("peerChatBacking"), peerUri(BACKING_ID));
  assert.equal(batch.get(backingDb).get(`customChatTitle:${peerUri(BACKING_ID)}`), NATIVE_TITLE);

  const resolver = createNativeTitleResolver({ userDataRoots: [productDir] });
  const resolved = await resolver.resolve(ORIGINAL_ID);
  assert.equal(resolved.title, NATIVE_TITLE);
  assert.equal(resolved.source, "auto");
  assert.equal(resolved.origin, "peerChatBacking:customChatTitle:default");

  // A corrupt database file resolves to no title instead of throwing.
  const corruptDb = path.join(agentDir, "corrupt-session", "session.db");
  fs.mkdirSync(path.dirname(corruptDb), { recursive: true });
  fs.writeFileSync(corruptDb, "this is not a sqlite database");
  const corrupt = await readSessionMetadataBatch([corruptDb]);
  assert.equal(corrupt.get(corruptDb), undefined);
});

// Pure-JS reader tests: fixture databases are built with node:sqlite (the
// test runner's Node, not the extension host), so the fixtures are
// independent of the reader under test. Skipped where node:sqlite is
// unavailable.

function nodeSqlite() {
  try {
    return require("node:sqlite");
  } catch {
    return undefined;
  }
}

function buildRealDb(dbPath, rows) {
  const { DatabaseSync } = nodeSqlite();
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
}

function peerChainFixture(t, title) {
  const productDir = fs.mkdtempSync(path.join(os.tmpdir(), "native-titles-wasm-"));
  t.after(() => fs.rmSync(productDir, { recursive: true, force: true }));
  const agentDir = path.join(productDir, "agentSessionData");
  const originalDb = path.join(agentDir, ORIGINAL_ID, "session.db");
  const backingDb = path.join(agentDir, BACKING_ID, "session.db");
  fs.mkdirSync(path.dirname(originalDb), { recursive: true });
  fs.mkdirSync(path.dirname(backingDb), { recursive: true });
  buildRealDb(originalDb, { peerChatBacking: peerUri(BACKING_ID) });
  buildRealDb(backingDb, {
    [`customChatTitle:${peerUri(BACKING_ID)}`]: title,
    [`customChatTitleSource:${peerUri(BACKING_ID)}`]: "auto"
  });
  return { productDir, originalDb, backingDb };
}

test("reads real session.db fixtures through the pure-JS reader", async (t) => {
  if (!nodeSqlite()) {
    t.skip("node:sqlite is not available");
    return;
  }
  const { originalDb, backingDb } = peerChainFixture(t, NATIVE_TITLE);
  const corruptDb = path.join(path.dirname(originalDb), "..", "corrupt-session", "session.db");
  fs.mkdirSync(path.dirname(corruptDb), { recursive: true });
  fs.writeFileSync(corruptDb, "this is not a sqlite database");
  const missingDb = path.join(path.dirname(originalDb), "missing-session", "session.db");

  const batch = await readSessionMetadataViaSqlJs([originalDb, backingDb, corruptDb, missingDb]);
  assert.equal(batch.get(originalDb).get("peerChatBacking"), peerUri(BACKING_ID));
  assert.equal(batch.get(backingDb).get(`customChatTitle:${peerUri(BACKING_ID)}`), NATIVE_TITLE);
  assert.equal(batch.get(corruptDb), undefined);
  assert.equal(batch.get(missingDb), undefined);
});

test("resolves the reported native title when the sqlite3 CLI is missing", async (t) => {
  if (!nodeSqlite()) {
    t.skip("node:sqlite is not available");
    return;
  }
  const { productDir } = peerChainFixture(t, REPRO_TITLE);
  // Simulate Windows: no sqlite3 executable, so every CLI spawn fails.
  const failingSpawn = () => {
    throw new Error("spawn sqlite3 ENOENT");
  };
  const resolver = createNativeTitleResolver({
    userDataRoots: [productDir],
    spawnFn: failingSpawn
  });

  const resolved = await resolver.resolve(ORIGINAL_ID);
  assert.equal(resolved.title, REPRO_TITLE);
  assert.equal(resolved.source, "auto");
  assert.equal(resolved.origin, "peerChatBacking:customChatTitle:default");
});

test("prefers the sqlite3 CLI and only falls back when it finds nothing", async () => {
  const dbPath = "/nonexistent/session.db";
  let cliCalls = 0;
  let wasmCalls = 0;
  const cliData = new Map([[dbPath, new Map([["customTitle", "CLI title"]])]]);
  const wasmData = new Map([[dbPath, new Map([["customTitle", "WASM title"]])]]);
  const resolver = createNativeTitleResolver({
    userDataRoots: ["/nonexistent"],
    cliReader: async (paths) => {
      cliCalls += 1;
      return new Map(paths.map((p) => [p, cliData.get(p)]));
    },
    wasmReader: async (paths) => {
      wasmCalls += 1;
      return new Map(paths.map((p) => [p, wasmData.get(p)]));
    }
  });

  // The CLI finds the title: the fallback is never consulted.
  const viaCli = await resolver.readBatch([dbPath]);
  assert.equal(viaCli.get(dbPath).get("customTitle"), "CLI title");
  assert.equal(wasmCalls, 0);

  // The CLI finds nothing: the fallback supplies the title, and the next
  // batch goes straight to the fallback without spawning the CLI again.
  const emptyCli = createNativeTitleResolver({
    userDataRoots: ["/nonexistent"],
    cliReader: async () => {
      cliCalls += 1;
      return new Map();
    },
    wasmReader: async (paths) => {
      wasmCalls += 1;
      return new Map(paths.map((p) => [p, wasmData.get(p)]));
    }
  });
  const cliCallsBefore = cliCalls;
  const wasmCallsBefore = wasmCalls;
  const viaWasm = await emptyCli.readBatch([dbPath]);
  assert.equal(viaWasm.get(dbPath).get("customTitle"), "WASM title");
  assert.equal(cliCalls, cliCallsBefore + 1);
  assert.equal(wasmCalls, wasmCallsBefore + 1);
  const viaWasmAgain = await emptyCli.readBatch([dbPath]);
  assert.equal(viaWasmAgain.get(dbPath).get("customTitle"), "WASM title");
  assert.equal(cliCalls, cliCallsBefore + 1, "CLI must not be retried once the fallback sticks");
  assert.equal(wasmCalls, wasmCallsBefore + 2);
});
