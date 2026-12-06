# Native Pi Codemode integration

## Phase 0: API findings

Checked [Pi’s current Codemode docs](https://docs.pi.dev/latest/codemode), the installed Pi 1.7.0 SDK declarations, extension docs and runtime, and the published package metadata (npm’s web page returned 403; the registry reports knowledge graph 0.2.0). The workspace still compiles against Pi 0.84.0. Published Pi 0.87.1 has no native Codemode; 0.99.0 is the first available release with `createCodemodeExtension`, `exposure`, `namespace` and `outputSchema`. Its native runner also uses `structuredContent` when an output schema is declared. Keep the Pi 0.84.0 direct-call floor; native integration needs Pi 0.99.0 or later.

- Active tools default to `direct`, so the current reads **and maintenance** are already callable when native Codemode is enabled. Before this integration, Codemode received their JSON **as text**. Use explicit `direct` for reads and `model-only` for maintenance. `codemode` and `deferred` are callable without activation; `hidden` is unreachable. A namespace is discovery metadata, not a prefix: `tools.knowledge_search(...)` keeps its name. With Codemode `mode: "only"`, Pi hides direct tool declarations without disabling their scripted use; model-only maintenance remains declared.
- Pi uses `outputSchema` and `structuredContent` for scripted reads; ordinary model calls still get `content`. Tool failures with no structured payload reject in scripts with their error text. Returning `structuredContent` on a failure would resolve the script call instead, so keep existing JSON error text and rejection semantics.
- The runtime checks reachability on nested execution, not just when listing tools. Nested calls go through Pi’s validation and permission hooks (`tool_call` and `tool_result`), keep their session context, carry a parent call ID, and receive an abort signal. No permission prompts or global settings changes are needed. This is a restriction on the registered graph tool, not a sandbox for other tools or the Pi process. Do not expose SQLite or a write primitive to scripts.
- Retrieval and lazy initialization are synchronous on one SQLite connection per extension session runtime; `Promise.all` composes calls, but the SQLite statements are not parallel on that connection. Cancellation must be checked before touching storage and between bounded work units, not advertised as interrupting an in-flight synchronous query. The scope is still `global`, including across repository working directories. The knowledge-first file gate sees nested calls too: for routed questions, await a search before repository inspection.
- Return one bounded snapshot as JSON `content` and as native structured data. Keep the existing list of discriminated results and provenance, not a second claim model. Keep OpenCode’s read-only MCP interface unchanged. No migration, extra graph tools, model change or new runtime is needed.

## Verification and benchmark

From the workspace root, point `PI_CODEMODE_SDK` at the `dist/index.js` entry point of an installed Pi SDK. The workspace's pinned SDK (0.84.0) still exercises direct calls and MCP; native tests skip on that version. No settings are written and no inference requests leave the process.

```sh
export PI_CODEMODE_SDK=/absolute/path/to/pi-coding-agent/dist/index.js
npm run test:integration
node scripts/knowledge-graph-codemode-benchmark.mjs 7
```

The native integration tests ran on Pi 0.99.0 and 1.7.0, both in `on` and `only` mode, including both README examples. The 0.99.0 runtime does not have the later `describeNamespace()` script helper; scripts do not need it. The tests exercise real stdio MCP, concurrent nested reads, scope across working directories, cancellation, permission hooks, and an attempted `ctx.executeTool()` write that must fail even when its name is known.

### Results (Pi 1.7.0, Node 26.8.2)

Seven measured offline repetitions per scenario/mode after warmup. All used the same synthetic graph, scripted tool arguments, and model declaration. The benchmark runs the real Pi SDK, QuickJS worker, tools and SQLite; an offline responder supplies fixed assistant messages instead of calling a provider. The text-script baseline omits the read adapters’ output schema, simulating their pre-integration text results while keeping write protections.

Cells show median **estimated input tokens / estimated output tokens / estimated tool-output tokens / milliseconds**. Pi’s character-based estimator includes tool declarations, JavaScript arguments, and Codemode’s returned text and wrapper; it is not provider token accounting. Wall time covers the session prompt and local execution, not model inference or network time.

| Scenario | Direct | Codemode: text passthrough | Codemode: structured + filtered | Requests (direct → scripts) | Underlying executions |
|---|---:|---:|---:|---:|---:|
| Single lookup | 5,875 / 18 / 472 / 2.4 | 7,361 / 44 / 534 / 22.9 | 7,213 / 204 / 108 / 23.9 | 2 → 2 | 1 |
| Independent searches | 6,362 / 30 / 945 / 2.9 | 7,899 / 60 / 1,054 / 23.3 | 7,316 / 219 / 194 / 23.3 | 2 → 2 | 2 |
| Overlapping searches | 13,380 / 47 / 7,944 / 7.0 | 15,458 / 81 / 8,590 / 27.4 | 7,339 / 241 / 193 / 28.7 | 2 → 2 | 3 |
| Relationship exploration | 6,647 / 46 / 1,210 / 2.8 | 8,216 / 77 / 1,350 / 22.5 | 7,443 / 235 / 301 / 23.2 | 2 → 2 | 2 |
| Knowledge + file verification | 13,300 / 28 / 2,582 / 4.4 | 9,680 / 67 / 2,814 / 24.9 | 7,350 / 227 / 206 / 24.4 | 3 → 2 | 2 |
| Contradiction investigation | 6,404 / 40 / 967 / 2.7 | 7,948 / 71 / 1,082 / 23.1 | 7,420 / 230 / 277 / 23.8 | 2 → 2 | 2 |

All runs retained every expected claim and its associated citation, passed retrieval correctness checks (including edge directions and superseded status), and had zero failed tool executions. The largest savings were in overlapping results and a search-then-read dependency, about 45% lower estimated input in both cases. Direct calls already batch independent tools in one turn, so putting independent calls in a script did not reduce requests. Filtering reduced tool output in every fixture but did not always repay the cost of the extra tool declarations and script. Native scripts also added about 20 ms of local wall time here.

**Not measured:** provider-reported tokens, live-model correctness (including whether a smaller model can write and recover from scripts), or provider end-to-end latency. Repeat these scenarios with a capable remote model and a smaller local model on synthetic data before making model-level performance claims. Keep single and inexpensive lookups direct and use scripts selectively. Do not add more graph primitives unless real workloads expose a recurring gap in the existing views.
