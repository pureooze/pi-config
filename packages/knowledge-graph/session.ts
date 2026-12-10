import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DatabaseSync } from "node:sqlite";
import {
  reserveSubgraphDirectory,
  resolveKnowledgeGraphConfig,
  subgraphExists,
  withSubgraph,
  type KnowledgeGraphConfig,
} from "./config.ts";
import {
  KnowledgeGraphDatabase,
  type KnowledgeGraphDatabaseError,
} from "./database.ts";
import { getCurrentSchemaVersion, MVP_MIGRATIONS } from "./migrations.ts";
import { KnowledgeGraphRepositories } from "./repository.ts";
import { KnowledgeGraphRetrieval, KnowledgeGraphRetrievalError } from "./retrieval.ts";
import { resolveKnowledgeScope, type KnowledgeScopeResolution } from "./scope.ts";

export interface KnowledgeGraphRuntime {
  readonly config: KnowledgeGraphConfig;
  readonly project: KnowledgeScopeResolution;
  readonly projectTrusted: boolean;
  readonly database: KnowledgeGraphDatabase;
  readonly repositories: KnowledgeGraphRepositories;
  readonly retrieval: KnowledgeGraphRetrieval;
}

export interface KnowledgeGraphRuntimeStatus {
  readonly subgraph: string;
  readonly scopeId: string;
  readonly projectRoot: string;
  readonly identityPath: string;
  readonly projectSource: KnowledgeScopeResolution["source"];
  readonly projectTrusted: boolean;
  readonly databasePath: string;
  readonly rootDirectory: string;
  readonly storeOpen: boolean;
  readonly schemaVersion: number | undefined;
  readonly warnings: readonly string[];
  readonly entities: number | undefined;
  readonly claims: number | undefined;
  readonly workflowRecords: number | undefined;
}

type SessionContext = Pick<ExtensionContext, "cwd" | "isProjectTrusted">;
type SessionSelection = Pick<KnowledgeGraphRuntime, "config" | "project" | "projectTrusted">;

export class KnowledgeSubgraphError extends Error {
  readonly code: "subgraph_pinned" | "subgraph_exists" | "subgraph_not_found";

  constructor(code: KnowledgeSubgraphError["code"], message: string) {
    super(message);
    this.name = "KnowledgeSubgraphError";
    this.code = code;
  }
}

function openGraph(selection: SessionSelection): KnowledgeGraphRuntime {
  const database = new KnowledgeGraphDatabase({ paths: selection.config });
  const connection = database.open();
  try {
    const repositories = new KnowledgeGraphRepositories(connection);
    repositories.registerScope({ scopeId: "global", kind: "global" });
    return { ...selection, database, repositories, retrieval: new KnowledgeGraphRetrieval(connection, repositories) };
  } catch (error) {
    database.close();
    throw error;
  }
}

export class KnowledgeGraphSessionRuntime {
  private state: SessionSelection | undefined;
  private opened: KnowledgeGraphRuntime | undefined;
  private initializationFailure: { error: unknown } | undefined;

  private readonly subgraph: string | undefined;

  constructor(subgraph?: string) {
    this.subgraph = subgraph;
  }

  start(ctx: SessionContext): void {
    this.close();
    try {
      const project = resolveKnowledgeScope(ctx.cwd);
      const projectTrusted = ctx.isProjectTrusted();
      const config = resolveKnowledgeGraphConfig({
        cwd: ctx.cwd,
        projectRoot: project.projectRoot,
        projectTrusted,
        subgraph: this.subgraph,
      });
      this.state = { config, project, projectTrusted };
    } catch (error) {
      this.initializationFailure = { error };
      throw error;
    }
  }

  private selection(ctx: SessionContext): SessionSelection {
    if (this.initializationFailure) throw this.initializationFailure.error;
    if (!this.state) this.start(ctx);
    if (!this.state) throw new Error("Knowledge-graph runtime could not be initialized.");
    return this.state;
  }

  ensure(ctx: SessionContext): KnowledgeGraphRuntime {
    return this.opened ??= openGraph(this.selection(ctx));
  }

