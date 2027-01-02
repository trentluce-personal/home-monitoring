import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Copy,
  FileText,
  LoaderCircle,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  Wrench,
} from 'lucide-react';
import { Icon } from './Icon';
import { PanelResizeHandle, useMediaQuery, useResizablePanel } from './useResizablePanel';
import {
  HarnessApiError,
  harnessApi,
  type AgentBundle,
  type ConfigBundle,
  type ConfigDecision,
  type ConfigFile,
  type ConfigMode,
  type ConfigPermission,
  type ConfigSettings,
  type InstructionFile,
  type McpServerBundle,
  type McpServerType,
  type Model,
  type Provider,
  type ProviderCatalogEntry,
  type SkillBundle,
  type WorkflowFile,
} from '../harness-api';
import './HarnessWorkspace.css';

type SectionKey = 'agents' | 'skills' | 'workflows' | 'instructions' | 'models' | 'providers' | 'mcp' | 'settings' | 'files';
type FolderKey = 'agents' | 'skills' | 'workflows' | 'models' | 'providers' | 'mcp';
type PaneMode = 'section' | 'item';

interface PermissionLike {
  tool: string;
  pattern?: string;
  decision: ConfigDecision;
  order: number;
}

interface CatalogModelOption {
  modelKey: string;
  provider: string;
  providerName: string;
  modelId: string;
  displayName: string;
}

function catalogModelOptions(catalog: ProviderCatalogEntry[], disabledProviders: string[]): CatalogModelOption[] {
  const disabled = new Set(disabledProviders.map(name => name.trim().toLowerCase()).filter(Boolean));
  const seen = new Map<string, CatalogModelOption>();
  for (const provider of catalog) {
    if (!provider || typeof provider !== 'object') continue;
    const providerId = typeof provider.id === 'string' ? provider.id.trim().toLowerCase() : '';
    if (!providerId) continue;
    const providerName = typeof provider.name === 'string' && provider.name.trim() ? provider.name.trim() : providerId;
    const rawModels: unknown = provider.models;
    const entries: Array<[string, unknown]> = Array.isArray(rawModels)
      ? rawModels.map((value, index) => [String(index), value])
      : rawModels && typeof rawModels === 'object'
        ? Object.entries(rawModels as Record<string, unknown>)
        : [];
    for (const [key, value] of entries) {
      if (!value || typeof value !== 'object') continue;
      const record = value as Record<string, unknown>;
      const rawProvider = typeof record.providerID === 'string' && record.providerID.trim()
        ? record.providerID.trim().toLowerCase()
        : providerId;
      if (disabled.has(providerId) || disabled.has(rawProvider)) continue;
      const rawModelId = typeof record.modelID === 'string' && record.modelID.trim()
        ? record.modelID.trim()
        : typeof record.id === 'string' && record.id.trim()
          ? record.id.trim()
          : key;
      if (!rawModelId) continue;
      const modelKey = `${rawProvider}/${rawModelId}`;
      if (seen.has(modelKey)) continue;
      const displayName = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : rawModelId;
      seen.set(modelKey, { modelKey, provider: rawProvider, providerName, modelId: rawModelId, displayName });
    }
  }
  return [...seen.values()];
}

function ensureProviderNode(draft: ConfigBundle, provider: string, displayName: string): string {
  const existing = draft.providers.find(item => item.name.toLowerCase() === provider.toLowerCase());
  if (existing) return existing.name;
  draft.providers.push({ id: '', name: provider, displayName: displayName || provider, createdAt: '', updatedAt: '' });
  return provider;
}

function catalogModelDraft(option: CatalogModelOption, provider: string) {
  return {
    id: '',
    modelKey: option.modelKey,
    provider,
    modelId: option.modelId,
    displayName: option.displayName,
    createdAt: '',
    updatedAt: '',
  };
}

function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

function numberValue(value: string) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
}

function deriveWorkflowTitle(body: string, nameKey: string) {
  const match = /^#\s+(.+?)\s*$/m.exec(body);
  return match ? match[1]!.trim() : nameKey;
}

const kebabNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function normalizeNameKey(value: string) {
  return value
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function nameValidationError(nameKey: string): string {
  if (!nameKey.trim()) return 'Name required.';
  if (!kebabNamePattern.test(nameKey)) return 'Name must be lowercase letters, digits, or dashes.';
  return '';
}

function bundleValidationError(bundle: ConfigBundle): string {
  for (const agent of bundle.agents) {
    if (agent.builtin) continue;
    const nameError = nameValidationError(agent.nameKey);
    if (nameError) return nameError;
    if (agent.id === '' && !agent.description.trim()) return 'Agent description required.';
    if (agent.id === '' && !agent.mode) return 'Agent mode required.';
    if (agent.id === '' && !agent.body.trim()) return 'Agent body required.';
  }
  for (const skill of bundle.skills) {
    const nameError = nameValidationError(skill.nameKey);
    if (nameError) return nameError;
    if (skill.id === '' && !skill.description.trim()) return 'Skill description required.';
    if (skill.id === '' && !skill.body.trim()) return 'Skill body required.';
  }
  for (const workflow of bundle.workflows) {
    if (!workflow.nameKey.trim()) return 'Workflow name key required.';
    if (workflow.id === '' && !workflow.body.trim()) return 'Workflow body required.';
  }
  for (const instruction of bundle.instructions) {
    if (!instruction.nameKey.trim()) return 'Instruction name key required.';
    if (instruction.id === '' && !instruction.body.trim()) return 'Instruction body required.';
  }
  for (const model of bundle.models) {
    if (!model.modelKey.trim()) return 'Model key required.';
    if (!model.provider.trim()) return 'Model provider required.';
    if (!model.modelId.trim()) return 'Model id required.';
    if (!model.displayName.trim()) return 'Model display name required.';
  }
  for (const provider of bundle.providers) {
    if (!provider.name.trim()) return 'Provider name required.';
    if (!provider.displayName.trim()) return 'Provider display name required.';
  }
  for (const server of bundle.mcpServers) {
    const nameError = nameValidationError(server.nameKey);
    if (nameError) return nameError;
    if (server.type === 'remote' && !(server.url ?? '').trim()) return 'MCP URL required.';
    if (server.type === 'local') {
      const command = server.command ?? [];
      if (command.length === 0 || command.some(part => !part.trim())) return 'MCP command required.';
    }
  }
  return '';
}

const harnessMarkdownComponents: Components = {
  a: ({ node, children, ...props }) => {
    void node;
    return <a {...props} target="_blank" rel="noreferrer">{children}</a>;
  },
  code: ({ node, className, children, ...props }) => {
    void node;
    const block = typeof className === 'string' && className.startsWith('language-');
    return block ? <code className={className} {...props}>{children}</code> : <code className="harness-inline-code" {...props}>{children}</code>;
  },
};

function BodyField({ id, ariaLabel, value, rows, onChange }: {
  id: string;
  ariaLabel: string;
  value: string;
  rows: number;
  onChange: (value: string) => void;
}) {
  const [mode, setMode] = useState<'editor' | 'preview'>('preview');
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const lineCount = value.split('\n').length;
  const editorHeight = `${rows * 17.6 + 26}px`;

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  async function copyMarkdown() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      // Ignore clipboard failures; the draft body is unchanged.
    }
  }

  return (
    <div className="harness-field harness-body-field">
      <div className="harness-body-head">
        <label htmlFor={id}>Body</label>
        <div className="harness-body-actions">
          <button
            type="button"
            className={`icon-button harness-copy-body${copied ? ' is-copied' : ''}`}
            aria-label={copied ? 'Copied' : 'Copy markdown'}
            title="Copy"
            onClick={() => { void copyMarkdown(); }}
          >
            <Icon icon={copied ? Check : Copy} />
          </button>
          <div className="harness-body-toggle" role="group" aria-label="Body mode">
            <button type="button" aria-pressed={mode === 'preview'} onClick={() => setMode('preview')}>Preview</button>
            <button type="button" aria-pressed={mode === 'editor'} onClick={() => setMode('editor')}>Text Editor</button>
          </div>
        </div>
      </div>
      {mode === 'editor' ? (
        <div className="harness-code-wrap">
          <div className="harness-line-gutter" aria-hidden="true" ref={gutterRef}>
            {Array.from({ length: lineCount }, (_, index) => <span key={index}>{index + 1}</span>)}
          </div>
          <textarea
            id={id}
            aria-label={ariaLabel}
            className="harness-code harness-codeblock"
            rows={rows}
            value={value}
            onChange={event => onChange(event.target.value)}
            onScroll={event => {
              if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop;
            }}
          />
        </div>
      ) : (
        <div className="harness-markdown" style={{ minHeight: editorHeight, maxHeight: editorHeight }} role="region" aria-label={`${ariaLabel} preview`}>
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={harnessMarkdownComponents}>{value}</ReactMarkdown>
        </div>
      )}
    </div>
  );
}

