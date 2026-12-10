import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Type } from "typebox";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createKnowledgeGraphExtension } from "../../packages/knowledge-graph/index.ts";
import {
  pi, createKnowledgeSession, disposeKnowledgeSession, done, runOffline, scriptJSON, textOf, toolCall, withKnowledgeStore,
} from "../helpers/knowledge-graph-codemode.mjs";

const insert = {
  operation: "insert", subject: { label: "Atlas authentication", type: "service" }, predicate: "uses_session",
  object: { kind: "text", value: "authentication session architecture" },
  evidence: [{ sourceKind: "file", locator: "fixture-auth.ts", excerpt: "Authentication architecture uses session management." }],
};

async function withRoot(body) {
  const root = mkdtempSync(join(tmpdir(), "pi-knowledge-codemode-"));
  try { await withKnowledgeStore(root, () => body(root)); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

async function seed(session) {
  const { results } = await runOffline(session, "Record one durable fixture.", (index) => index ? done : [toolCall("knowledge_maintain", insert)]);
  assert.equal(results[0].isError, false, textOf(results[0]));
  return JSON.parse(textOf(results[0]));
}

const native = { skip: typeof pi.createCodemodeExtension !== "function" && "Set PI_CODEMODE_SDK to the entry point of Pi >=0.99.0" };

test("direct calls with Codemode disabled and read-only OpenCode stdio MCP see the shared graph", async () => withRoot(async (root) => {
  const session = await createKnowledgeSession(root);
  try {
    const inserted = await seed(session);
    const outcome = await runOffline(session, "Find the fixture.", (index) => index ? done : [
      toolCall("knowledge_search", { query: "authentication" }), toolCall("knowledge_get", { id: inserted.claimIds[0] }),
    ]);
    assert.equal(session.getActiveToolNames().includes("codemode"), false);
    const [search, get] = outcome.results.slice(-2).map((result) => JSON.parse(textOf(result)));
    assert.ok(search.results.some((match) => match.id === inserted.claimIds[0]));
    assert.equal(get.target.citations[0].evidenceId, inserted.evidenceIds[0]);

    const client = new Client({ name: "knowledge-mcp-fixture", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [new URL("../../packages/knowledge-graph/mcp-server.ts", import.meta.url).pathname],
      cwd: root, env: { PI_KNOWLEDGE_GRAPH_DIR: process.env.PI_KNOWLEDGE_GRAPH_DIR, PWD: root }, stderr: "pipe",
    });
    try {
      await client.connect(transport);
      assert.deepEqual((await client.listTools()).tools.map(({ name }) => name).sort(), ["knowledge_get", "knowledge_search"]);
      const found = await client.callTool({ name: "knowledge_search", arguments: { query: "authentication" } });
      assert.ok(JSON.parse(textOf(found)).results.some((match) => match.id === inserted.claimIds[0]));
      const exact = await client.callTool({ name: "knowledge_get", arguments: { id: inserted.claimIds[0] } });
      assert.deepEqual(JSON.parse(textOf(exact)), get);
    } finally { await client.close(); }
  } finally { await disposeKnowledgeSession(session); }
}));

test("an SDK pin and an MCP subprocess can use the same isolated subgraph", { timeout: 15_000 }, async () => withRoot(async (root) => {
  const shared = await createKnowledgeSession(root, { graph: createKnowledgeGraphExtension({ subgraph: "global" }) });
  let sharedId;
  try { sharedId = (await seed(shared)).claimIds[0]; }
  finally { await disposeKnowledgeSession(shared); }

  const atlas = await createKnowledgeSession(root, { graph: createKnowledgeGraphExtension({ subgraph: "atlas" }) });
  let atlasId;
  try {
    atlasId = (await seed(atlas)).claimIds[0];
    const { results } = await runOffline(atlas, "Find the fixture.", (index) => index ? done : [
      toolCall("knowledge_search", { query: "authentication" }), toolCall("knowledge_get", { id: sharedId }),
    ]);
    assert.deepEqual(JSON.parse(textOf(results.at(-2))).results.filter(({ resultKind }) => resultKind === "claim").map(({ id }) => id), [atlasId]);
    assert.equal(results.at(-1).isError, true);
  } finally { await disposeKnowledgeSession(atlas); }

  const client = new Client({ name: "knowledge-mcp-subgraph-fixture", version: "1.0.0" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [new URL("../../packages/knowledge-graph/mcp-server.ts", import.meta.url).pathname],
      cwd: root,
      env: { PI_KNOWLEDGE_GRAPH_DIR: process.env.PI_KNOWLEDGE_GRAPH_DIR, PI_KNOWLEDGE_GRAPH_SUBGRAPH: "atlas" },
      stderr: "pipe",
    }));
    const search = await client.callTool({ name: "knowledge_search", arguments: { query: "authentication" } });
    assert.notEqual(search.isError, true);
    assert.deepEqual(JSON.parse(textOf(search)).results.filter(({ resultKind }) => resultKind === "claim").map(({ id }) => id), [atlasId]);
    const other = await client.callTool({ name: "knowledge_get", arguments: { id: sharedId } });
    assert.equal(other.isError, true);
  } finally { await client.close(); }
}));

