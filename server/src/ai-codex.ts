import type { Api, Model, Provider } from "@earendil-works/pi-ai";

// Match the Codex CLI model-list protocol. This is not the public API /v1/models.
const MODELS_URL = "https://chatgpt.com/backend-api/codex/models?client_version=0.177.3";
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/;
type CodexModel = Model<Api>;
type Catalog = {
  models: readonly CodexModel[];
  source: "account" | "cached" | "bundled";
};

async function fetchModels(access: string, accountId: string, signal: AbortSignal,
  bundled: readonly CodexModel[]) {
  const response = await fetch(MODELS_URL, {
    redirect: "error", signal,
    headers: {
      accept: "application/json", authorization: `Bearer ${access}`,
      "chatgpt-account-id": accountId, originator: "pi",
    },
  });
  if (!response.ok) throw new Error("Codex catalog unavailable");
  const data = await response.json() as { models?: unknown[] };
  if (!Array.isArray(data.models)) throw new Error("Invalid Codex catalog");
  const entries = new Map<string, { model: CodexModel; priority: number }>();
  for (const item of data.models) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const id = row.slug;
    if (typeof id !== "string" || !MODEL_ID.test(id) || entries.has(id) ||
        row.visibility !== "list" || row.show_in_picker === false) continue;
    // Only the model identity and capabilities come from discovery. Transport,
    // provider, headers and URL stay under the bundled adapter's control.
    const model = bundled.find((entry) => entry.id === id) ?? newModel(bundled, id);
    const name = typeof row.display_name === "string" && row.display_name.trim()
      ? row.display_name.trim().slice(0, 120) : model.name;
    const window = row.context_window;
    entries.set(id, {
      priority: typeof row.priority === "number" ? row.priority : Infinity,
      model: {
        ...model, name,
        ...(typeof window === "number" && Number.isInteger(window) &&
          window >= 4096 && window <= 2_000_000 ? { contextWindow: window } : {}),
        ...(Array.isArray(row.input_modalities)
          ? { input: row.input_modalities.includes("image") ? ["text", "image"] : ["text"] }
          : {}),
      },
    });
  }
  if (!entries.size) throw new Error("Empty Codex catalog");
  return [...entries.values()].sort((a, b) => a.priority - b.priority).map(({ model }) => model);
}

function newModel(bundled: readonly CodexModel[], id: string): CodexModel {
  const template = bundled.find((model) => model.id === "gpt-6.2-sol") ?? bundled[0];
  return {
    ...template, id, name: id,
    // Unknown subscription models do not inherit another model's pricing.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

/** Per YAWS instance. Never cache credentials or share lists between logins. */
export class CodexCatalog {
  private cache?: { account: string; models: CodexModel[]; expires: number };
  private pending?: { account: string; promise: Promise<Catalog> };
  private readonly bundled: readonly CodexModel[];
  private known: readonly CodexModel[];
  readonly provider: Provider;

  constructor(provider: Provider, private savedIds: () => string[]) {
    this.bundled = provider.getModels();
    this.known = this.withSaved([]);
    this.provider = { ...provider, getModels: () => this.known };
  }

  // Saved profiles must still validate after restart or a pi-ai catalog change.
  // Never expose retired entries as new choices in the picker.
  private withSaved(live: CodexModel[]) {
    const models = new Map(this.bundled.map((model) => [model.id, model]));
    for (const model of live) models.set(model.id, model);
    for (const id of this.savedIds()) {
      if (MODEL_ID.test(id) && !models.has(id)) models.set(id, newModel(this.bundled, id));
    }
    return [...models.values()];
  }

  clear() {
    this.cache = this.pending = undefined;
    this.known = this.withSaved([]);
  }

  async list(account: string, force: boolean,
    getAccess: (signal: AbortSignal) => Promise<string | undefined>): Promise<Catalog> {
    if ((this.cache && this.cache.account !== account) ||
        (this.pending && this.pending.account !== account)) this.clear();
    if (this.pending) return this.pending.promise;
    if (!force && this.cache && this.cache.expires > Date.now())
      return { source: "account", models: this.cache.models };
    const signal = AbortSignal.timeout(8000);
    const promise = getAccess(signal).then(async (access): Promise<Catalog> => {
      if (!access) throw new Error("No Codex authorization");
      const models = await fetchModels(access, account, signal, this.bundled);
      // A login or logout may have completed while the request was in flight.
      if (this.pending?.promise !== promise) throw new Error("Codex account changed");
      this.known = this.withSaved(models);
      this.cache = { account, models, expires: Date.now() + 300_000 };
      return { source: "account", models };
    }).catch((): Catalog => this.cache?.account === account
      ? { source: "cached", models: this.cache.models }
      : { source: "bundled", models: this.bundled });
    this.pending = { account, promise };
    try { return await promise; }
    finally { if (this.pending?.promise === promise) this.pending = undefined; }
  }
}