function PermissionEditor({ rows, prefix, onPatch, onAdd, onRemove }: {
  rows: PermissionLike[];
  prefix: string;
  onPatch: (index: number, patch: Partial<PermissionLike>) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
}) {
  return <>
    <div className="harness-rows">
      {rows.length === 0 && <p className="harness-empty">No permissions.</p>}
      {rows.map((row, index) => (
        <div className="harness-row harness-permission-row" key={`${prefix}-${index}`}>
          <div className="harness-field">
            <label htmlFor={`${prefix}-tool-${index}`}>Tool</label>
            <input
              id={`${prefix}-tool-${index}`}
              aria-label={`Permission ${index + 1} tool`}
              value={row.tool}
              onChange={event => onPatch(index, { tool: event.target.value })}
            />
          </div>
          <div className="harness-field">
            <label htmlFor={`${prefix}-pattern-${index}`}>Pattern</label>
            <input
              id={`${prefix}-pattern-${index}`}
              aria-label={`Permission ${index + 1} pattern`}
              value={row.pattern ?? ''}
              onChange={event => onPatch(index, { pattern: event.target.value || undefined })}
            />
          </div>
          <div className="harness-field">
            <label htmlFor={`${prefix}-decision-${index}`}>Decision</label>
            <select
              id={`${prefix}-decision-${index}`}
              aria-label={`Permission ${index + 1} decision`}
              value={row.decision}
              onChange={event => onPatch(index, { decision: event.target.value as ConfigDecision })}
            >
              <option value="allow">allow</option>
              <option value="deny">deny</option>
              <option value="ask">ask</option>
            </select>
          </div>
          <div className="harness-field">
            <label htmlFor={`${prefix}-order-${index}`}>Order</label>
            <input
              id={`${prefix}-order-${index}`}
              aria-label={`Permission ${index + 1} order`}
              type="number"
              min={0}
              value={row.order}
              onChange={event => onPatch(index, { order: numberValue(event.target.value) })}
            />
          </div>
          <button
            className="icon-button harness-row-remove"
            type="button"
            aria-label={`Remove permission ${index + 1}`}
            title="Remove"
            onClick={() => onRemove(index)}
          >
            <Icon icon={Trash2} />
          </button>
        </div>
      ))}
    </div>
    <button className="button secondary harness-add" type="button" onClick={onAdd}><Icon icon={Plus} /> Add permission</button>
  </>;
}

