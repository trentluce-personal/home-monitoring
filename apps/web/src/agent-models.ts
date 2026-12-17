/**
 * DeepInfra-only model catalog for agent workspaces.
 *
 * The workspace OpenCode config (`GET /config/providers`) is the source of
 * truth. `FALLBACK_DEEPINFRA_MODELS` mirrors the configured set in the harness
 * config so the selector still works while a workspace is starting or the
 * provider endpoint is unavailable. Non-DeepInfra providers are never listed.
 */
export const DEEPINFRA_PROVIDER_ID = 'deepinfra';

export interface AgentModel {
  providerID: string;
  modelID: string;
  name: string;
}

export const DEFAULT_AGENT_MODEL: AgentModel = {
  providerID: DEEPINFRA_PROVIDER_ID,
  modelID: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
  name: 'DeepSeek V4.1 Flash',
};

export const FALLBACK_DEEPINFRA_MODELS: AgentModel[] = [
  DEFAULT_AGENT_MODEL,
  { providerID: DEEPINFRA_PROVIDER_ID, modelID: 'deepseek-ai/DeepSeek-V4-Flash-0731', name: 'DeepSeek V4 Flash' },
];

const KNOWN_MODEL_NAMES: Record<string, string> = {
  'deepinfra/deepseek-ai/deepseek-v4.1-flash-1017': 'DeepSeek V4.1 Flash',
  'deepinfra/deepseek-ai/deepseek-v4-flash-0731': 'DeepSeek V4 Flash',
};

export const MODEL_FAVORITES_KEY = 'home-monitoring-agent-model-favorites';
export const MODEL_SELECTION_PREFIX = 'home-monitoring-agent-model:';

export function normalizeProviderID(providerID: string): string {
  return providerID.trim().toLowerCase();
}

/** Drop a duplicated provider prefix and surrounding whitespace from a model id. */
export function canonicalModelID(providerID: string, modelID: string): string {
  const provider = normalizeProviderID(providerID);
  const trimmed = modelID.trim();
  if (provider && trimmed.toLowerCase().startsWith(`${provider}/`)) {
    return trimmed.slice(provider.length + 1);
  }
  return trimmed;
}

/**
 * Shape an agent model for the OpenCode prompt body. The prompt API expects the
 * relative `modelID`; sending the provider-prefixed form (for example
 * `deepinfra/deepseek-ai/...`) makes OpenCode fail with ProviderModelNotFound.
 */
export function toPromptModel(model: Pick<AgentModel, 'providerID' | 'modelID'>): { providerID: string; modelID: string } {
  return {
    providerID: normalizeProviderID(model.providerID),
    modelID: canonicalModelID(model.providerID, model.modelID),
  };
}

/** Stable, case-insensitive identity used only for comparison and dedupe. */
export function modelIdentity(model: Pick<AgentModel, 'providerID' | 'modelID'>): string {
  return `${normalizeProviderID(model.providerID)}/${canonicalModelID(model.providerID, model.modelID).toLowerCase()}`;
}

export function sameModel(
  a: Pick<AgentModel, 'providerID' | 'modelID'> | null | undefined,
  b: Pick<AgentModel, 'providerID' | 'modelID'> | null | undefined,
): boolean {
  return Boolean(a && b && modelIdentity(a) === modelIdentity(b));
}

export function modelKey(model: Pick<AgentModel, 'providerID' | 'modelID'>): string {
  return `${normalizeProviderID(model.providerID)}/${canonicalModelID(model.providerID, model.modelID)}`;
}

export function isDeepInfraModel(model: Pick<AgentModel, 'providerID'> | null | undefined): boolean {
  return Boolean(model && normalizeProviderID(model.providerID) === DEEPINFRA_PROVIDER_ID);
}

export function fallbackModelName(providerID: string, modelID: string): string {
  const known = KNOWN_MODEL_NAMES[modelIdentity({ providerID, modelID })];
  if (known) return known;
  const tail = canonicalModelID(providerID, modelID).split('/').filter(Boolean).pop() ?? modelID;
  const spaced = tail.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return spaced || modelID;
}

