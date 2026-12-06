import assert from "node:assert/strict";
import test from "node:test";

const {
  KnowledgeGraphRetrieval,
  boundGetResponse,
  boundSearchResponse,
  serializeSearchResponse,
} = await import("../../packages/knowledge-graph/retrieval.ts");
const {
  cleanupCorpusFixture,
  createCorpusFixture,
  seedCorpusFixture,
} = await import("../helpers/knowledge-graph-corpus.mjs");
const { GLOBAL_SCOPE, createKnowledgeGraphFixture, cleanupKnowledgeGraphFixture, fixtureId } = await import("../helpers/knowledge-graph-fixture.mjs");

test("FTS retrieval honors scope, status, aliases, history, and global opt-in", () => {
  const fixture = createCorpusFixture();
  try {
    seedCorpusFixture(fixture);
    const retrieval = new KnowledgeGraphRetrieval(
      fixture.database.open(),
      fixture.repositories,
      { now: () => Date.parse("2026-08-07T00:00:00.000Z") },
    );
    const searchableQueries = fixture.corpus.queries.filter((query) => query.operation === "search");
    for (const query of searchableQueries) {
      const response = retrieval.search(query.scopeKey, query.params);
      const firstFive = response.results.slice(0, 5);
      const claimIds = new Set(firstFive.filter((result) => result.resultKind === "claim").map((result) => result.claimId));
      const entityIds = new Set(firstFive.filter((result) => result.resultKind === "entity").map((result) => result.entityId));
      const evidenceIds = new Set(firstFive.flatMap((result) => result.evidenceIds));

      assert.equal(response.insufficientEvidence, query.expected.unanswerable === true, query.id);
      for (const claimId of query.expected.claimIds ?? []) assert.equal(claimIds.has(claimId), true, `${query.id}: missing ${claimId}`);
      for (const entityId of query.expected.entityIds ?? []) assert.equal(entityIds.has(entityId), true, `${query.id}: missing ${entityId}`);
      for (const evidenceId of query.expected.evidenceIds ?? []) assert.equal(evidenceIds.has(evidenceId), true, `${query.id}: missing ${evidenceId}`);
      assert.equal(response.visibility.includes(query.scopeKey), true, `${query.id}: scope missing from visibility`);
      assert.equal(response.diagnostics.returnedCount, response.results.length, `${query.id}: diagnostics mismatch`);
      assert.equal(Buffer.byteLength(serializeSearchResponse(response), "utf8") <= 12 * 1024, true, `${query.id}: output bound`);
    }
  } finally {
    cleanupCorpusFixture(fixture);
  }
});

test("knowledge get returns bounded summaries, history, neighbors, and evidence", () => {
  const fixture = createCorpusFixture();
  try {
    seedCorpusFixture(fixture);
    const retrieval = new KnowledgeGraphRetrieval(fixture.database.open(), fixture.repositories, {
      now: () => Date.parse("2026-08-07T00:00:00.000Z"),
    });
    const atlasScope = fixture.corpus.scopes[1].scopeKey;
    const claimId = "clm_00000000-0000-4000-8000-000000000006";
    const evidenceId = "evd_00000000-0000-4000-8000-000000000006";
    const entityId = "ent_00000000-0000-4000-8000-000000000002";
    const summary = retrieval.get(atlasScope, { id: claimId });
    assert.equal(summary.target.resultKind, "claim");
    assert.equal(summary.target.id, claimId);
    const evidence = retrieval.get(atlasScope, { id: evidenceId, view: "evidence" });
    assert.equal(evidence.target.resultKind, "evidence");
    assert.equal(evidence.target.claims[0].claimId, claimId);
    const neighbors = retrieval.get(atlasScope, { id: entityId, view: "neighbors", direction: "outgoing" });
    assert.equal(neighbors.neighbors.some((edge) => edge.claim.claimId === claimId), true);
    const history = retrieval.get(atlasScope, {
      id: "clm_00000000-0000-4000-8000-000000000005",
      view: "history",
      asOf: "2024-06-01T00:00:00.000Z",
    });
    assert.equal(history.target.id, "clm_00000000-0000-4000-8000-000000000005");
    assert.throws(
      () => retrieval.get(fixture.corpus.scopes[2].scopeKey, { id: claimId }),
      (error) => error?.code === "not_found",
    );
  } finally {
    cleanupCorpusFixture(fixture);
  }
});