export function HarnessWorkspace() {
  const [bundle, setBundle] = useState<ConfigBundle | null>(null);
  const [baseline, setBaseline] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ message: string; status: number } | null>(null);
  const [section, setSection] = useState<SectionKey>('agents');
  const [pane, setPane] = useState<PaneMode>('item');
  const [expanded, setExpanded] = useState<Record<FolderKey, boolean>>({
    agents: true,
    skills: true,
    workflows: true,
    models: true,
    providers: true,
    mcp: true,
  });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [notice, setNotice] = useState('');

  const [selectedAgentKey, setSelectedAgentKey] = useState('');
  const [selectedSkillKey, setSelectedSkillKey] = useState('');
  const [selectedWorkflowKey, setSelectedWorkflowKey] = useState('');
  const [selectedInstructionKey, setSelectedInstructionKey] = useState('');
  const [selectedModelKey, setSelectedModelKey] = useState('');
  const [selectedProviderName, setSelectedProviderName] = useState('');
  const [selectedMcpKey, setSelectedMcpKey] = useState('');

  const [files, setFiles] = useState<ConfigFile[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesLoaded, setFilesLoaded] = useState(false);
  const [filesError, setFilesError] = useState('');
  const [selectedFilePath, setSelectedFilePath] = useState('');
  const [catalog, setCatalog] = useState<ProviderCatalogEntry[]>([]);
  const narrow = useMediaQuery('(max-width: 800px)');
  const treePanel = useResizablePanel({
    id: 'harness-tree',
    label: 'tree',
    defaultSize: Math.round(232 * 1.2),
    minSize: 200,
    maxSize: 480,
    side: 'left',
    enabled: !narrow,
  });

  const syncSelections = useCallback((next: ConfigBundle) => {
    setSelectedAgentKey(current => next.agents.some(item => item.nameKey === current) ? current : next.agents[0]?.nameKey ?? '');
    setSelectedSkillKey(current => next.skills.some(item => item.nameKey === current) ? current : next.skills[0]?.nameKey ?? '');
    setSelectedWorkflowKey(current => next.workflows.some(item => item.nameKey === current) ? current : next.workflows[0]?.nameKey ?? '');
    setSelectedInstructionKey(current => next.instructions.some(item => item.nameKey === current) ? current : next.instructions[0]?.nameKey ?? '');
    setSelectedModelKey(current => next.models.some(item => item.modelKey === current) ? current : next.models[0]?.modelKey ?? '');
    setSelectedProviderName(current => next.providers.some(item => item.name === current) ? current : next.providers[0]?.name ?? '');
    setSelectedMcpKey(current => next.mcpServers.some(item => item.nameKey === current) ? current : next.mcpServers[0]?.nameKey ?? '');
  }, []);

  const loadCatalog = useCallback(async () => {
    try {
      const result = await harnessApi.providerModels();
      setCatalog(Array.isArray(result?.providers) ? result.providers : []);
    } catch {
      setCatalog([]);
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [next] = await Promise.all([harnessApi.getConfig(), loadCatalog()]);
      setBundle(next);
      setBaseline(JSON.stringify(next));
      syncSelections(next);
    } catch (cause) {
      setLoadError({
        message: message(cause, 'Could not load config.'),
        status: cause instanceof HarnessApiError ? cause.status : 0,
      });
    } finally {
      setLoading(false);
    }
  }, [syncSelections, loadCatalog]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadFiles = useCallback(async (silent = false) => {
    if (!silent) setFilesLoading(true);
    setFilesError('');
    try {
      const result = await harnessApi.assembled();
      setFiles(result.files);
      setSelectedFilePath(current => result.files.some(file => file.path === current) ? current : result.files[0]?.path ?? '');
    } catch (cause) {
      setFilesError(message(cause, 'Could not load assembled files.'));
    } finally {
      if (!silent) setFilesLoading(false);
    }
  }, []);

  useEffect(() => {
    if (section === 'files' && !filesLoaded) {
      setFilesLoaded(true);
      void loadFiles();
    }
  }, [section, filesLoaded, loadFiles]);

  function patchBundle(mutate: (draft: ConfigBundle) => void) {
    setBundle(current => {
      if (!current) return current;
      const next = structuredClone(current);
      mutate(next);
      return next;
    });
    setNotice('');
    setSaveError('');
  }

  const dirty = Boolean(bundle) && JSON.stringify(bundle) !== baseline;
  const validationError = bundle ? bundleValidationError(bundle) : '';

  async function save() {
    if (!bundle || saving || !dirty || validationError) return;
    setSaving(true);
    setSaveError('');
    setNotice('');
    try {
      await harnessApi.saveConfig(bundle, { replace: true });
      const fresh = await harnessApi.getConfig();
      setBundle(fresh);
      setBaseline(JSON.stringify(fresh));
      syncSelections(fresh);
      setNotice('Saved.');
      if (filesLoaded) await loadFiles(true);
    } catch (cause) {
      setSaveError(message(cause, 'Could not save config.'));
    } finally {
      setSaving(false);
    }
  }

  const agents = bundle?.agents ?? [];
  const skills = bundle?.skills ?? [];
  const workflows = bundle?.workflows ?? [];
  const instructions = bundle?.instructions ?? [];
  const models = bundle?.models ?? [];
  const providers = bundle?.providers ?? [];
  const mcpServers = bundle?.mcpServers ?? [];
  const settings = bundle?.settings ?? null;
  const catalogOptions = catalogModelOptions(catalog, settings?.disabledProviders ?? []);
  const configuredModelKeys = new Set(models.map(model => model.modelKey));
  const catalogGroups = (() => {
    const groups = new Map<string, { provider: string; providerName: string; options: CatalogModelOption[] }>();
    for (const option of catalogOptions) {
      if (configuredModelKeys.has(option.modelKey)) continue;
      let group = groups.get(option.provider);
      if (!group) {
        group = { provider: option.provider, providerName: option.providerName, options: [] };
        groups.set(option.provider, group);
      }
      group.options.push(option);
    }
    const result = [...groups.values()].sort((a, b) =>
      a.providerName.localeCompare(b.providerName) || a.provider.localeCompare(b.provider));
    for (const group of result) {
      group.options.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.modelKey.localeCompare(b.modelKey));
    }
    return result;
  })();

  const selectedAgent = agents.find(item => item.nameKey === selectedAgentKey) ?? agents[0] ?? null;
  const selectedSkill = skills.find(item => item.nameKey === selectedSkillKey) ?? skills[0] ?? null;
  const selectedWorkflow = workflows.find(item => item.nameKey === selectedWorkflowKey) ?? workflows[0] ?? null;
  const selectedInstruction = instructions.find(item => item.nameKey === selectedInstructionKey) ?? instructions[0] ?? null;
  const selectedModel = models.find(item => item.modelKey === selectedModelKey) ?? models[0] ?? null;
  const selectedProvider = providers.find(item => item.name === selectedProviderName) ?? providers[0] ?? null;
  const selectedMcp = mcpServers.find(item => item.nameKey === selectedMcpKey) ?? mcpServers[0] ?? null;
  const selectedFile = files.find(item => item.path === selectedFilePath) ?? files[0] ?? null;

  function updateAgent(nameKey: string, mutate: (agent: AgentBundle) => void) {
    patchBundle(draft => {
      const agent = draft.agents.find(item => item.nameKey === nameKey);
      if (agent) mutate(agent);
    });
  }

  function updateSkill(nameKey: string, mutate: (skill: SkillBundle) => void) {
    patchBundle(draft => {
      const skill = draft.skills.find(item => item.nameKey === nameKey);
      if (skill) mutate(skill);
    });
  }

  function updateWorkflow(nameKey: string, mutate: (workflow: WorkflowFile) => void) {
    patchBundle(draft => {
      const workflow = draft.workflows.find(item => item.nameKey === nameKey);
      if (workflow) mutate(workflow);
    });
  }

  function updateInstruction(nameKey: string, mutate: (instruction: InstructionFile) => void) {
    patchBundle(draft => {
      const instruction = draft.instructions.find(item => item.nameKey === nameKey);
      if (instruction) mutate(instruction);
    });
  }

  function updateMcp(nameKey: string, mutate: (server: McpServerBundle) => void) {
    patchBundle(draft => {
      const server = draft.mcpServers.find(item => item.nameKey === nameKey);
      if (server) mutate(server);
    });
  }

  function renderCatalogGroups() {
    return catalogGroups.map(group => (
      <optgroup key={group.provider} label={group.providerName}>
        {group.options.map(option => (
          <option key={option.modelKey} value={option.modelKey}>{option.displayName}</option>
        ))}
      </optgroup>
    ));
  }

  function changeAgentModel(agentKey: string, key: string) {
    if (!key) {
      updateAgent(agentKey, item => { item.modelKey = null; });
      return;
    }
    const option = catalogOptions.find(item => item.modelKey === key);
    if (option && !configuredModelKeys.has(key)) {
      patchBundle(draft => {
        const provider = ensureProviderNode(draft, option.provider, option.providerName);
        draft.models.push(catalogModelDraft(option, provider));
        const agent = draft.agents.find(item => item.nameKey === agentKey);
        if (agent) agent.modelKey = option.modelKey;
      });
      return;
    }
    updateAgent(agentKey, item => { item.modelKey = key; });
  }

  function changeDefaultModel(key: string) {
    if (!key) {
      patchBundle(draft => { draft.settings.defaultModelKey = null; });
      return;
    }
    const option = catalogOptions.find(item => item.modelKey === key);
    if (option && !configuredModelKeys.has(key)) {
      patchBundle(draft => {
        const provider = ensureProviderNode(draft, option.provider, option.providerName);
        draft.models.push(catalogModelDraft(option, provider));
        draft.settings.defaultModelKey = option.modelKey;
      });
      return;
    }
    patchBundle(draft => { draft.settings.defaultModelKey = key; });
  }

  function applyCatalogToNewModel(option: CatalogModelOption, previousKey: string) {
    patchBundle(draft => {
      const model = draft.models.find(item => item.id === '' && item.modelKey === previousKey);
      if (!model) return;
      const provider = ensureProviderNode(draft, option.provider, option.providerName);
      model.modelKey = option.modelKey;
      model.provider = provider;
      model.modelId = option.modelId;
      model.displayName = option.displayName;
    });
    setSelectedModelKey(option.modelKey);
  }

  function addAgent() {
    setSection('agents');
    setPane('item');
    const draft = agents.find(item => item.id === '');
    if (draft) { setSelectedAgentKey(draft.nameKey); return; }
    patchBundle(next => {
      next.agents.push({
        id: '', name: '', nameKey: '', description: '', mode: 'primary', body: '', builtin: false,
        modelKey: null, permissions: [], skillLinks: [], createdAt: '', updatedAt: '',
      });
    });
    setSelectedAgentKey('');
  }

  function removeAgent(agent: AgentBundle) {
    const index = agents.indexOf(agent);
    if (index < 0) return;
    const next = agents[index + 1] ?? agents[index - 1] ?? null;
    patchBundle(draft => {
      const [removed] = draft.agents.splice(index, 1);
      if (removed && draft.settings.defaultAgentKey === removed.nameKey) draft.settings.defaultAgentKey = null;
    });
    setSelectedAgentKey(next?.nameKey ?? '');
  }

  function addSkill() {
    setSection('skills');
    setPane('item');
    const draft = skills.find(item => item.id === '');
    if (draft) { setSelectedSkillKey(draft.nameKey); return; }
    patchBundle(next => {
      next.skills.push({ id: '', nameKey: '', name: '', description: '', body: '', resources: [], createdAt: '', updatedAt: '' });
    });
    setSelectedSkillKey('');
  }

  function removeSkill(skill: SkillBundle) {
    const index = skills.indexOf(skill);
    if (index < 0) return;
    const next = skills[index + 1] ?? skills[index - 1] ?? null;
    patchBundle(draft => {
      const [removed] = draft.skills.splice(index, 1);
      if (!removed) return;
      const key = removed.nameKey;
      for (const agent of draft.agents) {
        agent.skillLinks = agent.skillLinks.filter(link => link.skillKey !== key);
        agent.permissions = agent.permissions.filter(permission => !(permission.tool === 'skill' && permission.pattern === key));
      }
    });
    setSelectedSkillKey(next?.nameKey ?? '');
  }

  function addWorkflow() {
    setSection('workflows');
    setPane('item');
    const draft = workflows.find(item => item.id === '');
    if (draft) { setSelectedWorkflowKey(draft.nameKey); return; }
    patchBundle(next => {
      next.workflows.push({ id: '', nameKey: '', title: '', body: '', createdAt: '', updatedAt: '' });
    });
    setSelectedWorkflowKey('');
  }

  function removeWorkflow(workflow: WorkflowFile) {
    const index = workflows.indexOf(workflow);
    if (index < 0) return;
    const next = workflows[index + 1] ?? workflows[index - 1] ?? null;
    patchBundle(draft => { draft.workflows.splice(index, 1); });
    setSelectedWorkflowKey(next?.nameKey ?? '');
  }

  function addInstruction() {
    setSection('instructions');
    setPane('item');
    const draft = instructions.find(item => item.id === '');
    if (draft) { setSelectedInstructionKey(draft.nameKey); return; }
    patchBundle(next => {
      next.instructions.push({ id: '', nameKey: '', body: '', createdAt: '', updatedAt: '' });
    });
    setSelectedInstructionKey('');
  }

  function removeInstruction(instruction: InstructionFile) {
    const index = instructions.indexOf(instruction);
    if (index < 0) return;
    const next = instructions[index + 1] ?? instructions[index - 1] ?? null;
    patchBundle(draft => { draft.instructions.splice(index, 1); });
    setSelectedInstructionKey(next?.nameKey ?? '');
  }

  function addModel() {
    setSection('models');
    setPane('item');
    const draft = models.find(item => item.id === '');
    if (draft) { setSelectedModelKey(draft.modelKey); return; }
    patchBundle(next => {
      next.models.push({
        id: '', modelKey: '', provider: next.providers[0]?.name ?? '', modelId: '', displayName: '', createdAt: '', updatedAt: '',
      });
    });
    setSelectedModelKey('');
  }

  function removeModel(model: { id: string; modelKey: string }) {
    const index = models.indexOf(model as (typeof models)[number]);
    if (index < 0) return;
    const next = models[index + 1] ?? models[index - 1] ?? null;
    patchBundle(draft => {
      const [removed] = draft.models.splice(index, 1);
      if (!removed) return;
      for (const agent of draft.agents) if (agent.modelKey === removed.modelKey) agent.modelKey = null;
      if (draft.settings.defaultModelKey === removed.modelKey) draft.settings.defaultModelKey = null;
    });
    setSelectedModelKey(next?.modelKey ?? '');
  }

  function addProvider() {
    setSection('providers');
    setPane('item');
    const draft = providers.find(item => item.id === '');
    if (draft) { setSelectedProviderName(draft.name); return; }
    patchBundle(next => {
      next.providers.push({ id: '', name: '', displayName: '', createdAt: '', updatedAt: '' });
    });
    setSelectedProviderName('');
  }

  function removeProvider(provider: { id: string; name: string }) {
    const index = providers.indexOf(provider as (typeof providers)[number]);
    if (index < 0) return;
    if (models.some(model => model.provider === provider.name)) return;
    const next = providers[index + 1] ?? providers[index - 1] ?? null;
    patchBundle(draft => {
      const [removed] = draft.providers.splice(index, 1);
      if (!removed) return;
      draft.settings.enabledProviders = draft.settings.enabledProviders.filter(name => name !== removed.name);
      draft.settings.disabledProviders = draft.settings.disabledProviders.filter(name => name !== removed.name);
    });
    setSelectedProviderName(next?.name ?? '');
  }

  function addMcp() {
    setSection('mcp');
    setPane('item');
    const draft = mcpServers.find(item => item.id === '');
    if (draft) { setSelectedMcpKey(draft.nameKey); return; }
    patchBundle(next => {
      next.mcpServers.push({
        id: '', nameKey: '', name: '', type: 'remote', url: '', oauth: false, headers: [], createdAt: '', updatedAt: '',
      });
    });
    setSelectedMcpKey('');
  }

  function removeMcp(server: McpServerBundle) {
    const index = mcpServers.indexOf(server);
    if (index < 0) return;
    const next = mcpServers[index + 1] ?? mcpServers[index - 1] ?? null;
    patchBundle(draft => { draft.mcpServers.splice(index, 1); });
    setSelectedMcpKey(next?.nameKey ?? '');
  }

  function renderAgentEditor(agent: AgentBundle) {
    if (!bundle) return null;
    const agentPrefix = `agent-${agent.nameKey}`;
    return <div className="harness-panel harness-editor-panel">
        <div className="harness-editor-head">
          <h2>{agent.name || 'Untitled'}{agent.builtin && <span className="harness-badge">Builtin</span>}</h2>
          {!agent.builtin && <button className="button secondary harness-delete" type="button" aria-label={`Delete ${agent.name.trim() || 'agent'}`} onClick={() => removeAgent(agent)}><Icon icon={Trash2} /> Delete</button>}
        </div>
        {agent.builtin ? (
          <div className="harness-grid-2">
            <div className="harness-field">
              <label htmlFor="harness-agent-model">Model</label>
              <select
                id="harness-agent-model"
                aria-label="Agent model"
                value={agent.modelKey ?? ''}
                onChange={event => changeAgentModel(agent.nameKey, event.target.value)}
              >
                <option value="">Default</option>
                {models.map(model => <option key={model.modelKey} value={model.modelKey}>{model.modelKey}</option>)}
                {renderCatalogGroups()}
              </select>
            </div>
          </div>
        ) : (
          <>
            <div className="harness-field">
              <label htmlFor="harness-agent-name">Name</label>
              <input
                id="harness-agent-name"
                aria-label="Agent name"
                value={agent.nameKey}
                onChange={event => {
                  const previousKey = agent.nameKey;
                  const nextKey = normalizeNameKey(event.target.value);
                  patchBundle(draft => {
                    const item = draft.agents.find(entry => entry.id === agent.id && entry.nameKey === previousKey);
                    if (!item) return;
                    item.nameKey = nextKey;
                    item.name = nextKey;
                    if (draft.settings.defaultAgentKey === previousKey) draft.settings.defaultAgentKey = nextKey;
                  });
                  setSelectedAgentKey(nextKey);
                }}
              />
            </div>
            <div className="harness-field">
              <label htmlFor="harness-agent-description">Description</label>
              <textarea
                id="harness-agent-description"
                aria-label="Agent description"
                rows={2}
                value={agent.description}
                onChange={event => updateAgent(agent.nameKey, item => { item.description = event.target.value; })}
              />
            </div>
            <div className="harness-grid-2">
              <div className="harness-field">
                <label htmlFor="harness-agent-mode">Mode</label>
                <select
                  id="harness-agent-mode"
                  aria-label="Agent mode"
                  value={agent.mode}
                  onChange={event => updateAgent(agent.nameKey, item => { item.mode = event.target.value as ConfigMode; })}
                >
                  <option value="primary">primary</option>
                  <option value="subagent">subagent</option>
                </select>
              </div>
              <div className="harness-field">
                <label htmlFor="harness-agent-model">Model</label>
                <select
                  id="harness-agent-model"
                  aria-label="Agent model"
                  value={agent.modelKey ?? ''}
                  onChange={event => changeAgentModel(agent.nameKey, event.target.value)}
                >
                  <option value="">Default</option>
                  {models.map(model => <option key={model.modelKey} value={model.modelKey}>{model.modelKey}</option>)}
                  {renderCatalogGroups()}
                </select>
              </div>
            </div>
            <BodyField
              key={agent.id || 'agent-new'}
              id="harness-agent-body"
              ariaLabel="Agent body"
              rows={40}
              value={agent.body}
              onChange={value => updateAgent(agent.nameKey, item => { item.body = value; })}
            />
          </>
        )}
        <h3 className="harness-subhead">Permissions</h3>
        <PermissionEditor
          rows={agent.permissions}
          prefix={agentPrefix}
          onPatch={(index, patch) => updateAgent(agent.nameKey, item => {
            const row = item.permissions[index];
            if (row) item.permissions[index] = { ...row, ...patch };
          })}
          onAdd={() => updateAgent(agent.nameKey, item => {
            item.permissions.push({
              id: '',
              agentFileId: item.id,
              tool: '*',
              decision: 'allow',
              order: item.permissions.length,
              createdAt: '',
              updatedAt: '',
            });
          })}
          onRemove={index => updateAgent(agent.nameKey, item => { item.permissions.splice(index, 1); })}
        />
        {!agent.builtin && <>
          <h3 className="harness-subhead">Skill grants</h3>
          <div className="harness-rows">
            {agent.skillLinks.length === 0 && <p className="harness-empty">No skill grants.</p>}
            {agent.skillLinks.map((link, index) => (
              <div className="harness-row harness-grant-row" key={`${agent.nameKey}-grant-${index}`}>
                <div className="harness-field">
                  <label htmlFor={`${agentPrefix}-grant-skill-${index}`}>Skill</label>
                  <select
                    id={`${agentPrefix}-grant-skill-${index}`}
                    aria-label={`Skill grant ${index + 1} skill`}
                    value={link.skillKey}
                    onChange={event => updateAgent(agent.nameKey, item => {
                      const row = item.skillLinks[index];
                      if (row) row.skillKey = event.target.value;
                    })}
                  >
                    {!bundle.skills.some(skill => skill.nameKey === link.skillKey) && <option value={link.skillKey}>{link.skillKey}</option>}
                    {bundle.skills.map(skill => <option key={skill.nameKey} value={skill.nameKey}>{skill.nameKey}</option>)}
                  </select>
                </div>
                <div className="harness-field">
                  <label htmlFor={`${agentPrefix}-grant-order-${index}`}>Order</label>
                  <input
                    id={`${agentPrefix}-grant-order-${index}`}
                    aria-label={`Skill grant ${index + 1} order`}
                    type="number"
                    min={0}
                    value={link.order}
                    onChange={event => updateAgent(agent.nameKey, item => {
                      const row = item.skillLinks[index];
                      if (row) row.order = numberValue(event.target.value);
                    })}
                  />
                </div>
                <button
                  className="icon-button harness-row-remove"
                  type="button"
                  aria-label={`Remove skill grant ${index + 1}`}
                  title="Remove"
                  onClick={() => updateAgent(agent.nameKey, item => { item.skillLinks.splice(index, 1); })}
                >
                  <Icon icon={Trash2} />
                </button>
              </div>
            ))}
          </div>
          <button
            className="button secondary harness-add"
            type="button"
            disabled={bundle.skills.length === 0}
            onClick={() => updateAgent(agent.nameKey, item => {
              item.skillLinks.push({ skillKey: bundle.skills[0]!.nameKey, order: item.skillLinks.length });
            })}
          >
            <Icon icon={Plus} /> Add skill grant
          </button>
        </>}
    </div>;
  }

  function renderAgents() {
    if (!bundle || !selectedAgent) return <div className="harness-panel harness-editor-panel"><p className="harness-empty">No agents.</p></div>;
    return renderAgentEditor(selectedAgent);
  }

  function renderSkillEditor(skill: SkillBundle) {
    const prefix = `skill-${skill.nameKey}`;
    return <div className="harness-panel harness-editor-panel">
        <div className="harness-editor-head">
          <h2>{skill.name || 'Untitled'}</h2>
          <button className="button secondary harness-delete" type="button" aria-label={`Delete ${skill.name.trim() || 'skill'}`} onClick={() => removeSkill(skill)}><Icon icon={Trash2} /> Delete</button>
        </div>
        <div className="harness-field">
          <label htmlFor="harness-skill-name">Name</label>
          <input
            id="harness-skill-name"
            aria-label="Skill name"
            value={skill.nameKey}
            onChange={event => {
              const previousKey = skill.nameKey;
              const nextKey = normalizeNameKey(event.target.value);
              patchBundle(draft => {
                const item = draft.skills.find(entry => entry.id === skill.id && entry.nameKey === previousKey);
                if (!item) return;
                item.nameKey = nextKey;
                item.name = nextKey;
                for (const agent of draft.agents) {
                  for (const link of agent.skillLinks) if (link.skillKey === previousKey) link.skillKey = nextKey;
                  for (const permission of agent.permissions) {
                    if (permission.tool === 'skill' && permission.pattern === previousKey) permission.pattern = nextKey;
                  }
                }
              });
              setSelectedSkillKey(nextKey);
            }}
          />
        </div>
        <div className="harness-field">
          <label htmlFor="harness-skill-description">Description</label>
          <textarea
            id="harness-skill-description"
            aria-label="Skill description"
            rows={2}
            value={skill.description}
            onChange={event => updateSkill(skill.nameKey, item => { item.description = event.target.value; })}
          />
        </div>
        <BodyField
          key={skill.id || 'skill-new'}
          id="harness-skill-body"
          ariaLabel="Skill body"
          rows={40}
          value={skill.body}
          onChange={value => updateSkill(skill.nameKey, item => { item.body = value; })}
        />
        <h3 className="harness-subhead">Resources</h3>
        <div className="harness-rows">
          {skill.resources.length === 0 && <p className="harness-empty">No resources.</p>}
          {skill.resources.map((resource, index) => (
            <div className="harness-row harness-resource-row" key={`${skill.nameKey}-resource-${index}`}>
              <div className="harness-field">
                <label htmlFor={`${prefix}-path-${index}`}>Path</label>
                <input
                  id={`${prefix}-path-${index}`}
                  aria-label={`Resource ${index + 1} path`}
                  value={resource.path}
                  onChange={event => updateSkill(skill.nameKey, item => {
                    const row = item.resources[index];
                    if (row) row.path = event.target.value;
                  })}
                />
              </div>
              <div className="harness-field">
                <label htmlFor={`${prefix}-content-${index}`}>Content</label>
                <textarea
                  id={`${prefix}-content-${index}`}
                  aria-label={`Resource ${index + 1} content`}
                  className="harness-code"
                  rows={4}
                  value={resource.content}
                  onChange={event => updateSkill(skill.nameKey, item => {
                    const row = item.resources[index];
                    if (row) row.content = event.target.value;
                  })}
                />
              </div>
              <button
                className="icon-button harness-row-remove"
                type="button"
                aria-label={`Remove resource ${index + 1}`}
                title="Remove"
                onClick={() => updateSkill(skill.nameKey, item => { item.resources.splice(index, 1); })}
              >
                <Icon icon={Trash2} />
              </button>
            </div>
          ))}
        </div>
        <button
          className="button secondary harness-add"
          type="button"
          onClick={() => updateSkill(skill.nameKey, item => {
            item.resources.push({ id: '', skillFileId: item.id, path: '', content: '', createdAt: '', updatedAt: '' });
          })}
        >
          <Icon icon={Plus} /> Add resource
        </button>
    </div>;
  }

  function renderSkills() {
    if (!bundle || !selectedSkill) return <div className="harness-panel harness-editor-panel"><p className="harness-empty">No skills.</p></div>;
    return renderSkillEditor(selectedSkill);
  }

  function renderWorkflowEditor(workflow: WorkflowFile) {
    const previewTitle = deriveWorkflowTitle(workflow.body, workflow.nameKey) || 'Untitled';
    return <div className="harness-panel harness-editor-panel">
        <div className="harness-editor-head">
          <h2>{previewTitle} <span className="harness-badge harness-mono">{workflow.nameKey}</span></h2>
          <button className="button secondary harness-delete" type="button" aria-label={`Delete ${previewTitle}`} onClick={() => removeWorkflow(workflow)}><Icon icon={Trash2} /> Delete</button>
        </div>
        <div className="harness-field">
          <label htmlFor="harness-workflow-name">Name</label>
          <input
            id="harness-workflow-name"
            aria-label="Workflow name"
            value={workflow.nameKey}
            onChange={event => {
              const previousKey = workflow.nameKey;
              const nextKey = event.target.value;
              patchBundle(draft => {
                const item = draft.workflows.find(entry => entry.id === workflow.id && entry.nameKey === previousKey);
                if (!item) return;
                item.nameKey = nextKey;
                item.title = deriveWorkflowTitle(item.body, item.nameKey);
              });
              setSelectedWorkflowKey(nextKey);
            }}
          />
        </div>
        <BodyField
          key={workflow.id || 'workflow-new'}
          id="harness-workflow-body"
          ariaLabel="Workflow body"
          rows={64}
          value={workflow.body}
          onChange={value => updateWorkflow(workflow.nameKey, item => {
            item.body = value;
            item.title = deriveWorkflowTitle(item.body, item.nameKey);
          })}
        />
    </div>;
  }

  function renderWorkflows() {
    if (!selectedWorkflow) return <div className="harness-panel harness-editor-panel"><p className="harness-empty">No workflows.</p></div>;
    return renderWorkflowEditor(selectedWorkflow);
  }

  function renderInstructions() {
    if (!selectedInstruction) return <div className="harness-panel harness-editor-panel"><p className="harness-empty">No instructions.</p></div>;
    const instruction = selectedInstruction;
    return <div className="harness-panel harness-editor-panel">
        <div className="harness-editor-head">
          <h2><span className="harness-mono">{instruction.nameKey || 'Untitled'}</span></h2>
          <button className="button secondary harness-delete" type="button" aria-label={`Delete ${instruction.nameKey || 'instruction'}`} onClick={() => removeInstruction(instruction)}><Icon icon={Trash2} /> Delete</button>
        </div>
        <div className="harness-field">
          <label htmlFor="harness-instruction-name">Name</label>
          <input
            id="harness-instruction-name"
            aria-label="Instruction name"
            value={instruction.nameKey}
            onChange={event => {
              const previousKey = instruction.nameKey;
              const nextKey = event.target.value;
              patchBundle(draft => {
                const item = draft.instructions.find(entry => entry.id === instruction.id && entry.nameKey === previousKey);
                if (item) item.nameKey = nextKey;
              });
              setSelectedInstructionKey(nextKey);
            }}
          />
        </div>
        <BodyField
          key={instruction.id || 'instruction-new'}
          id="harness-instruction-body"
          ariaLabel="Instruction body"
          rows={72}
          value={instruction.body}
          onChange={value => updateInstruction(instruction.nameKey, item => { item.body = value; })}
        />
    </div>;
  }

  function renderModelEditor(model: Model) {
    if (!bundle) return null;
    return <div className="harness-panel harness-editor-panel">
            <div className="harness-editor-head">
              <h2>{model.displayName || 'Untitled'}</h2>
              <button className="button secondary harness-delete" type="button" aria-label={`Delete ${model.displayName.trim() || model.modelKey || 'model'}`} onClick={() => removeModel(model)}><Icon icon={Trash2} /> Delete</button>
            </div>
            {model.id === '' && catalogGroups.length > 0 && (
              <div className="harness-field">
                <label htmlFor="harness-model-catalog">Catalog model</label>
                <select
                  id="harness-model-catalog"
                  aria-label="Catalog model"
                  value=""
                  onChange={event => {
                    const option = catalogOptions.find(item => item.modelKey === event.target.value);
                    if (option) applyCatalogToNewModel(option, model.modelKey);
                  }}
                >
                  <option value="">Select model</option>
                  {renderCatalogGroups()}
                </select>
              </div>
            )}
            <div className="harness-grid-2">
              <div className="harness-field">
                <label htmlFor="harness-model-key">Model key</label>
                <input
                  id="harness-model-key"
                  aria-label="Model key"
                  value={model.modelKey}
                  onChange={event => {
                    const previousKey = model.modelKey;
                    const nextKey = event.target.value;
                    patchBundle(draft => {
                      const item = draft.models.find(entry => entry.modelKey === previousKey);
                      if (!item) return;
                      item.modelKey = nextKey;
                      for (const agent of draft.agents) if (agent.modelKey === previousKey) agent.modelKey = nextKey;
                      if (draft.settings.defaultModelKey === previousKey) draft.settings.defaultModelKey = nextKey;
                    });
                    setSelectedModelKey(nextKey);
                  }}
                />
              </div>
              <div className="harness-field">
                <label htmlFor="harness-model-provider">Provider</label>
                <select
                  id="harness-model-provider"
                  aria-label="Model provider"
                  value={model.provider}
                  onChange={event => patchBundle(draft => {
                    const item = draft.models.find(entry => entry.modelKey === model.modelKey);
                    if (item) item.provider = event.target.value;
                  })}
                >
                  {!bundle.providers.some(provider => provider.name === model.provider) && <option value={model.provider}>{model.provider}</option>}
                  {bundle.providers.map(provider => <option key={provider.name} value={provider.name}>{provider.name}</option>)}
                </select>
              </div>
            </div>
            <div className="harness-grid-2">
              <div className="harness-field">
                <label htmlFor="harness-model-id">Model id</label>
                <input
                  id="harness-model-id"
                  aria-label="Model id"
                  value={model.modelId}
                  onChange={event => patchBundle(draft => {
                    const item = draft.models.find(entry => entry.modelKey === model.modelKey);
                    if (item) item.modelId = event.target.value;
                  })}
                />
              </div>
              <div className="harness-field">
                <label htmlFor="harness-model-display">Display name</label>
                <input
                  id="harness-model-display"
                  aria-label="Model display name"
                  value={model.displayName}
                  onChange={event => patchBundle(draft => {
                    const item = draft.models.find(entry => entry.modelKey === model.modelKey);
                    if (item) item.displayName = event.target.value;
                  })}
                />
              </div>
            </div>
    </div>;
  }

  function renderModels() {
    if (!bundle) return null;
    if (!selectedModel) return <div className="harness-panel harness-editor-panel"><p className="harness-empty">No models.</p></div>;
    return renderModelEditor(selectedModel);
  }

  function renderProviderEditor(provider: Provider) {
    return <div className="harness-panel harness-editor-panel">
            <div className="harness-editor-head">
              <h2>{provider.displayName || 'Untitled'}</h2>
              <button
                className="button secondary harness-delete"
                type="button"
                aria-label={`Delete ${provider.displayName.trim() || provider.name || 'provider'}`}
                title={models.some(model => model.provider === provider.name) ? 'Referenced by models' : 'Delete'}
                disabled={models.some(model => model.provider === provider.name)}
                onClick={() => removeProvider(provider)}
              >
                <Icon icon={Trash2} /> Delete
              </button>
            </div>
            <div className="harness-grid-2">
              <div className="harness-field">
                <label htmlFor="harness-provider-name">Name</label>
                <input
                  id="harness-provider-name"
                  aria-label="Provider name"
                  value={provider.name}
                  onChange={event => {
                    const previousName = provider.name;
                    const nextName = event.target.value;
                    patchBundle(draft => {
                      const item = draft.providers.find(entry => entry.name === previousName);
                      if (!item) return;
                      item.name = nextName;
                      for (const model of draft.models) if (model.provider === previousName) model.provider = nextName;
                      draft.settings.enabledProviders = draft.settings.enabledProviders.map(name => name === previousName ? nextName : name);
                      draft.settings.disabledProviders = draft.settings.disabledProviders.map(name => name === previousName ? nextName : name);
                    });
                    setSelectedProviderName(nextName);
                  }}
                />
              </div>
              <div className="harness-field">
                <label htmlFor="harness-provider-display">Display name</label>
                <input
                  id="harness-provider-display"
                  aria-label="Provider display name"
                  value={provider.displayName}
                  onChange={event => patchBundle(draft => {
                    const item = draft.providers.find(entry => entry.name === provider.name);
                    if (item) item.displayName = event.target.value;
                  })}
                />
              </div>
            </div>
    </div>;
  }

  function renderProviders() {
    if (!selectedProvider) return <div className="harness-panel harness-editor-panel"><p className="harness-empty">No providers.</p></div>;
    return renderProviderEditor(selectedProvider);
  }

  function renderMcpEditor(server: McpServerBundle) {
    const prefix = `mcp-${server.nameKey}`;
    return <div className="harness-panel harness-editor-panel">
        <div className="harness-editor-head">
          <h2>{server.name || 'Untitled'} <span className="harness-badge">{server.type}</span></h2>
          <button className="button secondary harness-delete" type="button" aria-label={`Delete ${server.name.trim() || server.nameKey || 'MCP server'}`} onClick={() => removeMcp(server)}><Icon icon={Trash2} /> Delete</button>
        </div>
        <div className="harness-field">
          <label htmlFor="harness-mcp-name">Name</label>
          <input
            id="harness-mcp-name"
            aria-label="MCP server name"
            value={server.nameKey}
            onChange={event => {
              const previousKey = server.nameKey;
              const nextKey = normalizeNameKey(event.target.value);
              updateMcp(previousKey, item => { item.nameKey = nextKey; item.name = nextKey; });
              setSelectedMcpKey(nextKey);
            }}
          />
        </div>
        <div className="harness-grid-2">
          <div className="harness-field">
            <label htmlFor="harness-mcp-type">Type</label>
            <select
              id="harness-mcp-type"
              aria-label="MCP type"
              value={server.type}
              onChange={event => updateMcp(server.nameKey, item => {
                item.type = event.target.value as McpServerType;
                if (item.type === 'remote') item.url = item.url ?? '';
                else item.command = item.command ?? [''];
              })}
            >
              <option value="remote">remote</option>
              <option value="local">local</option>
            </select>
          </div>
          <div className="harness-field harness-check-field">
            <label htmlFor="harness-mcp-oauth">OAuth</label>
            <input
              id="harness-mcp-oauth"
              aria-label="MCP oauth"
              type="checkbox"
              checked={server.oauth}
              onChange={event => updateMcp(server.nameKey, item => { item.oauth = event.target.checked; })}
            />
          </div>
        </div>
        {server.type === 'remote' ? (
          <div className="harness-field">
            <label htmlFor="harness-mcp-url">URL</label>
            <input
              id="harness-mcp-url"
              aria-label="MCP url"
              value={server.url ?? ''}
              onChange={event => updateMcp(server.nameKey, item => { item.url = event.target.value; })}
            />
          </div>
        ) : <>
          <h3 className="harness-subhead">Command</h3>
          <div className="harness-rows">
            {(server.command ?? []).map((part, index) => (
              <div className="harness-row harness-inline-row" key={`${server.nameKey}-command-${index}`}>
                <div className="harness-field">
                  <label htmlFor={`${prefix}-command-${index}`}>Command {index + 1}</label>
                  <input
                    id={`${prefix}-command-${index}`}
                    aria-label={`Command ${index + 1}`}
                    value={part}
                    onChange={event => updateMcp(server.nameKey, item => {
                      const command = item.command ?? [];
                      command[index] = event.target.value;
                      item.command = command;
                    })}
                  />
                </div>
                <button
                  className="icon-button harness-row-remove"
                  type="button"
                  aria-label={`Remove command ${index + 1}`}
                  title="Remove"
                  onClick={() => updateMcp(server.nameKey, item => {
                    item.command = (item.command ?? []).filter((_, position) => position !== index);
                  })}
                >
                  <Icon icon={Trash2} />
                </button>
              </div>
            ))}
          </div>
          <button
            className="button secondary harness-add"
            type="button"
            onClick={() => updateMcp(server.nameKey, item => { item.command = [...(item.command ?? []), '']; })}
          >
            <Icon icon={Plus} /> Add command
          </button>
        </>}
        <h3 className="harness-subhead">Headers</h3>
        <div className="harness-rows">
          {server.headers.length === 0 && <p className="harness-empty">No headers.</p>}
          {server.headers.map((header, index) => (
            <div className="harness-row harness-header-row" key={`${server.nameKey}-header-${index}`}>
              <div className="harness-field">
                <label htmlFor={`${prefix}-header-name-${index}`}>Name</label>
                <input
                  id={`${prefix}-header-name-${index}`}
                  aria-label={`Header ${index + 1} name`}
                  value={header.name}
                  onChange={event => updateMcp(server.nameKey, item => {
                    const row = item.headers[index];
                    if (row) row.name = event.target.value;
                  })}
                />
              </div>
              <div className="harness-field">
                <label htmlFor={`${prefix}-header-value-${index}`}>Value template</label>
                <input
                  id={`${prefix}-header-value-${index}`}
                  aria-label={`Header ${index + 1} value template`}
                  value={header.valueTemplate}
                  onChange={event => updateMcp(server.nameKey, item => {
                    const row = item.headers[index];
                    if (row) row.valueTemplate = event.target.value;
                  })}
                />
              </div>
              <div className="harness-field">
                <label htmlFor={`${prefix}-header-order-${index}`}>Order</label>
                <input
                  id={`${prefix}-header-order-${index}`}
                  aria-label={`Header ${index + 1} order`}
                  type="number"
                  min={0}
                  value={header.order}
                  onChange={event => updateMcp(server.nameKey, item => {
                    const row = item.headers[index];
                    if (row) row.order = numberValue(event.target.value);
                  })}
                />
              </div>
              <button
                className="icon-button harness-row-remove"
                type="button"
                aria-label={`Remove header ${index + 1}`}
                title="Remove"
                onClick={() => updateMcp(server.nameKey, item => { item.headers.splice(index, 1); })}
              >
                <Icon icon={Trash2} />
              </button>
            </div>
          ))}
        </div>
        <button
          className="button secondary harness-add"
          type="button"
          onClick={() => updateMcp(server.nameKey, item => {
            item.headers.push({
              id: '',
              mcpServerId: item.id,
              name: '',
              valueTemplate: '',
              order: item.headers.length,
              createdAt: '',
              updatedAt: '',
            });
          })}
        >
          <Icon icon={Plus} /> Add header
        </button>
    </div>;
  }

  function renderMcp() {
    if (!selectedMcp) return <div className="harness-panel harness-editor-panel"><p className="harness-empty">No MCP servers.</p></div>;
    return renderMcpEditor(selectedMcp);
  }

  function renderSettings() {
    if (!bundle || !settings) return null;
    const configSettings: ConfigSettings = settings;
    function updateSettings(mutate: (draft: ConfigSettings) => void) {
      patchBundle(draft => { mutate(draft.settings); });
    }
    return <div className="harness-stack">
      <section className="harness-panel" aria-label="Defaults and providers">
        <h3 className="harness-subhead">Defaults &amp; Providers</h3>
        <div className="harness-grid-2">
          <div className="harness-field">
            <label htmlFor="harness-default-agent">Default agent</label>
            <select
              id="harness-default-agent"
              aria-label="Default agent"
              value={configSettings.defaultAgentKey ?? ''}
              onChange={event => updateSettings(draft => { draft.defaultAgentKey = event.target.value || null; })}
            >
              <option value="">None</option>
              {bundle.agents.map(agent => <option key={agent.nameKey} value={agent.nameKey}>{agent.nameKey}</option>)}
            </select>
          </div>
          <div className="harness-field">
            <label htmlFor="harness-default-model">Default model</label>
            <select
              id="harness-default-model"
              aria-label="Default model"
              value={configSettings.defaultModelKey ?? ''}
              onChange={event => changeDefaultModel(event.target.value)}
            >
              <option value="">None</option>
              {bundle.models.map(model => <option key={model.modelKey} value={model.modelKey}>{model.modelKey}</option>)}
              {renderCatalogGroups()}
            </select>
          </div>
        </div>
        <div className="harness-grid-2">
          <div className="harness-field">
            <label htmlFor="harness-share">Share</label>
            <input
              id="harness-share"
              aria-label="Share"
              value={configSettings.share}
              onChange={event => updateSettings(draft => { draft.share = event.target.value; })}
            />
          </div>
        </div>
        <div className="harness-provider-grid">
          {bundle.providers.length === 0 && <p className="harness-empty">No providers.</p>}
          {bundle.providers.map(provider => {
            const state = configSettings.enabledProviders.includes(provider.name)
              ? 'enabled'
              : configSettings.disabledProviders.includes(provider.name)
                ? 'disabled'
                : 'none';
            return <div className="harness-field" key={provider.name}>
              <label htmlFor={`harness-provider-state-${provider.name}`}>{provider.displayName}</label>
              <select
                id={`harness-provider-state-${provider.name}`}
                aria-label={`Provider ${provider.name}`}
                value={state}
                onChange={event => updateSettings(draft => {
                  draft.enabledProviders = draft.enabledProviders.filter(name => name !== provider.name);
                  draft.disabledProviders = draft.disabledProviders.filter(name => name !== provider.name);
                  if (event.target.value === 'enabled') draft.enabledProviders.push(provider.name);
                  if (event.target.value === 'disabled') draft.disabledProviders.push(provider.name);
                })}
              >
                <option value="none">None</option>
                <option value="enabled">Enabled</option>
                <option value="disabled">Disabled</option>
              </select>
            </div>;
          })}
        </div>
      </section>
      <div className="harness-settings-grid">
        <section className="harness-panel" aria-label="Compaction">
          <h3 className="harness-subhead">Compaction</h3>
          <div className="harness-checks">
            <label className="harness-check">
              <input
                type="checkbox"
                aria-label="Compaction auto"
                checked={configSettings.compactionAuto}
                onChange={event => updateSettings(draft => { draft.compactionAuto = event.target.checked; })}
              />
              <span>Auto</span>
            </label>
            <label className="harness-check">
              <input
                type="checkbox"
                aria-label="Compaction prune"
                checked={configSettings.compactionPrune}
                onChange={event => updateSettings(draft => { draft.compactionPrune = event.target.checked; })}
              />
              <span>Prune</span>
            </label>
          </div>
          <div className="harness-grid-2">
            <div className="harness-field">
              <label htmlFor="harness-compaction-turns">Tail turns</label>
              <input
                id="harness-compaction-turns"
                aria-label="Compaction tail turns"
                type="number"
                min={0}
                value={configSettings.compactionTailTurns}
                onChange={event => updateSettings(draft => { draft.compactionTailTurns = numberValue(event.target.value); })}
              />
            </div>
            <div className="harness-field">
              <label htmlFor="harness-compaction-tokens">Preserve recent tokens</label>
              <input
                id="harness-compaction-tokens"
                aria-label="Compaction preserve recent tokens"
                type="number"
                min={0}
                value={configSettings.compactionPreserveRecentTokens}
                onChange={event => updateSettings(draft => { draft.compactionPreserveRecentTokens = numberValue(event.target.value); })}
              />
            </div>
            <div className="harness-field">
              <label htmlFor="harness-compaction-reserved">Reserved</label>
              <input
                id="harness-compaction-reserved"
                aria-label="Compaction reserved"
                type="number"
                min={0}
                value={configSettings.compactionReserved}
                onChange={event => updateSettings(draft => { draft.compactionReserved = numberValue(event.target.value); })}
              />
            </div>
          </div>
        </section>
        <section className="harness-panel" aria-label="Tool output">
          <h3 className="harness-subhead">Tool output</h3>
          <div className="harness-grid-2">
            <div className="harness-field">
              <label htmlFor="harness-tool-lines">Max lines</label>
              <input
                id="harness-tool-lines"
                aria-label="Tool output max lines"
                type="number"
                min={0}
                value={configSettings.toolOutputMaxLines}
                onChange={event => updateSettings(draft => { draft.toolOutputMaxLines = numberValue(event.target.value); })}
              />
            </div>
            <div className="harness-field">
              <label htmlFor="harness-tool-bytes">Max bytes</label>
              <input
                id="harness-tool-bytes"
                aria-label="Tool output max bytes"
                type="number"
                min={0}
                value={configSettings.toolOutputMaxBytes}
                onChange={event => updateSettings(draft => { draft.toolOutputMaxBytes = numberValue(event.target.value); })}
              />
            </div>
          </div>
        </section>
      </div>
      <section className="harness-panel" aria-label="Plugins">
        <h3 className="harness-subhead">Plugins</h3>
        <div className="harness-rows">
          {configSettings.plugins.length === 0 && <p className="harness-empty">No plugins.</p>}
          {configSettings.plugins.map((plugin, index) => (
            <div className="harness-row harness-inline-row" key={`plugin-${index}`}>
              <div className="harness-field">
                <label htmlFor={`harness-plugin-${index}`}>Plugin {index + 1}</label>
                <input
                  id={`harness-plugin-${index}`}
                  aria-label={`Plugin ${index + 1}`}
                  value={plugin}
                  onChange={event => updateSettings(draft => {
                    draft.plugins[index] = event.target.value;
                  })}
                />
              </div>
              <button
                className="icon-button harness-row-remove"
                type="button"
                aria-label={`Remove plugin ${index + 1}`}
                title="Remove"
                onClick={() => updateSettings(draft => { draft.plugins.splice(index, 1); })}
              >
                <Icon icon={Trash2} />
              </button>
            </div>
          ))}
        </div>
        <button
          className="button secondary harness-add"
          type="button"
          onClick={() => updateSettings(draft => { draft.plugins.push(''); })}
        >
          <Icon icon={Plus} /> Add plugin
        </button>
      </section>
      <section className="harness-panel" aria-label="Config permissions">
        <h3 className="harness-subhead">Permissions</h3>
        <PermissionEditor
          rows={configSettings.permissions}
          prefix="settings"
          onPatch={(index, patch) => updateSettings(draft => {
            const row = draft.permissions[index];
            if (row) draft.permissions[index] = { ...row, ...patch } as ConfigPermission;
          })}
          onAdd={() => updateSettings(draft => {
            draft.permissions.push({
              id: '',
              configId: draft.id,
              tool: '*',
              decision: 'allow',
              order: draft.permissions.length,
              createdAt: '',
              updatedAt: '',
            });
          })}
          onRemove={index => updateSettings(draft => { draft.permissions.splice(index, 1); })}
        />
      </section>
    </div>;
  }

  function renderFiles() {
    return <div className="harness-split">
      <aside className="harness-panel harness-list-panel" aria-label="Assembled files">
        <div className="harness-panel-head">
          <h2>Files</h2>
          <button
            className="button secondary harness-refresh"
            type="button"
            onClick={() => void loadFiles()}
            disabled={filesLoading}
          >
            <Icon icon={filesLoading ? LoaderCircle : RefreshCw} className={filesLoading ? 'harness-spin' : undefined} /> Refresh
          </button>
        </div>
        {filesError && <div className="harness-banner error" role="alert"><p>{filesError}</p></div>}
        {filesLoading && files.length === 0
          ? <p className="harness-empty" role="status"><Icon icon={LoaderCircle} className="harness-spin" /> Loading…</p>
          : files.length === 0
            ? <p className="harness-empty">No files.</p>
            : <ul className="harness-list">
              {files.map(file => (
                <li key={file.path}>
                  <button
                    className="harness-list-item"
                    type="button"
                    aria-current={selectedFile?.path === file.path ? 'true' : undefined}
                    onClick={() => setSelectedFilePath(file.path)}
                  >
                    <span className="harness-list-title harness-mono">{file.path}</span>
                    <span className="harness-list-sub harness-mono">{file.hash.slice(0, 12)}</span>
                  </button>
                </li>
              ))}
            </ul>}
      </aside>
      <div className="harness-panel harness-editor-panel">
        {selectedFile ? <>
          <div className="harness-editor-head">
            <h2 className="harness-mono"><Icon icon={FileText} /> {selectedFile.path}</h2>
          </div>
          <p className="harness-hash harness-mono">{selectedFile.hash}</p>
          <pre className="harness-file-content" tabIndex={0}>{selectedFile.content}</pre>
        </> : <p className="harness-empty">No file selected.</p>}
      </div>
    </div>;
  }

  function selectSection(next: SectionKey) {
    setSection(next);
    setPane('section');
  }

  function selectItem(next: SectionKey, key: string) {
    setSection(next);
    setPane('item');
    if (next === 'agents') setSelectedAgentKey(key);
    else if (next === 'skills') setSelectedSkillKey(key);
    else if (next === 'workflows') setSelectedWorkflowKey(key);
    else if (next === 'models') setSelectedModelKey(key);
    else if (next === 'providers') setSelectedProviderName(key);
    else if (next === 'mcp') setSelectedMcpKey(key);
  }

  function selectFolder(next: FolderKey) {
    setSection(next);
    setExpanded(prev => prev[next] ? prev : { ...prev, [next]: true });
    let key: string | null = null;
    if (next === 'agents') {
      const target = agents.find(item => item.nameKey === selectedAgentKey) ?? agents[0];
      if (target) { key = target.nameKey; setSelectedAgentKey(key); }
    } else if (next === 'skills') {
      const target = skills.find(item => item.nameKey === selectedSkillKey) ?? skills[0];
      if (target) { key = target.nameKey; setSelectedSkillKey(key); }
    } else if (next === 'workflows') {
      const target = workflows.find(item => item.nameKey === selectedWorkflowKey) ?? workflows[0];
      if (target) { key = target.nameKey; setSelectedWorkflowKey(key); }
    } else if (next === 'models') {
      const target = models.find(item => item.modelKey === selectedModelKey) ?? models[0];
      if (target) { key = target.modelKey; setSelectedModelKey(key); }
    } else if (next === 'providers') {
      const target = providers.find(item => item.name === selectedProviderName) ?? providers[0];
      if (target) { key = target.name; setSelectedProviderName(key); }
    } else if (next === 'mcp') {
      const target = mcpServers.find(item => item.nameKey === selectedMcpKey) ?? mcpServers[0];
      if (target) { key = target.nameKey; setSelectedMcpKey(key); }
    }
    setPane(key === null ? 'section' : 'item');
  }

  function selectInstructionsLeaf() {
    setSection('instructions');
    const target = instructions.find(item => item.nameKey === 'AGENTS') ?? instructions[0];
    if (target) {
      setSelectedInstructionKey(target.nameKey);
      setPane('item');
    } else {
      setPane('section');
    }
  }

  function renderTreeFolder(key: FolderKey, label: string, count: number, addLabel: string, onAdd: () => void, children: ReactNode) {
    const open = expanded[key];
    const current = section === key;
    return <li className="harness-tree-folder" key={key}>
      <div className="harness-tree-folder-row">
        <button
          className="harness-tree-chevron"
          type="button"
          aria-expanded={open}
          aria-label={`${open ? 'Collapse' : 'Expand'} ${label}`}
          onClick={() => setExpanded(prev => ({ ...prev, [key]: !prev[key] }))}
        >
          <Icon icon={open ? ChevronDown : ChevronRight} />
        </button>
        <button
          className="harness-tree-label"
          type="button"
          aria-current={current ? 'true' : undefined}
          onClick={() => selectFolder(key)}
        >
          <span className="harness-tree-name">{label}/</span>
          <span className="harness-tree-count">{count}</span>
        </button>
        <button
          className="harness-tree-plus"
          type="button"
          title="New"
          aria-label={addLabel}
          onClick={() => {
            setExpanded(prev => prev[key] ? prev : { ...prev, [key]: true });
            onAdd();
          }}
        >
          <Icon icon={Plus} />
        </button>
      </div>
      {open && <ul className="harness-tree-children">{children}</ul>}
    </li>;
  }

  function renderTree() {
    if (!bundle) return null;
    const itemActive = (next: SectionKey) => pane === 'item' && section === next;
    return <div className="harness-tree-pane" style={!narrow ? { width: treePanel.size } : undefined}>
      <nav className="harness-tree" aria-label="Harness files">
      <ul className="harness-tree-list">
        <li>
          <button
            className="harness-tree-leaf"
            type="button"
            aria-current={section === 'settings' ? 'true' : undefined}
            onClick={() => selectSection('settings')}
          >
            General Settings
          </button>
        </li>
        <li>
          <button
            className="harness-tree-leaf"
            type="button"
            aria-current={section === 'files' ? 'true' : undefined}
            onClick={() => selectSection('files')}
          >
            Files
          </button>
        </li>
        <li className="harness-tree-separator" role="separator" aria-hidden="true" />
        <li>
          <div className="harness-tree-folder-row">
            <button
              className="harness-tree-leaf"
              type="button"
              aria-current={section === 'instructions' ? 'true' : undefined}
              onClick={selectInstructionsLeaf}
            >
              AGENTS.md
            </button>
            <button
              className="harness-tree-plus"
              type="button"
              title="New"
              aria-label="New instruction"
              onClick={addInstruction}
            >
              <Icon icon={Plus} />
            </button>
          </div>
        </li>
        {renderTreeFolder('agents', 'agents', agents.length, 'New agent', addAgent, agents.map((item, index) => (
          <li key={`agent-${index}`}>
            <button
              className="harness-tree-child"
              type="button"
              aria-current={itemActive('agents') && selectedAgentKey === item.nameKey ? 'true' : undefined}
              onClick={() => selectItem('agents', item.nameKey)}
            >
              <span className="harness-tree-child-name">{item.nameKey || 'Untitled'}</span>
              {item.builtin && <span className="harness-badge harness-tree-badge">Builtin</span>}
            </button>
          </li>
        )))}
        {renderTreeFolder('skills', 'skills', skills.length, 'New skill', addSkill, skills.map((item, index) => (
          <li key={`skill-${index}`}>
            <button
              className="harness-tree-child"
              type="button"
              aria-current={itemActive('skills') && selectedSkillKey === item.nameKey ? 'true' : undefined}
              onClick={() => selectItem('skills', item.nameKey)}
            >
              <span className="harness-tree-child-name">{item.nameKey || 'Untitled'}</span>
            </button>
          </li>
        )))}
        {renderTreeFolder('workflows', 'workflows', workflows.length, 'New workflow', addWorkflow, workflows.map((item, index) => (
          <li key={`workflow-${index}`}>
            <button
              className="harness-tree-child"
              type="button"
              aria-current={itemActive('workflows') && selectedWorkflowKey === item.nameKey ? 'true' : undefined}
              onClick={() => selectItem('workflows', item.nameKey)}
            >
              <span className="harness-tree-child-name">{item.nameKey || 'Untitled'}</span>
            </button>
          </li>
        )))}
        {renderTreeFolder('models', 'models', models.length, 'New model', addModel, models.map((item, index) => (
          <li key={`model-${index}`}>
            <button
              className="harness-tree-child"
              type="button"
              aria-current={itemActive('models') && selectedModelKey === item.modelKey ? 'true' : undefined}
              onClick={() => selectItem('models', item.modelKey)}
            >
              <span className="harness-tree-child-name">{item.displayName || item.modelKey || 'Untitled'}</span>
            </button>
          </li>
        )))}
        {renderTreeFolder('providers', 'providers', providers.length, 'New provider', addProvider, providers.map((item, index) => (
          <li key={`provider-${index}`}>
            <button
              className="harness-tree-child"
              type="button"
              aria-current={itemActive('providers') && selectedProviderName === item.name ? 'true' : undefined}
              onClick={() => selectItem('providers', item.name)}
            >
              <span className="harness-tree-child-name">{item.name || 'Untitled'}</span>
            </button>
          </li>
        )))}
        {renderTreeFolder('mcp', 'mcp', mcpServers.length, 'New MCP server', addMcp, mcpServers.map((item, index) => (
          <li key={`mcp-${index}`}>
            <button
              className="harness-tree-child"
              type="button"
              aria-current={itemActive('mcp') && selectedMcpKey === item.nameKey ? 'true' : undefined}
              onClick={() => selectItem('mcp', item.nameKey)}
            >
              <span className="harness-tree-child-name">{item.nameKey || 'Untitled'}</span>
            </button>
          </li>
        )))}
      </ul>
      </nav>
      {!narrow && <PanelResizeHandle side="right" separator={treePanel.separatorProps} />}
    </div>;
  }

  function renderSection() {
    if (section === 'agents') return renderAgents();
    if (section === 'skills') return renderSkills();
    if (section === 'workflows') return renderWorkflows();
    if (section === 'instructions') return renderInstructions();
    if (section === 'models') return renderModels();
    if (section === 'providers') return renderProviders();
    if (section === 'mcp') return renderMcp();
    if (section === 'settings') return renderSettings();
    return renderFiles();
  }

  function renderItemEditor() {
    if (section === 'agents' && selectedAgent) return renderAgentEditor(selectedAgent);
    if (section === 'skills' && selectedSkill) return renderSkillEditor(selectedSkill);
    if (section === 'workflows' && selectedWorkflow) return renderWorkflowEditor(selectedWorkflow);
    if (section === 'models' && selectedModel) return renderModelEditor(selectedModel);
    if (section === 'providers' && selectedProvider) return renderProviderEditor(selectedProvider);
    if (section === 'mcp' && selectedMcp) return renderMcpEditor(selectedMcp);
    return renderSection();
  }

  const saveState = saving ? 'saving' : saveError ? 'error' : dirty ? 'dirty' : notice ? 'saved' : 'clean';

  return <section className="harness-workspace" aria-labelledby="harness-title">
    <header className="harness-toolbar">
      <h1 className="harness-title" id="harness-title"><Icon icon={Wrench} /> Harness</h1>
      {bundle && <span className="harness-meta">{agents.length} agents · {skills.length} skills</span>}
      <div className="harness-toolbar-spacer" />
      {bundle && <span className="harness-save-state" data-state={saveState} role="status">
        <i aria-hidden="true" />
        {saving ? 'Saving…' : saveError ? 'Save failed' : dirty ? 'Unsaved changes' : notice ? 'Saved' : 'Clean'}
      </span>}
      <button
        className="button primary harness-save"
        type="button"
        disabled={!bundle || !dirty || saving || loading || Boolean(validationError)}
        onClick={() => void save()}
      >
        <Icon icon={saving ? LoaderCircle : dirty ? Save : Check} className={saving ? 'harness-spin' : undefined} /> {saving ? 'Saving…' : 'Save'}
      </button>
    </header>
    {loadError ? <div className="harness-content">
      <div className="harness-state" role="alert">
        <Icon icon={loadError.status === 403 ? ShieldCheck : CircleAlert} />
        <h2>{loadError.status === 403 ? 'Access denied' : 'Could not load config'}</h2>
        <p>{loadError.message}</p>
        <button className="button secondary" type="button" onClick={() => void load()}><Icon icon={RefreshCw} /> Try again</button>
      </div>
    </div>
      : loading || !bundle ? <div className="harness-content">
        <div className="harness-state" role="status">
          <Icon icon={LoaderCircle} className="harness-spin" />
          <h2>Opening harness</h2>
        </div>
      </div>
        : <>
          {saveError && <div className="harness-banner error" role="alert"><p>{saveError}</p><button className="text-button" type="button" onClick={() => setSaveError('')}>Dismiss</button></div>}
          {validationError && <div className="harness-validation" role="alert">{validationError}</div>}
          <div className="harness-announcement announcement" role="status">{notice}</div>
          <div className="harness-body">
            {renderTree()}
            <div
              className="harness-content"
              id={`harness-panel-${section}`}
            >
              {pane === 'item' ? renderItemEditor() : renderSection()}
            </div>
          </div>
        </>}
  </section>;
}
