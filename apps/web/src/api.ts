import type { ModelInput, StoredModel, NamedModel, ModelSummary, ReferenceCatalogModel, Project, Tag, TagColor, Task, TaskInput, ValidationResult, ExportFormat, ModelExport, ModelApplyPreview, ModelApplyResult } from './types';

export interface AppStatus {
  ok: boolean;
  store: 'neo4j' | 'sqlite';
  graph: 'connected' | 'disconnected' | 'not-applicable';
  publicAccess?: boolean;
  environment?: string;
  centralSessions?: boolean;
}

export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly validation?: ValidationResult) { super(message); }
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the local server. Check that it is running, then try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.error || `The server could not complete this request (${response.status}). Please try again.`, response.status, data?.validation);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

export const api = {
  status: () => request<AppStatus>('/status'),
  modelNodeDefinitions: () => request<{ models: ReferenceCatalogModel[] }>('/model-catalog'),
  validateModel: (modelId: string, model: ModelInput, excludeDrafts: boolean) => request<ValidationResult>('/model-validation', 'POST', { modelId, model, excludeDrafts }),
  exportModel: (modelId: string, model: ModelInput, excludeDrafts: boolean, format: ExportFormat, acknowledgeGraphTypeReplacement: boolean) => request<ModelExport>('/model-export', 'POST', { modelId, model, excludeDrafts, format, ...(acknowledgeGraphTypeReplacement ? { acknowledgeGraphTypeReplacement: true } : {}) }),
  previewModelApply: (modelId: string, model: ModelInput, excludeDrafts: boolean) => request<ModelApplyPreview>('/model-apply', 'POST', { modelId, model, excludeDrafts, mode: 'preview' }),
  applyModelSchema: (modelId: string, model: ModelInput, excludeDrafts: boolean) => request<ModelApplyResult>('/model-apply', 'POST', { modelId, model, excludeDrafts, mode: 'apply' }),
  models: () => request<{ models: ModelSummary[] }>('/models'),
  deleteModel: (id: string, expectedRevision: number) => request<void>(`/models/${encodeURIComponent(id)}`, 'DELETE', { expectedRevision }),
  namedModel: (id: string) => request<NamedModel>(`/models/${encodeURIComponent(id)}`),
  createModel: (name: string, model: ModelInput) => request<NamedModel>('/models', 'POST', { name, model }),
  updateModel: (id: string, expectedRevision: number, name: string, model: ModelInput) => request<NamedModel>(`/models/${encodeURIComponent(id)}`, 'PUT', { expectedRevision, name, model }),
  model: () => request<{ model: StoredModel }>('/model'),
  saveModel: (expectedRevision: number, model: ModelInput) => request<{ model: StoredModel }>('/model', 'PUT', { expectedRevision, model }),
  projects: () => request<{ projects: Project[] }>('/projects'),
  tags: () => request<{ tags: Tag[] }>('/tags'),
  saveTag: (name: string, color: TagColor, id?: string) => request<{ tag: Tag }>(id ? `/tags/${id}` : '/tags', id ? 'PATCH' : 'POST', { name, color }),
  deleteTag: (id: string) => request<void>(`/tags/${id}`, 'DELETE'),
  tasks: () => request<{ tasks: Task[] }>('/tasks'),
  saveProject: (name: string, id?: string) => request<{ project: Project }>(id ? `/projects/${id}` : '/projects', id ? 'PATCH' : 'POST', { name }),
  deleteProject: (id: string) => request<void>(`/projects/${id}`, 'DELETE'),
  saveTask: (task: TaskInput, id?: string) => request<{ task: Task }>(id ? `/tasks/${id}` : '/tasks', id ? 'PATCH' : 'POST', task),
  updateTask: (id: string, input: Partial<TaskInput>) => request<{ task: Task }>(`/tasks/${id}`, 'PATCH', input),
  moveTask: (id: string, status: Task['status']) => request<{ task: Task }>(`/tasks/${id}`, 'PATCH', { status }),
  deleteTask: (id: string) => request<void>(`/tasks/${id}`, 'DELETE'),
};