test("exact and alias entity resolution stays scoped and reports ambiguity", () => {
  const fixture = createCorpusFixture();
  try {
    seedCorpusFixture(fixture);
    const retrieval = new KnowledgeGraphRetrieval(fixture.database.open(), fixture.repositories);
    const atlasScope = fixture.corpus.scopes[1].scopeKey;
    const alias = retrieval.resolveEntity(atlasScope, "Postgres");
    assert.equal(alias.ambiguous, false);
    assert.equal(alias.matches[0].entityId, "ent_00000000-0000-4000-8000-000000000003");
    assert.equal(alias.matches[0].matchedBy, "alias");
    assert.equal(retrieval.resolveEntity(atlasScope, "npm").matches.length, 0);
    const global = retrieval.resolveEntity(atlasScope, "nvim", true);
    assert.equal(global.matches[0].scopeId, "global");
    assert.equal(global.matches[0].matchedBy, "alias");
  } finally {
    cleanupCorpusFixture(fixture);
  }
});

test("bounded one-hop expansion is scope-safe, directional, and history-aware", () => {
  const fixture = createCorpusFixture();
  try {
    seedCorpusFixture(fixture);
    const retrieval = new KnowledgeGraphRetrieval(fixture.database.open(), fixture.repositories, {
      now: () => Date.parse("2026-08-07T00:00:00.000Z"),
    });
    const atlasScope = fixture.corpus.scopes[1].scopeKey;
    const atlasApi = "ent_00000000-0000-4000-8000-000000000002";
    const authService = "ent_00000000-0000-4000-8000-000000000007";
    const dependency = retrieval.expandOneHop(atlasScope, atlasApi, {
      direction: "outgoing",
      limit: 1,
    });
    assert.equal(dependency.edges.length, 1);
    assert.equal(dependency.edges[0].claim.claimId, "clm_00000000-0000-4000-8000-000000000006");
    assert.equal(dependency.edges[0].neighborEntityId, authService);
    assert.equal(dependency.edges[0].direction, "outgoing");

    const currentDeployment = retrieval.expandOneHop(
      atlasScope,
      "ent_00000000-0000-4000-8000-000000000001",
      { direction: "outgoing" },
    );
    assert.equal(currentDeployment.edges.some((edge) => edge.claim.claimId === "clm_00000000-0000-4000-8000-000000000005"), false);
    const deploymentHistory = retrieval.expandOneHop(
      atlasScope,
      "ent_00000000-0000-4000-8000-000000000001",
      { direction: "outgoing", includeHistory: true },
    );
    assert.equal(deploymentHistory.edges.some((edge) => edge.claim.claimId === "clm_00000000-0000-4000-8000-000000000005"), true);
    assert.throws(
      () => retrieval.expandOneHop(fixture.corpus.scopes[2].scopeKey, atlasApi),
      (error) => error?.code === "not_found",
    );
  } finally {
    cleanupCorpusFixture(fixture);
  }
});

test("FTS search validates bounds and fails closed for cancellation/deadlines", () => {
  const fixture = createCorpusFixture();
  try {
    seedCorpusFixture(fixture);
    const retrieval = new KnowledgeGraphRetrieval(fixture.database.open(), fixture.repositories);
    const scope = fixture.corpus.scopes[1].scopeKey;
    assert.throws(
      () => retrieval.search(scope, { query: "x".repeat(513) }),
      (error) => error?.code === "invalid_query",
    );
    assert.throws(
      () => retrieval.search(scope, { query: "Atlas", limit: 21 }),
      (error) => error?.code === "invalid_query",
    );
    const controller = new AbortController();
    controller.abort();
    assert.throws(() => retrieval.search(scope, { query: "?", signal: controller.signal }), { code: "cancelled" });
    assert.throws(() => retrieval.get(scope, { id: fixtureId("clm_", 6), signal: controller.signal }), { code: "cancelled" });
    assert.throws(
      () => retrieval.search(scope, { query: "Atlas", deadlineMs: 1 }),
      (error) => error?.code === "deadline_exceeded",
    );
  } finally {
    cleanupCorpusFixture(fixture);
  }
});

