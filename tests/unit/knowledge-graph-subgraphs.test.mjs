import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareStoragePaths, resolveKnowledgeGraphConfig } from "../../packages/knowledge-graph/config.ts";
import installKnowledgeGraph, { createKnowledgeGraphExtension } from "../../packages/knowledge-graph/index.ts";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-knowledge-subgraphs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  const base = join(root, "graph");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  function writeProject(subgraph) {
    writeFileSync(join(cwd, ".pi", "knowledge-graph.json"), JSON.stringify({ subgraph }));
  }
  writeProject("atlas");
  return { cwd, base, writeProject };
}

test("subgraph precedence is host, environment, trusted project, then global", (t) => {
  const { cwd, base, writeProject } = fixture(t);
  const env = { PI_KNOWLEDGE_GRAPH_DIR: base };
  const options = { cwd, projectTrusted: true, env };
  const project = resolveKnowledgeGraphConfig(options);
  assert.equal(project.subgraph, "atlas");
  assert.equal(project.databasePath, join(base, "subgraphs", "atlas", "knowledge.sqlite"));
  assert.equal(project.backupDirectory, join(base, "subgraphs", "atlas", "backups"));
  assert.equal(project.exportDirectory, join(base, "subgraphs", "atlas", "exports"));
  assert.equal(project.globalConfigPath, join(base, "config.json"));
  const untrusted = resolveKnowledgeGraphConfig({ ...options, projectTrusted: false });
  assert.equal(untrusted.subgraph, "global");
  assert.equal(untrusted.databasePath, join(base, "knowledge.sqlite"));
  env.PI_KNOWLEDGE_GRAPH_SUBGRAPH = "application";
  assert.equal(resolveKnowledgeGraphConfig(options).subgraph, "application");
  assert.equal(resolveKnowledgeGraphConfig({ ...options, subgraph: "host-pin" }).subgraph, "host-pin");
  env.PI_KNOWLEDGE_GRAPH_SUBGRAPH = "global";
  assert.equal(resolveKnowledgeGraphConfig(options).databasePath, untrusted.databasePath);
  for (const invalid of ["", "../global", "/absolute", "a\\b", "a\n", "Atlas", "a".repeat(65)]) {
    env.PI_KNOWLEDGE_GRAPH_SUBGRAPH = invalid;
    assert.throws(() => resolveKnowledgeGraphConfig(options), { code: "invalid_subgraph" });
  }
  assert.throws(() => resolveKnowledgeGraphConfig({ ...options, subgraph: "../host-pin" }), { code: "invalid_subgraph" });
  assert.throws(() => createKnowledgeGraphExtension({}), { code: "invalid_subgraph" });
  delete env.PI_KNOWLEDGE_GRAPH_SUBGRAPH;
  writeProject(null);
  assert.throws(() => resolveKnowledgeGraphConfig(options), { code: "invalid_subgraph" });
  assert.equal(resolveKnowledgeGraphConfig({ ...options, subgraph: "host-pin" }).subgraph, "host-pin");
  assert.equal(existsSync(base), false, "resolving a graph does not create storage");
});

test("a symlinked subgraph container cannot redirect storage", (t) => {
  const { cwd, base } = fixture(t);
  mkdirSync(base, { mode: 0o700 });
  symlinkSync(cwd, join(base, "subgraphs"), "dir");
  const config = resolveKnowledgeGraphConfig({ cwd, projectTrusted: true, env: { PI_KNOWLEDGE_GRAPH_DIR: base } });
  assert.throws(() => prepareStoragePaths(config), { code: "symlink_not_allowed" });
  assert.equal(existsSync(join(cwd, "atlas")), false);
});

function bind(t, install, cwd, trusted) {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  install({
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, { handler }) { commands.set(name, handler); },
    on(event, handler) { handlers.set(event, handler); },
  });
  const notices = [];
  const confirmations = [];
  const ctx = {
    cwd,
    isProjectTrusted: () => trusted,
    hasUI: true,
    ui: {
      notify(message) { notices.push(message); },
      async confirm(title, message) { confirmations.push([title, message]); return true; },
    },
    sessionManager: { getSessionId: () => "test-session", getLeafId: () => null },
  };
  t.after(() => handlers.get("session_shutdown")({}, ctx));
  return {
    notices,
    confirmations,
    start: () => handlers.get("session_start")({}, ctx),
    command: (name, args = "") => commands.get(name)(args, ctx),
    tool: (name, params) => tools.get(`knowledge_${name}`).execute("test-call", params, undefined, undefined, ctx),
  };
}

const candidate = (label) => ({
  operation: "insert",
  subject: { label, type: "concept" },
  predicate: "has_note",
  object: { kind: "text", value: `Stored note for ${label}` },
  evidence: [{ sourceKind: "user_statement", excerpt: `Evidence for ${label}` }],
});

async function insert(graph, label) {
  const result = await graph.tool("maintain", candidate(label));
  assert.equal(result.isError, undefined, result.content[0].text);
  return result.details.claimIds[0];
}