test("the agent can create and select a subgraph using the Pi tool interface", async () => withRoot(async (root) => {
  const session = await createKnowledgeSession(root, { extraTools: ["knowledge_subgraph"] });
  try {
    const shared = await seed(session);
    const { results } = await runOffline(session, "Create the lab subgraph and search it for the fixture.", (index) => {
      if (index === 0) return [toolCall("knowledge_subgraph", { operation: "create", name: "lab" })];
      if (index === 1) return [toolCall("knowledge_get", { id: shared.claimIds[0] })];
      return done;
    });
    assert.equal(results.at(-2).isError, false, textOf(results.at(-2)));
    assert.deepEqual(JSON.parse(textOf(results.at(-2))), { activeGraph: "lab", created: true });
    assert.equal(results.at(-1).isError, true);
    const writes = await runOffline(session, "Record one fixture in each graph.", (index) => index ? done : [
      toolCall("knowledge_maintain", { ...insert, graph: "global", predicate: "has_global_note" }, "write-global"),
      toolCall("knowledge_maintain", { ...insert, graph: "lab", predicate: "has_lab_note" }, "write-lab"),
    ]);
    const byGraph = new Map(writes.results.slice(-2).map((result) => {
      assert.equal(result.isError, false, textOf(result));
      const payload = JSON.parse(textOf(result));
      return [payload.graph, payload.claimIds[0]];
    }));
    assert.equal(byGraph.size, 2);
    const reads = await runOffline(session, "Check the two fixtures.", (index) => index ? done : [
      toolCall("knowledge_get", { graph: "global", id: byGraph.get("global") }, "read-global"),
      toolCall("knowledge_get", { id: byGraph.get("lab") }, "read-active"),
    ]);
    const output = reads.results.slice(-2).map((result) => JSON.parse(textOf(result)));
    assert.deepEqual(output.map(({ graph, target }) => [graph, target.predicate]), [
      ["global", "has_global_note"], ["lab", "has_lab_note"],
    ]);
  } finally { await disposeKnowledgeSession(session); }
}));

test("native Codemode can read two graphs in parallel without switching", native, async () => withRoot(async (root) => {
  const atlas = await createKnowledgeSession(root, { graph: createKnowledgeGraphExtension({ subgraph: "atlas" }) });
  let atlasId;
  try { atlasId = (await seed(atlas)).claimIds[0]; }
  finally { await disposeKnowledgeSession(atlas); }

  const session = await createKnowledgeSession(root, { mode: "only" });
  try {
    const sharedId = (await seed(session)).claimIds[0];
    const code = `
const searches = await Promise.all(["global", "atlas"].map(graph => tools.knowledge_search({ graph, query: "authentication" })));
const exact = await Promise.all(searches.map(({ graph, results }) => tools.knowledge_get({ graph, id: results.find(r => r.resultKind === "claim").id })));
text({ graphs: exact.map(({ graph, target }) => ({ graph, id: target.id })), defaultGraph: (await tools.knowledge_search({ query: "authentication" })).graph });`;
    const { results } = await runOffline(session, "Compare the shared and Atlas authentication knowledge.", (index) => index ? done : [toolCall("codemode", { code })]);
    assert.deepEqual(scriptJSON(results.at(-1)), {
      graphs: [{ graph: "global", id: sharedId }, { graph: "atlas", id: atlasId }], defaultGraph: "global",
    });
  } finally { await disposeKnowledgeSession(session); }
}));

