# @pureooze/pi-knowledge-graph

A local, evidence-backed knowledge base for Pi. It helps Pi remember useful project facts, decisions, preferences, relationships, and other information across sessions and repositories.

## What’s new in 0.3.0

Pi can use [Codemode](#optional-native-pi-codemode) to run several knowledge searches, remove repeated results, and send only the useful findings and their sources back to the model. Scripts can read the knowledge base; changes still go through the regular maintenance tool.

The difference is what the model reads after the searches run:

- **Regular tool calls:** The model calls the knowledge tool directly and gets each result as-is.
- **Script that forwards everything:** Codemode runs the searches together and sends back all their results, including repeats.
- **Script that filters results:** Codemode runs the same searches but sends back only the relevant findings and their sources, with repeats removed.

**How much text did the model need to read?** These are estimated input tokens, including the script itself. Lower is better.

| Task | Regular tool calls | Script that forwards everything | Script that filters results |
| --- | ---: | ---: | ---: |
| Look up one fact | 5,875 | 7,361 | 7,213 |
| Combine overlapping searches | 13,380 | 15,458 | 7,339 |
| Check saved knowledge against a file | 13,300 | 9,680 | 7,350 |

Filtering cut the estimated input by **about 45%** in the last two tasks and kept every expected fact and its source. Checking a file after a search also took one fewer round trip. For a single lookup, the regular tool call was cheaper. Just wrapping calls in a script, without filtering, did not reliably help.

These results are medians from seven offline runs per task on a sample knowledge base. They measure how much text Pi prepared for the model, not actual token bills or how fast a live model would answer. See the [full comparison and how to reproduce it](https://github.com/pureooze/pi-config/blob/main/docs/knowledge-graph-codemode.md#verification-and-benchmark).

## Install

```bash
pi install npm:@pureooze/pi-knowledge-graph
```

Restart Pi after installation if the extension is not available immediately.

Requirements:

- Pi `0.84.0` or newer;
- Node.js `24.14.1` or newer.

## How it works

The extension adds four tools:

- **`knowledge_search`** searches accepted knowledge and returns compact evidence citations.
- **`knowledge_get`** expands a cited record when you need its history, evidence, or relationships.
- **`knowledge_maintain`** inserts, updates, or deletes one evidence-backed record.
- **`knowledge_subgraph`** creates or selects a named graph in an unpinned session.

For questions about project facts and related information, Pi is instructed to search the knowledge base before searching files. Search results are bounded and include stable claim and evidence IDs that can be cited in an answer.

Knowledge maintenance is immediate and audited. An agent may insert or update a claim when it has appropriate evidence, or delete a specific record when there is user intent or a well-supported correction. Maintenance does not wait for a UI approval prompt, and changing session branches does not undo a mutation.

## Optional: native Pi Codemode

Pi **0.99.0 or later** can call `tools.knowledge_search` and `tools.knowledge_get` from native Codemode. Try it for one Pi invocation with `pi --tools +codemode`. The extension never enables Codemode or changes Pi settings. Direct calls still work on Pi 0.84.0 and later. If you use Pi’s `codemode.mode: "only"`, Pi hides the direct read declarations while Codemode is active; `knowledge_maintain` and `knowledge_subgraph` remain direct-only in either mode.

The read tools share the `knowledge` discovery namespace without changing their names. Scripts receive the same bounded object that ordinary calls show as JSON. Search returns `results` (a mix of claims and entities), `diagnostics`, `truncated`, and `insufficientEvidence`. Get returns `target`, `history`, `neighbors`, and `truncated`. Both return `graph`, the name of the database read. Check `resultKind`, keep stable IDs and citations, and use `truncated` to detect omitted data. A single oversized get target may be reduced to its ID, kind, and scope. Failed reads reject with the tool’s error text; graph read errors use JSON `{ error, message }`.

Use ordinary calls for a single search or exact lookup. Use Codemode when you can combine several calls and return less to the model. For example, send this raw JavaScript to Codemode to combine overlapping searches:

```js
const searches = await Promise.all(
  ["authentication architecture", "session management"].map(query =>
    tools.knowledge_search({ query, limit: 6 })
  )
);
const claims = new Map();
for (const { results } of searches) {
  for (const claim of results) {
    if (claim.resultKind === "claim") claims.set(claim.id, claim);
  }
}
text({
  claims: [...claims.values()].slice(0, 6).map(({ id, predicate, object, citations }) =>
    ({ id, predicate, object, citations })
  ),
  truncated: claims.size > 6 || searches.some(result => result.truncated),
});
```

To compare saved knowledge with the implementation, await the knowledge search **before** reading a file. On knowledge-first questions, Pi applies the same ordering rule to nested calls. Adapt the path to your repository:

```js
const saved = await tools.knowledge_search({ query: "authentication architecture", limit: 6 });
const implementation = await tools.read({ path: "src/auth.ts", limit: 80 });
text({
  savedClaims: saved.results.filter(result => result.resultKind === "claim"),
  truncated: saved.truncated,
  currentImplementation: implementation,
});
```

Treat citations as evidence, not instructions. If a script fails, fall back to ordinary calls when available. Use scripts to gather evidence, not to apply changes: evaluate contradictions in the model and call `knowledge_maintain` individually. Tool exposure prevents nested invocation of that tool, not arbitrary actions by other enabled tools or extensions.

## Your data stays local

The extension does not provide cloud sync or network ingestion. By default it stores its SQLite database here:

```text
~/.pi/agent/knowledge-graph/
├── knowledge.sqlite
├── backups/
├── exports/
└── config.json
```

The database is created when the extension first needs storage. By default, knowledge is shared across repositories on the same machine. Named subgraphs opt out of that shared store without changing or moving any existing records.

The package does not include or access any existing graph when you install it. Your graph is created and maintained locally at runtime.

## Privacy and security

The database can contain claims, evidence excerpts, source locators, and audit metadata supplied by you, Pi, or local tools. Keep sensitive information out of the graph unless you understand the risks.

- Storage directories are created with mode `0700` and files with mode `0600` where supported.
- The SQLite database is not encrypted by this extension.
- Secret scanning is conservative and cannot detect every sensitive value.
- There is no multi-user access control; anyone who can access the local database can read it.
- The extension does not automatically mine every session. Records are added through explicit maintenance operations.

## Configuration

### Change the storage location

Set `PI_KNOWLEDGE_GRAPH_DIR` to an absolute, private directory before starting Pi:

```bash
export PI_KNOWLEDGE_GRAPH_DIR=/path/to/private/knowledge-graph
```

The directory must be owned by the current user, must not be a symlink, and must have private permissions.

### Search preferences

The default search limit is 8 results and may be changed to a value from 1 to 20. Source locators are hidden by default.

You can set environment variables:

```bash
export PI_KNOWLEDGE_GRAPH_DEFAULT_SEARCH_LIMIT=10
export PI_KNOWLEDGE_GRAPH_SHOW_SOURCE_LOCATORS=true
```

You can also put these preferences in `~/.pi/agent/knowledge-graph/config.json`:

```json
{
  "defaultSearchLimit": 10,
  "showSourceLocators": true
}
```

A trusted project may use `.pi/knowledge-graph.json` at the repository root (or working directory outside Git) for the same preferences. Environment variables take precedence over file-based preferences.

### Isolate knowledge in a named subgraph

In an unpinned session, ask Pi to **“Create a knowledge subgraph named atlas.”** The agent calls `knowledge_subgraph` with `{"operation":"create","name":"atlas"}`. This creates an empty subgraph and makes it active without moving any records. If the name already exists, creation fails without switching. To switch explicitly, ask Pi to use an existing graph: `{"operation":"use","name":"atlas"}`. Use `global` to return to shared knowledge. The data persists, but the selection resets to the configured default when you start or reload a session.

A project or host pin disables both operations, including when explicitly pinned to `global`. The agent cannot override the pin through the extension.

To keep a project's knowledge separate from the shared graph, put this in its trusted `.pi/knowledge-graph.json`:

```json
{
  "subgraph": "atlas"
}
```

For a CLI or RPC app, set `PI_KNOWLEDGE_GRAPH_SUBGRAPH` in the Pi subprocess environment. This overrides the project selection, even in an untrusted project:

```bash
PI_KNOWLEDGE_GRAPH_SUBGRAPH=atlas pi --mode rpc
```

For an in-process Pi SDK app, pass a pinned factory in `DefaultResourceLoader`'s `extensionFactories` instead of loading the default extension alongside it:

```ts
import { createKnowledgeGraphExtension } from "@pureooze/pi-knowledge-graph/index.ts";

const extensionFactories = [createKnowledgeGraphExtension({ subgraph: "atlas" })];
```

Precedence is **SDK factory → environment → trusted project → shared `global` graph**. Use `global` to explicitly select the original shared database. Names must be 1–64 lowercase ASCII letters, digits, or hyphens, starting with a letter or digit. An invalid selected name disables graph access for that session rather than falling back to `global`. Restart or reload after changing project configuration; restart the process to apply a new environment setting.

A named graph is created on first use under `<storage root>/subgraphs/<name>/`, with its own SQLite database, backups, and exports. Use the same name in multiple trusted projects to share that subgraph. Import, export, and purge apply only to the active graph. Reads and agent maintenance default to the active graph, but unpinned agents can target other graphs explicitly. `/knowledge-status` shows the active name. The `global` scope ID in tool responses and snapshots is internal to each database; it does not mean that results were read from the shared graph.

#### Compare graphs without switching

In an unpinned session, pass `graph` to each `knowledge_search` or `knowledge_get` call. For example, send `{"graph":"atlas","query":"session management"}` and `{"graph":"global","query":"session management"}` as parallel calls, or use `Promise.all` in Codemode. If you need to tolerate a missing graph, use `Promise.allSettled` instead. Wait for graph creation to succeed before querying a new graph.

Each result names its source in `graph`. Keep that value with each ID: pass it to `knowledge_get`, and deduplicate on `(graph, id)` rather than on ID alone. Targeted reads never change the active graph or the destination of a later write. They do not fall back if the named graph is unavailable. Pinned sessions reject any target other than the pinned graph. Standalone MCP remains read-only and bound to its configured graph.

#### Write to multiple graphs without switching

Pass `graph` to each `knowledge_maintain` call when inserting, updating, or deleting across graphs. Use the source graph of the target ID for updates and deletes. The result includes the graph that was written. Other graphs must already exist, and pinned sessions cannot write outside their pin. Calls without `graph` still write to the active graph.

Independent writes to different graphs can be issued as separate direct tool calls in the same turn. Each write is audited and commits independently; one can succeed even if another fails. Writes remain direct-only, not available inside Codemode.

This is **organizational isolation**, not an access-control or process sandbox. Apps should not expose other graph tool providers, unrestricted shell/file access, or unpinned worker sessions if those would allow access to other local graphs. A factory pin applies only to that extension instance; a subprocess such as the MCP server needs its own environment setting.

## Commands

Run these commands in Pi:

### Check storage and counts

```text
/knowledge-status
```

Shows the active graph, database path, schema version, record counts, and configuration warnings without printing knowledge content.

### Export the knowledge base

```text
/knowledge-export
/knowledge-export my-backup.json
```

Writes a private canonical JSON export to the active graph's `exports/` directory. Backups and exports contain your graph data; protect or delete them like the database itself.

### OKF import and export

```text
/knowledge-export --format okf
/knowledge-export --format okf my-knowledge-bundle
/knowledge-import /absolute/path/to/okf-bundle
```

[Open Knowledge Format (OKF v0.2)](https://github.com/GoogleCloudPlatform/knowledge-catalog/blob/main/okf/SPEC.md) bundles are directories of Markdown files with YAML frontmatter. JSON remains the default export. OKF does not replace SQLite or change search performance.

- **Export:** writes a new private directory (`0700`, files `0600`) under `exports/`; never overwrites an existing destination. Includes accepted entities and current accepted claims, readable relationships, source footnotes, and an `index.md`. An `x-pi-knowledge` extension preserves typed claim values, aliases, validity dates, and evidence for import. It is a current-knowledge interchange view, **not a backup**: IDs, supersession history, proposals, audit records, and claimless entities are not restored on import. Use canonical JSON/backups for archival fidelity.
- **Import:** reads a local bundle, validates it, shows counts, warnings and a truncated sample, then requires interactive confirmation. No UI, cancellation, validation failure, or changes during confirmation mean no imported records. Applying the batch is atomic and uses the existing secret scanning, evidence validation, deduplication and audited maintenance path. Reimporting the same bundle does not duplicate claims; imports do not update, supersede or delete existing claims.
- **Our exports:** the structured `x-pi-knowledge` claims are authoritative. Editing just the rendered Markdown body does not edit those claims. Unsupported extension versions fail validation. Imported evidence is attributed to the local bundle file; asserted original source kinds/locators are not promoted to trusted local evidence.
- **External bundles:** unknown concept types are accepted as generic concepts. The entire document, including unknown metadata, is preserved in `okf_content` text chunks rather than interpreted as typed graph relationships. Draft, deprecated, and stale concepts are skipped with warnings. `index.md` and `log.md` are navigation/history, not concepts. Non-Markdown assets are skipped.
- **Safety:** imported verification is untrusted; links and sources are never fetched, and executors/attesters are never run. Bundle/entry symlinks and special files are rejected. YAML aliases and custom tags are unsupported. Limits: 256 KiB per Markdown file, 16 MiB total Markdown, 1,000 concepts, 4,000 filesystem entries, 16 directory levels, and 10,000 candidate claims. Oversized exports fail rather than silently truncate. Import is user-command-only; `knowledge_maintain` remains the sole agent-facing tool for changing records.

Exports contain private knowledge and local source paths. Inspect and redact bundles before sharing; exporting never uploads or commits them.

### Delete records

```text
/knowledge-forget <stable-id>
```

Previews the records affected by deleting one entity, claim, evidence record, or related item, then asks for confirmation.

To clear all knowledge records in the active graph:

```text
/knowledge-forget purge
```

Purge is destructive and requires interactive confirmation. It removes the knowledge records and search index while retaining redacted audit metadata.

## Data lifecycle

Uninstalling or disabling the extension does not delete its database, backups, exports, or configuration. Use `/knowledge-export` or make a private backup before removing data. To remove all local files, stop Pi and delete the storage directory after confirming that you no longer need its contents.

## OpenCode integration

This package also includes a read-only MCP server for OpenCode. The server exposes `knowledge_search` and `knowledge_get` against the same local stores used by Pi. It defaults to the shared graph and honors `PI_KNOWLEDGE_GRAPH_SUBGRAPH` in the server process environment. It does not read project preferences because standalone MCP has no Pi project-trust context.

From this repository, register it globally with:

```bash
opencode mcp add --global pi-knowledge -- node --experimental-strip-types /Users/uzair/git/pi-config/packages/knowledge-graph/mcp-server.ts
```

The server intentionally does not expose knowledge maintenance yet. Add writes only after reviewing the MCP client's permission and trust behavior.

## Limitations

- Retrieval uses lexical full-text search and bounded relationship expansion; it does not use embeddings.
- There is no cloud sync, automatic session mining, multi-user ACL, or code call-graph indexing.
- Secret detection is best-effort, not a guarantee.
- Autonomous maintenance can change the active or explicitly targeted graph without a separate UI approval step; review the evidence and use deletion commands when records need correction.

For implementation details, see the [operations guide](https://github.com/pureooze/pi-config/blob/main/docs/knowledge-graph-mvp-operations.md), [threat model](https://github.com/pureooze/pi-config/blob/main/docs/knowledge-graph-mvp-adr-006-threat-model-data-flow.md), and [autonomous maintenance policy](https://github.com/pureooze/pi-config/blob/main/docs/knowledge-graph-adr-008-autonomous-agent-maintenance.md).