function graphEnvironment(t, base) {
  const setGraph = (name) => {
    if (name === undefined) delete process.env.PI_KNOWLEDGE_GRAPH_SUBGRAPH;
    else process.env.PI_KNOWLEDGE_GRAPH_SUBGRAPH = name;
  };
  const previous = process.env.PI_KNOWLEDGE_GRAPH_SUBGRAPH;
  const previousDir = process.env.PI_KNOWLEDGE_GRAPH_DIR;
  t.after(() => {
    setGraph(previous);
    if (previousDir === undefined) delete process.env.PI_KNOWLEDGE_GRAPH_DIR;
    else process.env.PI_KNOWLEDGE_GRAPH_DIR = previousDir;
  });
  process.env.PI_KNOWLEDGE_GRAPH_DIR = base;
  setGraph(undefined);
  return setGraph;
}

test("an unpinned agent can create, use, and return to persisted subgraphs", async (t) => {
  const { cwd, base } = fixture(t);
  const setGraph = graphEnvironment(t, base);
  const session = bind(t, installKnowledgeGraph, cwd, false);
  session.start();
  const sharedId = await insert(session, "Global beacon");
  const select = (operation, name) => session.tool("subgraph", { operation, name });
  assert.equal((await select("create", "../bad")).details.code, "invalid_subgraph");
  assert.equal((await select("create", "global")).details.code, "invalid_subgraph");
  assert.equal((await select("use", "missing")).details.code, "subgraph_not_found");
  assert.equal(existsSync(join(base, "subgraphs")), false);

  assert.deepEqual((await select("create", "lab")).details, { activeGraph: "lab", created: true });
  assert.equal((await session.tool("get", { id: sharedId })).isError, true);
  const labId = await insert(session, "Lab beacon");
  assert.deepEqual((await select("use", "global")).details, { activeGraph: "global", created: false });
  assert.equal((await select("create", "lab")).details.code, "subgraph_exists");
  assert.equal((await session.tool("get", { id: sharedId })).details.target.id, sharedId);
  assert.equal((await session.tool("get", { id: labId })).isError, true);

  const [globalSearch, labSearch, labGet, wrongGraph, missing] = await Promise.all([
    session.tool("search", { graph: "global", query: "beacon" }),
    session.tool("search", { graph: "lab", query: "beacon" }),
    session.tool("get", { graph: "lab", id: labId }),
    session.tool("get", { graph: "lab", id: sharedId }),
    session.tool("search", { graph: "missing", query: "beacon" }),
  ]);
  for (const [result, graph, id] of [[globalSearch, "global", sharedId], [labSearch, "lab", labId]]) {
    assert.equal(result.structuredContent.graph, graph);
    assert.deepEqual(result.structuredContent.results.filter(({ resultKind }) => resultKind === "claim").map(({ id }) => id), [id]);
  }
  assert.equal(labGet.structuredContent.graph, "lab");
  assert.equal(labGet.structuredContent.target.id, labId);
  assert.equal(wrongGraph.details.code, "not_found");
  assert.equal(missing.details.code, "subgraph_not_found");
  assert.equal(existsSync(join(base, "subgraphs", "missing")), false);
  assert.equal((await session.tool("search", { graph: "../lab", query: "beacon" })).details.code, "invalid_subgraph");
  const [globalWrite, labWrite, missingWrite] = await Promise.all([
    session.tool("maintain", { ...candidate("Shared parallel note"), graph: "global" }),
    session.tool("maintain", { ...candidate("Lab parallel note"), graph: "lab" }),
    session.tool("maintain", { ...candidate("Missing parallel note"), graph: "missing" }),
  ]);
  assert.equal(globalWrite.details.graph, "global");
  assert.equal(labWrite.details.graph, "lab");
  assert.equal(missingWrite.details.code, "subgraph_not_found");
  assert.equal(existsSync(join(base, "subgraphs", "missing")), false);
  assert.equal((await session.tool("get", { id: labWrite.details.claimIds[0] })).details.code, "not_found");
  const replacement = await session.tool("maintain", {
    ...candidate("Lab replacement note"), operation: "update", graph: "lab", supersedesClaimId: labWrite.details.claimIds[0],
  });
  assert.equal(replacement.details.graph, "lab");
  const wrongDelete = await session.tool("maintain", {
    operation: "delete", graph: "lab", targetId: globalWrite.details.claimIds[0], reason: "Test isolation",
  });
  assert.equal(wrongDelete.isError, true);
  const deletion = await session.tool("maintain", {
    operation: "delete", graph: "lab", targetId: replacement.details.claimIds[0], reason: "Remove test record",
  });
  assert.equal(deletion.details.graph, "lab");
  assert.equal(deletion.details.status, "deleted");
  assert.equal((await session.tool("get", { id: globalWrite.details.claimIds[0] })).structuredContent.graph, "global");

  const afterRead = await insert(session, "Still global beacon");
  assert.equal((await session.tool("get", { id: afterRead })).structuredContent.graph, "global");
  assert.deepEqual((await select("use", "lab")).details, { activeGraph: "lab", created: false });
  assert.equal((await session.tool("get", { id: labId })).details.target.id, labId);

  session.start(); // A new session resolves configuration instead of inheriting the switch.
  assert.equal((await session.tool("get", { id: labId })).isError, true);
  setGraph("global");
  session.start(); // Explicit global differs from the default: it is pinned.
  assert.equal((await select("use", "lab")).details.code, "subgraph_pinned");
  assert.equal((await session.tool("search", { graph: "lab", query: "beacon" })).details.code, "subgraph_pinned");
  assert.equal((await session.tool("get", { graph: "global", id: sharedId })).structuredContent.graph, "global");
});