test("bounded snapshots preserve provenance, reachable cycles, and competing decisions across composed reads", async () => {
  const fixture = createKnowledgeGraphFixture();
  try {
    const { repositories: db } = fixture;
    const scope = GLOBAL_SCOPE;
    const [api, auth] = ["Atlas API", "Atlas Auth"].map((label) => db.createEntity(scope, { label, type: "service", status: "accepted" }).entityId);
    const claim = (id, subjectEntityId, predicate, object, validTo) => db.createClaim(scope, {
      claimId: fixtureId("clm_", id), subjectEntityId, predicate, object, status: "accepted", validTo,
    }).claimId;
    const aToB = claim(1, api, "atlas_depends_on", { kind: "entity", entityId: auth });
    const bToA = claim(2, auth, "atlas_depends_on", { kind: "entity", entityId: api });
    const former = claim(3, auth, "atlas_session", { kind: "text", value: "atlas bearer token" });
    const current = claim(4, auth, "atlas_session", { kind: "text", value: "atlas signed cookie" });
    const conflict = claim(5, auth, "atlas_session", { kind: "text", value: "atlas gateway session" });
    const stale = claim(6, auth, "atlas_session", { kind: "text", value: "atlas stale observation" }, 1_700_000_000_001);
    db.supersedeClaim(scope, { priorClaimId: former, replacementClaimId: current });
    const cite = (id, excerpt, claims) => {
      const evidence = db.createEvidence(scope, { evidenceId: fixtureId("evd_", id), sourceKind: "file", locator: `fixture-${id}.ts`, excerpt, trustClass: "local_file" });
      for (const claimId of claims) db.attachEvidence(scope, { claimId, evidenceId: evidence.evidenceId, role: "primary" });
      return evidence.evidenceId;
    };
    const shared = cite(1, "Atlas session decisions and dependencies", [aToB, bToA, former, current]);
    const opposing = cite(2, "Atlas gateway session conflicts with cookie decision", [conflict]);
    const retrieval = new KnowledgeGraphRetrieval(fixture.database.open(), db);
    const searches = await Promise.all(["atlas session", "atlas cookie gateway"].map(async (query) =>
      boundSearchResponse(retrieval.search(scope, { query, limit: 20 })).value));
    const matches = new Map(searches.flatMap((response) => response.results).map((result) => [result.id, result]));
    assert.equal(matches.get(current).citations[0].evidenceId, shared);
    assert.equal(matches.get(conflict).citations[0].evidenceId, opposing);
    assert.equal(matches.has(former), false);
    assert.equal(matches.has(stale), false);
    const history = boundGetResponse(retrieval.get(scope, { id: current, view: "history" })).value;
    assert.deepEqual(history.history.map(({ id, status }) => [id, status]), [[former, "superseded"]]);
    assert.equal(history.history[0].citations[0].evidenceId, shared);
    const neighbors = boundGetResponse(retrieval.get(scope, { id: api, view: "neighbors" })).value;
    assert.deepEqual(neighbors.neighbors.map((edge) => [edge.claim.id, edge.direction, edge.neighborEntityId]), [
      [aToB, "outgoing", auth], [bToA, "incoming", auth],
    ]);
    assert.deepEqual(retrieval.get(scope, { id: stale, asOf: new Date(1_700_000_000_000).toISOString() }).target.citations, []);

    const evidence = retrieval.get(scope, { id: shared, view: "evidence" });
    const bounded = boundGetResponse(evidence, 1_024);
    assert.equal(bounded.value.target.evidence.evidenceId, shared);
    assert.ok(bounded.value.target.claims.length < evidence.target.claims.length);
    assert.equal(bounded.value.truncated, true);
    assert.deepEqual(bounded.value, JSON.parse(bounded.text));

    for (let index = 0; index < 28; index++) {
      const large = claim(100 + index, api, `atlas_bulk_${index}`, { kind: "text", value: `bulk atlas ${"🧪".repeat(850)}` });
      cite(100 + index, `Bulk ${index} ${"🧪".repeat(750)}`, [large]);
    }
    const raw = retrieval.search(scope, { query: "bulk", limit: 20 });
    const capped = boundSearchResponse(raw);
    assert.equal(raw.truncated, true);
    assert.ok(capped.value.results.length < raw.results.length);
    assert.ok(capped.value.results.some((result) => result.citations.length > 0));
    assert.equal(capped.value.diagnostics.returnedCount, capped.value.results.length);
    assert.equal(capped.value.truncated, true);
    assert.ok(Buffer.byteLength(capped.text) <= 12 * 1024);
    assert.deepEqual(capped.value, JSON.parse(capped.text));
    fixture.database.checkIntegrity();
  } finally { cleanupKnowledgeGraphFixture(fixture); }
});
