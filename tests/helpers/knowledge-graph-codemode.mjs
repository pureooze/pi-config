import { join } from "node:path";
import { pathToFileURL } from "node:url";
import installGraph from "../../packages/knowledge-graph/index.ts";

// Point this at the SDK entry point of a native-Codemode Pi install to keep the
// workspace's direct-call compatibility target pinned to the older version.
export const pi = await import(process.env.PI_CODEMODE_SDK
  ? pathToFileURL(process.env.PI_CODEMODE_SDK).href
  : "@earendil-works/pi-coding-agent");

export async function createKnowledgeSession(cwd, { mode, probe, graph = installGraph, extraTools = [] } = {}) {
  const agentDir = join(cwd, "agent");
  const settingsManager = pi.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true,
    extensionFactories: [graph, ...(probe ? [probe] : []), ...(mode ? [pi.createCodemodeExtension({ mode })] : [])],
  });
  await resourceLoader.reload();
  const modelRuntime = await pi.ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const model = modelRuntime.getModel("openai", "gpt-4o-mini");
  if (!model) throw new Error("Test model missing from Pi's model catalog");
  await modelRuntime.setRuntimeApiKey(model.provider, "offline-fixture");
  const { session } = await pi.createAgentSession({
    cwd, agentDir, resourceLoader, settingsManager, model, modelRuntime,
    sessionManager: pi.SessionManager.inMemory(cwd),
    tools: ["read", "knowledge_search", "knowledge_get", "knowledge_maintain", ...(mode ? ["codemode"] : []), ...extraTools],
  });
  await session.bindExtensions({});
  return session;
}

export function toolCall(name, args, id = name) {
  return { type: "toolCall", id, name, arguments: args };
}

export async function runOffline(session, prompt, respond) {
  const requests = [];
  const answers = [];
  session.agent.streamFunction = (model, context) => {
    const content = respond(requests.length, context);
    requests.push({ ...context, messages: [...context.messages] });
    const message = {
      role: "assistant", content, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    answers.push(message);
    return { async *[Symbol.asyncIterator]() {}, result: async () => message };
  };
  await session.prompt(prompt);
  return { requests, answers, results: session.messages.filter((message) => message.role === "toolResult") };
}

export async function disposeKnowledgeSession(session) {
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  session.dispose();
}

export function withKnowledgeStore(root, body) {
  const key = "PI_KNOWLEDGE_GRAPH_DIR";
  const old = process.env[key];
  process.env[key] = join(root, "store");
  return Promise.resolve().then(body).finally(() => {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  });
}

export const done = [{ type: "text", text: "Fixture complete." }];
export const textOf = (result) => result.content.map((block) => block.text).join("\n");
export function scriptJSON(result) {
  if (result.isError) throw new Error(textOf(result));
  const text = textOf(result);
  const jsonStart = text.indexOf("\n{");
  if (jsonStart === -1) throw new Error(`Codemode did not emit a JSON object: ${text}`);
  return JSON.parse(text.slice(jsonStart + 1));
}