  /** Resolve a non-active target once, without changing the active graph. */
  private alternateGraph(ctx: SessionContext, graph: string | undefined): SessionSelection | undefined {
    const current = this.selection(ctx);
    if (graph === undefined || graph === current.config.subgraph) return undefined;
    if (current.config.subgraphPinned) {
      throw new KnowledgeSubgraphError("subgraph_pinned", "This session can only access its configured knowledge graph.");
    }
    const config = withSubgraph(current.config, graph);
    if (!subgraphExists(config)) {
      throw new KnowledgeSubgraphError("subgraph_not_found", "The requested graph does not exist.");
    }
    return { ...current, config };
  }

  /** Bind a synchronous read to one database without changing the session selection. */
  read<T>(ctx: SessionContext, graph: string | undefined, run: (retrieval: KnowledgeGraphRetrieval, graph: string) => T): T {
    const target = this.alternateGraph(ctx, graph);
    if (!target) {
      const current = this.ensure(ctx);
      return run(current.retrieval, current.config.subgraph);
    }

    // A targeted read must not create a store or run migrations against it.
    const { config } = target;
    const connection = new DatabaseSync(config.databasePath, { readOnly: true, timeout: 1_000 });
    try {
      if (getCurrentSchemaVersion(connection) !== MVP_MIGRATIONS.at(-1)?.version) {
        throw new KnowledgeGraphRetrievalError("storage_error", "The requested graph needs a compatible schema; open it normally before targeting it for reads.");
      }
      return run(new KnowledgeGraphRetrieval(connection, new KnowledgeGraphRepositories(connection)), config.subgraph);
    } finally {
      connection.close();
    }
  }

  /** An off-active write uses its own connection for the synchronous transaction. */
  write<T>(ctx: SessionContext, graph: string | undefined, run: (target: KnowledgeGraphRuntime) => T): T {
    const selection = this.alternateGraph(ctx, graph);
    if (!selection) return run(this.ensure(ctx));

    const target = openGraph(selection);
    try {
      return run(target);
    } finally {
      target.database.close();
    }
  }

  selectSubgraph(ctx: SessionContext, operation: "create" | "use", name: string): string {
    const current = this.selection(ctx);
    if (current.config.subgraphPinned) {
      throw new KnowledgeSubgraphError("subgraph_pinned", "This session is pinned to its configured knowledge graph.");
    }
    const config = withSubgraph(current.config, name);
    if (operation === "create") {
      try {
        reserveSubgraphDirectory(config);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") {
          throw new KnowledgeSubgraphError("subgraph_exists", "That subgraph name is already in use; the active graph was not changed.");
        }
        throw error;
      }
    } else if (config.subgraph === current.config.subgraph) {
      return config.subgraph;
    } else if (config.subgraph !== "global" && !subgraphExists(config)) {
      throw new KnowledgeSubgraphError("subgraph_not_found", "That subgraph does not exist; the active graph was not changed.");
    }

    const next = { ...current, config };
    const opened = openGraph(next);
    this.opened?.database.close();
    this.state = next;
    this.opened = opened;
    return config.subgraph;
  }

  close(): void {
    this.opened?.database.close();
    this.opened = undefined;
    this.state = undefined;
    this.initializationFailure = undefined;
  }

  status(ctx: SessionContext): KnowledgeGraphRuntimeStatus {
    const runtime = this.ensure(ctx);
    const entities = runtime.repositories.listEntities(runtime.project.scopeId);
    const claims = runtime.repositories.listClaims(runtime.project.scopeId);
    const workflowRecords = runtime.repositories.listProposals(runtime.project.scopeId);
    return {
      subgraph: runtime.config.subgraph,
      scopeId: runtime.project.scopeId,
      projectRoot: runtime.project.projectRoot,
      identityPath: runtime.project.identityPath,
      projectSource: runtime.project.source,
      projectTrusted: runtime.projectTrusted,
      databasePath: runtime.config.databasePath,
      rootDirectory: runtime.config.rootDirectory,
      storeOpen: runtime.database.isOpen,
      schemaVersion: runtime.database.getSchemaVersion(),
      warnings: runtime.config.warnings,
      entities: entities.length,
      claims: claims.length,
      workflowRecords: workflowRecords.length,
    };
  }
}

export function isDatabaseError(error: unknown): error is KnowledgeGraphDatabaseError {
  return error instanceof Error && error.name === "KnowledgeGraphDatabaseError";
}