/** Accepts `{providerID, modelID}`, `{provider, id}` or a `provider/model` string. */
export function parseAgentModel(value: unknown): AgentModel | null {
  if (typeof value === 'string') {
    const slash = value.indexOf('/');
    if (slash <= 0 || slash === value.length - 1) return null;
    const providerID = value.slice(0, slash).trim();
    const modelID = canonicalModelID(providerID, value.slice(slash + 1));
    if (!providerID || !modelID) return null;
    return { providerID, modelID, name: fallbackModelName(providerID, modelID) };
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const providerID = typeof record.providerID === 'string'
    ? record.providerID.trim()
    : typeof record.provider === 'string' ? record.provider.trim() : '';
  const rawModelID = typeof record.modelID === 'string'
    ? record.modelID
    : typeof record.id === 'string' ? record.id : '';
  const modelID = canonicalModelID(providerID, rawModelID);
  if (!providerID || !modelID) return null;
  const name = typeof record.name === 'string' && record.name.trim()
    ? record.name.trim()
    : fallbackModelName(providerID, modelID);
  return { providerID, modelID, name };
}

function providerModels(provider: Record<string, unknown>): AgentModel[] {
  const providerID = normalizeProviderID(typeof provider.id === 'string' ? provider.id : '');
  if (providerID !== DEEPINFRA_PROVIDER_ID) return [];
  const source = provider.models;
  const models: AgentModel[] = [];
  if (Array.isArray(source)) {
    for (const value of source) {
      if (!value || typeof value !== 'object') continue;
      const record = value as Record<string, unknown>;
      const rawModelID = typeof record.modelID === 'string'
        ? record.modelID
        : typeof record.id === 'string' ? record.id : '';
      const modelID = canonicalModelID(providerID, rawModelID);
      if (!modelID) continue;
      const name = typeof record.name === 'string' && record.name.trim()
        ? record.name.trim()
        : fallbackModelName(providerID, modelID);
      models.push({ providerID, modelID, name });
    }
    return models;
  }
  if (!source || typeof source !== 'object') return models;
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    const rawModelID = typeof record.modelID === 'string'
      ? record.modelID
      : typeof record.id === 'string' ? record.id : key;
    const modelID = canonicalModelID(providerID, rawModelID);
    if (!modelID) continue;
    const name = typeof record.name === 'string' && record.name.trim()
      ? record.name.trim()
      : fallbackModelName(providerID, modelID);
    models.push({ providerID, modelID, name });
  }
  return models;
}

/**
 * Extract the DeepInfra models from an OpenCode `GET /config/providers`
 * payload. Returns `[]` when the payload has no DeepInfra provider so callers
 * can fall back to the configured list.
 */
export function deepInfraModelsFromProviders(payload: unknown): AgentModel[] {
  if (!payload || typeof payload !== 'object') return [];
  const providers = (payload as { providers?: unknown }).providers;
  if (!Array.isArray(providers)) return [];
  const seen = new Map<string, AgentModel>();
  for (const provider of providers) {
    if (!provider || typeof provider !== 'object') continue;
    for (const model of providerModels(provider as Record<string, unknown>)) {
      const key = modelKey(model);
      if (!seen.has(key)) seen.set(key, model);
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || modelKey(a).localeCompare(modelKey(b)));
}

export function findModel(models: AgentModel[], key: string | null | undefined): AgentModel | undefined {
  if (!key) return undefined;
  const target = parseAgentModel(key);
  if (!target) return undefined;
  const identity = modelIdentity(target);
  return models.find(model => modelIdentity(model) === identity);
}

export function ensureModel(models: AgentModel[], model: AgentModel | null | undefined): AgentModel[] {
  if (!model || findModel(models, modelKey(model))) return models;
  return [...models, model].sort((a, b) => a.name.localeCompare(b.name) || modelKey(a).localeCompare(modelKey(b)));
}

export function resolveDefaultModel(models: AgentModel[]): AgentModel {
  return findModel(models, modelKey(DEFAULT_AGENT_MODEL)) ?? models[0] ?? DEFAULT_AGENT_MODEL;
}

export function orderedModels(models: AgentModel[], favorites: ReadonlySet<string>): AgentModel[] {
  return [...models].sort((a, b) => {
    const aFav = favorites.has(modelKey(a));
    const bFav = favorites.has(modelKey(b));
    if (aFav !== bFav) return aFav ? -1 : 1;
    return a.name.localeCompare(b.name) || modelKey(a).localeCompare(modelKey(b));
  });
}

export function matchesModelQuery(model: AgentModel, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [model.name, model.providerID, model.modelID, modelKey(model)]
    .some(value => value.toLowerCase().includes(needle));
}

export function readModelFavorites(storage: Pick<Storage, 'getItem'> | null | undefined): Set<string> {
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(MODEL_FAVORITES_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((value): value is string => typeof value === 'string' && value.includes('/')));
  } catch {
    return new Set();
  }
}

export function writeModelFavorites(storage: Pick<Storage, 'setItem'> | null | undefined, favorites: ReadonlySet<string>): void {
  if (!storage) return;
  try {
    storage.setItem(MODEL_FAVORITES_KEY, JSON.stringify([...favorites].sort()));
  } catch {
    /* Storage can be unavailable in private or embedded contexts. */
  }
}

export function modelSelectionKey(workspaceId: string | null | undefined): string {
  return `${MODEL_SELECTION_PREFIX}${workspaceId || 'draft'}`;
}

export function readModelSelection(storage: Pick<Storage, 'getItem'> | null | undefined, workspaceId: string | null | undefined): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(modelSelectionKey(workspaceId));
  } catch {
    return null;
  }
}

export function writeModelSelection(storage: Pick<Storage, 'setItem'> | null | undefined, workspaceId: string | null | undefined, key: string): void {
  if (!storage) return;
  try {
    storage.setItem(modelSelectionKey(workspaceId), key);
  } catch {
    /* Ignore storage failures; the in-memory selection still applies. */
  }
}