for (const mode of ["on", "only"]) {
  test(`native Codemode (${mode}) composes structured reads while maintenance stays direct`, native, async () => withRoot(async (root) => {
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    mkdirSync(repoA); mkdirSync(join(repoB, "src"), { recursive: true });
    writeFileSync(join(repoB, "src", "auth.ts"), "export const currentAuth = 'signed-cookie';\n");
    const writer = await createKnowledgeSession(repoA, { mode });
    let inserted;
    try { inserted = await seed(writer); }
    finally { await disposeKnowledgeSession(writer); }
    const events = [];
    const probeName = "nested_knowledge_probe";
    const reader = await createKnowledgeSession(repoB, { mode, extraTools: [probeName], probe: (api) => {
      api.registerTool({
        name: probeName, label: "Nested probe", description: "Test the nested execution boundary.",
        exposure: "model-only", parameters: Type.Object({}),
        async execute(_id, _params, _signal, _update, ctx) {
          const blocked = await ctx.executeTool("knowledge_maintain", {
            operation: "delete", targetId: inserted.claimIds[0], reason: "This mutation must never execute.",
          });
          const cancelled = await ctx.executeTool("knowledge_search", { query: "cancelled-probe" }, { signal: AbortSignal.abort() });
          return { content: [{ type: "text", text: JSON.stringify({ blocked: blocked.isError, cancelled: cancelled.isError }) }], details: {} };
        },
      });
      api.on("session_start", () => {
        const tools = api.getAllTools();
        assert.equal(tools.find(({ name }) => name === "knowledge_search").namespace.name, "knowledge");
        assert.equal(tools.find(({ name }) => name === "knowledge_maintain").exposure, "model-only");
      });
      api.on("tool_call", (event) => {
        events.push(event);
        if (event.input.query === "policy-blocked") return { block: true, reason: "Fixture policy blocked the call." };
      });
    } });
    try {
      const script = `
const beforeSearch = await tools.read({ path: "src/auth.ts" }).then(() => "unexpected", e => e.message);
const searches = await Promise.all(["authentication architecture", "session management"].map(query => tools.knowledge_search({ query, limit: 8 })));
const claims = [...new Map(searches.flatMap(r => r.results).filter(r => r.resultKind === "claim").map(r => [r.id, r])).values()];
const [claim, read, rejected] = await Promise.all([
  tools.knowledge_get({ id: claims[0].id }), tools.read({ path: "src/auth.ts" }),
  Promise.allSettled([
    tools.knowledge_get({ id: "clm_00000000-0000-4000-8000-000000000999" }), tools.knowledge_search({ query: "policy-blocked" }),
    tools.knowledge_search({ query: "   " }), Promise.resolve().then(() => tools.knowledge_maintain(${JSON.stringify(insert)})),
  ]),
]);
text({ beforeSearch, claims, claim, read, rejected: rejected.map(r => r.status === "rejected" ? r.reason.message : "unexpected"),
  exposed: ALL_TOOLS.some(t => t.name === "knowledge_maintain") });`;
      const outcome = await runOffline(reader, "What is the Atlas authentication architecture?", (index) => index ? done : [toolCall("codemode", { code: script })]);
      assert.equal(outcome.results.length, 1, "nested results must stay out of the model transcript");
      const data = scriptJSON(outcome.results[0]);
      assert.deepEqual(data.claims.map((claim) => claim.id), inserted.claimIds);
      assert.equal(data.claim.target.citations[0].evidenceId, inserted.evidenceIds[0]);
      assert.equal(data.claim.target.citations[0].sourceKind, "file");
      assert.deepEqual(data.claim.visibility, ["global"]);
      assert.deepEqual(data.claim.neighbors, []);
      assert.match(data.beforeSearch, /Call knowledge_search first/u);
      assert.match(data.read, /signed-cookie/u);
      assert.equal(data.exposed, false);
      assert.equal(JSON.parse(data.rejected[0]).error, "not_found");
      assert.match(data.rejected[1], /Fixture policy blocked the call/u);
      assert.equal(JSON.parse(data.rejected[2]).error, "invalid_query");
      assert.notEqual(data.rejected[3], "unexpected");
      assert.equal(events.some((event) => event.toolName === "knowledge_maintain"), false);
      assert.ok(events.some((event) => event.toolName === "knowledge_search" && event.parentToolCallId === "codemode"));
      const probeRun = await runOffline(reader, "Check nested execution policy.", (index) => index ? done : [toolCall(probeName, {})]);
      assert.deepEqual(JSON.parse(textOf(probeRun.results.at(-1))), { blocked: true, cancelled: true });
      assert.equal(events.some((event) => event.toolName === "knowledge_maintain"), false);

      const readme = readFileSync(new URL("../../packages/knowledge-graph/README.md", import.meta.url), "utf8");
      const examples = [...readme.matchAll(/```js\n([\s\S]*?)\n```/gu)].map(([, code]) => code);
      assert.equal(examples.length, 2);
      const examplesRun = await runOffline(reader, "What is the authentication architecture?", (index) => index ? done :
        examples.map((code, i) => toolCall("codemode", { code }, `docs-${i}`)));
      const [deduped, verified] = examplesRun.results.slice(-2).map(scriptJSON);
      assert.deepEqual(deduped.claims.map((claim) => claim.id), inserted.claimIds);
      assert.equal(deduped.claims[0].citations[0].evidenceId, inserted.evidenceIds[0]);
      assert.equal(verified.savedClaims[0].id, inserted.claimIds[0]);
      assert.match(verified.currentImplementation, /signed-cookie/u);
    } finally { await disposeKnowledgeSession(reader); }
  }));
}