test("project and SDK sessions isolate search, stable IDs, maintenance, exports, and purge", async (t) => {
  const { cwd, base, writeProject } = fixture(t);
  const setGraph = graphEnvironment(t, base);
  const shared = bind(t, installKnowledgeGraph, cwd, false);
  const atlas = bind(t, installKnowledgeGraph, cwd, true);
  shared.start();
  atlas.start();
  assert.equal(existsSync(base), false, "sessions open only when needed");

  setGraph("atlas");
  writeProject("project-changed");
  const host = bind(t, createKnowledgeGraphExtension({ subgraph: "host" }), cwd, true);
  host.start();
  const globalId = await insert(shared, "Global beacon");
  const atlasId = await insert(atlas, "Atlas beacon");
  const hostId = await insert(host, "Host beacon");

  for (const [graph, own, other] of [[shared, globalId, atlasId], [atlas, atlasId, hostId], [host, hostId, globalId]]) {
    const search = await graph.tool("search", { query: "beacon" });
    assert.deepEqual(search.details.results.filter(({ resultKind }) => resultKind === "claim").map(({ id }) => id), [own]);
    assert.equal((await graph.tool("get", { id: own })).details.target.id, own);
    assert.equal((await graph.tool("get", { id: other })).isError, true);
    const update = await graph.tool("maintain", {
      ...candidate("Replacement beacon"), operation: "update", supersedesClaimId: other, supersessionReason: "Fixture update",
    });
    assert.equal(update.isError, true);
    const deletion = await graph.tool("maintain", { operation: "delete", targetId: other, reason: "Fixture deletion" });
    assert.equal(deletion.isError, true);
  }

  const reopened = bind(t, installKnowledgeGraph, cwd, false);
  reopened.start(); // The app's environment override pins even without project trust.
  for (const graph of [atlas, host, reopened]) {
    assert.equal((await graph.tool("subgraph", { operation: "create", name: "denied" })).details.code, "subgraph_pinned");
    assert.equal((await graph.tool("subgraph", { operation: "use", name: "global" })).details.code, "subgraph_pinned");
    assert.equal((await graph.tool("maintain", { ...candidate("Blocked note"), graph: "global" })).details.code, "subgraph_pinned");
  }
  assert.equal(existsSync(join(base, "subgraphs", "denied")), false);
  assert.equal((await reopened.tool("get", { id: atlasId })).details.target.id, atlasId);
  assert.equal((await reopened.tool("get", { graph: "global", id: globalId })).details.code, "subgraph_pinned");
  assert.equal((await reopened.tool("get", { id: globalId })).isError, true);
  await atlas.command("knowledge-status");
  assert.match(atlas.notices.at(-1), /knowledge graph: atlas/u);
  await atlas.command("knowledge-export", "isolated.json");
  const snapshot = JSON.parse(readFileSync(join(base, "subgraphs", "atlas", "exports", "isolated.json"), "utf8"));
  assert.deepEqual(snapshot.claims.map(({ claimId }) => claimId), [atlasId]);
  await atlas.command("knowledge-export", "--format okf portable");
  await host.command("knowledge-import", join(base, "subgraphs", "atlas", "exports", "portable"));
  assert.match(host.notices.at(-1), /1 claims inserted/u);
  assert.match(host.confirmations.at(-1)[0], /'host'/u);
  const copied = (await host.tool("search", { query: "Atlas beacon" })).details.results
    .find(({ resultKind, predicate, object }) => resultKind === "claim" && predicate === "has_note" && object.value === "Stored note for Atlas beacon");
  assert.ok(copied);
  assert.notEqual(copied.id, atlasId);
  assert.equal((await shared.tool("search", { query: "Atlas" })).details.results.length, 0);

  await atlas.command("knowledge-forget", "global purge");
  assert.equal(atlas.confirmations.length, 0);
  await atlas.command("knowledge-forget", "purge");
  assert.match(atlas.confirmations.at(-1)[1], /'atlas'/u);
  assert.equal((await atlas.tool("get", { id: atlasId })).isError, true);
  assert.equal((await shared.tool("get", { id: globalId })).details.target.id, globalId);
  assert.equal((await host.tool("get", { id: hostId })).details.target.id, hostId);

  setGraph("../invalid");
  const invalid = bind(t, installKnowledgeGraph, cwd, true);
  assert.throws(() => invalid.start(), { code: "invalid_subgraph" });
  setGraph("global");
  assert.equal((await invalid.tool("search", { query: "beacon" })).details.code, "invalid_subgraph",
    "a failed selector does not later fall back to global in the same session");
});
