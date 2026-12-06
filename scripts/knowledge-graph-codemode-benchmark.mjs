import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import installGraph from "../packages/knowledge-graph/index.ts";
import { KnowledgeGraphSessionRuntime } from "../packages/knowledge-graph/session.ts";
import {
  pi, createKnowledgeSession, disposeKnowledgeSession, done, runOffline, scriptJSON, textOf, toolCall, withKnowledgeStore,
} from "../tests/helpers/knowledge-graph-codemode.mjs";

if (!pi.createCodemodeExtension) throw new Error("Set PI_CODEMODE_SDK to a Pi >=0.99.0 SDK entry point.");
const runs = Number(process.argv[2] ?? 7);
assert.ok(Number.isInteger(runs) && runs >= 2 && runs <= 50, "Use 2–50 measured runs.");
const modes = ["direct", "script-text", "script-filtered"];
const tokens = (messages) => messages.reduce((sum, message) => sum + pi.estimateTokens(message), 0);
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

function seed(root) {
  const runtime = new KnowledgeGraphSessionRuntime();
  try {
    const { repositories: db, project: { scopeId } } = runtime.ensure({ cwd: root, isProjectTrusted: () => false });
    const entity = (label) => db.createEntity(scopeId, { label, type: "service", status: "accepted" }).entityId;
    const api = entity("Orion API");
    const auth = entity("Orion Auth");
    const add = (subjectEntityId, predicate, object, excerpt) => {
      const claim = db.createClaim(scopeId, { subjectEntityId, predicate, object, status: "accepted" });
      const ev = db.createEvidence(scopeId, { sourceKind: "file", excerpt, trustClass: "local_file" });
      db.attachEvidence(scopeId, { claimId: claim.claimId, evidenceId: ev.evidenceId, role: "primary" });
      return [claim.claimId, ev.evidenceId];
    };
    const text = (value) => ({ kind: "text", value });
    const old = add(auth, "session_policy", text("orion auth bearer"), "Prior proposal: session authentication uses bearer tokens.");
    const current = add(auth, "session_policy", text("orion auth signed-cookie"), "Current decision: session authentication uses signed-cookie.");
    db.supersedeClaim(scopeId, { priorClaimId: old[0], replacementClaimId: current[0] });
    const opposing = add(auth, "session_policy", text("orion auth gateway"), "A competing deployment note says auth session belongs to the gateway.");
    const out = add(api, "depends_on", { kind: "entity", entityId: auth }, "The Orion API depends on Auth for session validation.");
    const back = add(auth, "depends_on", { kind: "entity", entityId: api }, "Orion Auth depends on the API for lookup; this forms a cycle.");
    for (let index = 0; index < 6; index++) {
      add(entity(`Orion module ${index}`), "documentation", text(`orion session notes ${index}`),
        `Other Orion session auth documentation, module ${index}. ${"Background context for this component. ".repeat(8)}`);
    }
    writeFileSync(join(root, "auth-fixture.ts"), "export const authMode = 'signed-cookie';\n");
    return { api, auth, current, old, opposing, out, back };
  } finally { runtime.close(); }
}

const search = (query, limit = 12) => ["knowledge_search", { query, limit }];
const get = (id, view) => ["knowledge_get", { id, view }];
function tasks(f) {
  return [
    { name: "single", prompt: "Find the current policy on signed cookies.", steps: [[search("signed-cookie")]], expected: [f.current], predicate: "session_policy" },
    { name: "independent", prompt: "Find the cookie policy and the gateway policy.", steps: [[search("signed-cookie"), search("gateway")]], expected: [f.current, f.opposing], predicate: "session_policy" },
    { name: "overlap", prompt: "Collect Orion session decisions without duplicates.", steps: [[search("orion session"), search("orion auth"), search("orion authentication session")]], expected: [f.current, f.opposing], predicate: "session_policy" },
    { name: "relationships", prompt: "Explore incoming and outgoing links of these two nodes.", steps: [[get(f.api, "neighbors"), get(f.auth, "neighbors")]], expected: [f.out, f.back], predicate: "depends_on", edges: [[f.out[0], "outgoing", f.auth], [f.back[0], "incoming", f.auth], [f.back[0], "outgoing", f.api], [f.out[0], "incoming", f.api]] },
    { name: "verify-file", prompt: "What is the Orion authentication configuration? Check the current file too.", steps: [[search("orion authentication")], [["read", { path: "auth-fixture.ts" }]]], expected: [f.current], file: true, predicate: "session_policy" },
    { name: "contradiction", prompt: "Reconcile current, historical, and conflicting session decisions.", steps: [[search("gateway signed-cookie"), get(f.current[0], "history")]], expected: [f.old, f.current, f.opposing], predicate: "session_policy", superseded: f.old[0] },
  ];
}

function script({ steps, predicate }, mode) {
  const calls = steps.map((group, index) => `const r${index} = await Promise.all([${group.map(([name, args]) => `tools.${name}(${JSON.stringify(args)})`).join(", ")}]);`).join("\n");
  const gather = `const rows = [${steps.map((_, i) => `...r${i}`).join(", ")}];`;
  if (mode === "script-text") return `${calls}\n${gather}\ntext({rows});`;
  return `${calls}\n${gather}
const claims = new Map(), neighbors = [];
let truncated = false, file;
for (const r of rows) {
  if (typeof r === "string") { file = r; continue; }
  truncated ||= r.truncated;
  for (const c of [...(r.results || []), ...(r.target ? [r.target] : []), ...(r.history || []), ...(r.neighbors || []).map(e => e.claim)]) {
    if (c.predicate !== ${JSON.stringify(predicate)}) continue;
    claims.set(c.id, { id: c.id, object: c.object, status: c.status, citations: c.citations });
  }
  for (const e of r.neighbors || []) neighbors.push([e.claim.id, e.direction, e.neighborEntityId]);
}
text({claims:[...claims.values()], neighbors, truncated, file});`;
}

// Simulate the pre-integration adapters: no output schema, so Pi returns their JSON as text.
function legacyGraph(api) {
  installGraph(new Proxy(api, { get(target, name, receiver) {
    if (name !== "registerTool") return Reflect.get(target, name, receiver);
    return (definition) => { const { outputSchema, ...rest } = definition; target.registerTool(rest); };
  } }));
}

function evaluate(task, payload) {
  const { claims, neighbors, file } = payload.rows ? (() => {
    const claims = [], neighbors = [];
    let file;
    task.steps.flat().forEach(([name], index) => {
      if (name === "read") { file = payload.rows[index]; return; }
      const row = JSON.parse(payload.rows[index]);
      claims.push(...(row.results ?? []), ...(row.history ?? []), ...(row.target ? [row.target] : []));
      for (const edge of row.neighbors ?? []) {
        claims.push(edge.claim);
        neighbors.push([edge.claim.id, edge.direction, edge.neighborEntityId]);
      }
    });
    return { claims, neighbors, file };
  })() : payload;
  const completeness = task.expected.filter(([id]) => claims.some((claim) => claim.id === id)).length / task.expected.length;
  const citations = task.expected.filter(([id, ev]) => claims.some((claim) =>
    claim.id === id && claim.citations?.some((citation) => citation.evidenceId === ev && citation.sourceKind === "file" && citation.untrusted))).length / task.expected.length;
  // Correctness scores retrieval output, not a generated final answer.
  const correct = completeness === 1 && citations === 1 && (!task.file || file?.includes("const authMode")) &&
    (!task.superseded || claims.some((claim) => claim.id === task.superseded && claim.status === "superseded")) &&
    (!task.edges || task.edges.every((edge) => neighbors.some((found) => JSON.stringify(found) === JSON.stringify(edge))));
  return { completeness, citations, correct: Number(correct) };
}

async function measure(root, task, mode) {
  const toolEvents = [];
  const session = await createKnowledgeSession(root, {
    mode: mode === "direct" ? undefined : "on", graph: mode === "script-text" ? legacyGraph : undefined,
    probe: (api) => api.on("tool_result", (event) => { if (event.toolName !== "codemode") toolEvents.push(event); }),
  });
  try {
    const started = performance.now();
    const run = await runOffline(session, task.prompt, (index) => {
      if (mode !== "direct") return index ? done : [toolCall("codemode", { code: script(task, mode) })];
      return task.steps[index]?.map(([name, args], i) => toolCall(name, args, `${name}-${index}-${i}`)) ?? done;
    });
    const milliseconds = performance.now() - started;
    const payload = mode === "direct" ? { rows: run.results.map(textOf) } : scriptJSON(run.results[0]);
    const score = evaluate(task, payload);
    const failures = toolEvents.filter((event) => event.isError).length + run.results.filter((result) => result.toolName === "codemode" && result.isError).length;
    assert.ok(score.correct && failures === 0, `${task.name}/${mode} lost required output`);
    return { input: run.requests.reduce((sum, request) => sum + tokens(request.messages), 0), output: tokens(run.answers), toolOutput: tokens(run.results),
      requests: run.requests.length, executions: toolEvents.length, milliseconds, ...score, failures };
  } finally { await disposeKnowledgeSession(session); }
}

const root = mkdtempSync(join(tmpdir(), "pi-knowledge-codemode-bench-"));
try {
  await withKnowledgeStore(root, async () => {
    const cases = tasks(seed(root));
    const rows = [];
    for (const task of cases) {
      const samples = new Map(modes.map((mode) => [mode, []]));
      for (let run = 0; run <= runs; run++) {
        for (let i = 0; i < modes.length; i++) {
          const mode = modes[(run + i) % modes.length];
          const measurement = await measure(root, task, mode);
          if (run > 0) samples.get(mode).push(measurement);
        }
      }
      for (const [mode, sample] of samples) {
        rows.push({ task: task.name, mode, ...Object.fromEntries(Object.keys(sample[0]).map((key) => [key, Number(median(sample.map((row) => row[key])).toFixed(1))])) });
      }
    }
    console.log(`Native Pi benchmark: ${runs} offline repetitions per scenario/mode after warmup; Pi char/4 token estimates, no model inference.`);
    console.table(rows);
  });
} finally { rmSync(root, { recursive: true, force: true }); }
