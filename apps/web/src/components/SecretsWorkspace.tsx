import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CircleAlert,
  Copy,
  Download,
  Eye,
  KeyRound,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { secretsApi, type AgentToken, type AgentTokenCreated, type SecretEnvironment, type SecretMetadata, type SecretValue } from '../secrets-api';
import { useLive } from '../live';
import './VaultWorkspace.css';
import './SecretsWorkspace.css';

type DialogKind = 'environment' | 'secret' | 'delete-environment' | 'delete-secret' | 'reveal' | 'import' | 'export' | 'tokens' | 'edit-token' | null;

// Keep in sync with defaultTokenScopes in apps/api/src/secrets.ts.
const allScopes = [
  'read:secrets',
  'read:backlog',
  'write:backlog',
  'read:models',
  'read:config',
  'read:graph',
  'read:release',
  'release:operate',
  'read:host',
  'host:operate',
  'read:browser',
  'browser:use',
];
// Keep in sync with sharedSecretKeys in apps/api/src/secrets.ts.
const sharedSecretKeys = new Set([
  'GITHUB_TOKEN',
  'GITHUB_PUSH_TOKEN',
  'DEEP_INFRA_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'FORGE_ACCESS_CLIENT_ID',
  'FORGE_ACCESS_CLIENT_SECRET',
]);
const additionalScopes = [
  { value: 'browser:prod', label: 'Prod browser', description: 'Request owner-approved, read-only prod browser sessions (includes read:browser)' },
  { value: 'write:models', label: 'Write models', description: 'Create and save Forge saved Graph models (includes read:models)' },
  { value: 'write:config', label: 'Write config', description: 'Edit OpenCode agent, skill, workflow, instruction, model, provider, MCP, and settings config (includes read:config)' },
];
const scopeLabels: Record<string, string> = {
  'read:secrets': 'Read secrets',
  'read:backlog': 'Read backlog',
  'write:backlog': 'Write backlog',
  'read:models': 'Read models',
  'read:config': 'Read config',
  'read:graph': 'Read graph',
  'read:release': 'Read releases',
  'release:operate': 'Operate releases',
  'read:host': 'Read hosts',
  'host:operate': 'Operate hosts',
  'read:browser': 'Read browser',
  'browser:use': 'Use browser',
};
const editScopeOptions = [
  ...allScopes.map(value => ({ value, label: scopeLabels[value] ?? value, description: '' })),
  ...additionalScopes,
];

function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

function formatDate(value: string | null) {
  if (!value) return 'Never';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
}

function normalizeSecretKey(value: string) {
  return value.toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/_+/g, '_');
}

function tokenSecretKeyFor(name: string) {
  const normalized = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `${normalized || 'AGENT'}_TOKEN`;
}

export function SecretsWorkspace() {
  const [available, setAvailable] = useState<boolean | null>(null);
  const [environments, setEnvironments] = useState<SecretEnvironment[]>([]);
  const [selectedEnvId, setSelectedEnvId] = useState('');
  const [secrets, setSecrets] = useState<SecretMetadata[]>([]);
  const [loading, setLoading] = useState(true);
  const [secretsLoading, setSecretsLoading] = useState(false);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [canShare, setCanShare] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncConflicts, setSyncConflicts] = useState<string[]>([]);

  const [editingEnv, setEditingEnv] = useState<SecretEnvironment | null>(null);
  const [envName, setEnvName] = useState('');
  const [envDescription, setEnvDescription] = useState('');

  const [editingSecret, setEditingSecret] = useState<SecretMetadata | null>(null);
  const [secretKey, setSecretKey] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [secretDescription, setSecretDescription] = useState('');
  const [secretShared, setSecretShared] = useState(false);

  const [revealed, setRevealed] = useState<SecretValue | null>(null);
  const [revealId, setRevealId] = useState('');

  const [importText, setImportText] = useState('');
  const [importConfirm, setImportConfirm] = useState(false);
  const [exportText, setExportText] = useState('');
  const [exportFormat, setExportFormat] = useState<'dotenv' | 'shell'>('dotenv');

  const [tokens, setTokens] = useState<AgentToken[]>([]);
  const [tokenName, setTokenName] = useState('');
  const [tokenEnvironmentIds, setTokenEnvironmentIds] = useState<string[]>([]);
  const [tokenScopes, setTokenScopes] = useState<string[]>([]);
  const [createdToken, setCreatedToken] = useState<AgentTokenCreated | null>(null);
  const [createdTokenSecret, setCreatedTokenSecret] = useState<{ key: string; environmentName: string } | null>(null);
  const [saveTokenAsSecret, setSaveTokenAsSecret] = useState(false);
  const [tokenSecretKey, setTokenSecretKey] = useState('');
  const [tokenSecretEnvironmentId, setTokenSecretEnvironmentId] = useState('');
  const [tokenSecretKeyEdited, setTokenSecretKeyEdited] = useState(false);
  const [editingToken, setEditingToken] = useState<AgentToken | null>(null);
  const [editTokenScopes, setEditTokenScopes] = useState<string[]>([]);
  const valueRef = useRef<HTMLTextAreaElement>(null);
  const live = useLive('secrets');

  const selectedEnv = environments.find(environment => environment.id === selectedEnvId) ?? null;
  const isForgeEnvironment = selectedEnv?.name.toLowerCase() === 'forge';
  const importBlocked = Boolean(selectedEnv && !canShare && isForgeEnvironment);
  const sharedImportWarning = Boolean(selectedEnv && canShare && isForgeEnvironment && secrets.some(secret => secret.shared));
  const shareableSecret = Boolean(canShare && isForgeEnvironment && (sharedSecretKeys.has(secretKey.trim().toUpperCase()) || editingSecret?.shared === true));
  const filteredSecrets = useMemo(() => {
    const value = query.trim().toLowerCase();
    return value ? secrets.filter(secret => `${secret.key}\n${secret.description}`.toLowerCase().includes(value)) : secrets;
  }, [query, secrets]);

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (!selectedEnvId) {
      setSecrets([]);
      return;
    }
    void loadSecrets(selectedEnvId);
  }, [selectedEnvId]);

  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(''), 4000);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  async function load(silent = false) {
    if (!silent) setLoading(true);
    setError('');
    try {
      const status = await secretsApi.status();
      setAvailable(status.available);
      setCanShare(status.canShare === true);
      setLastSyncedAt(status.lastSyncedAt ?? null);
      if (!status.available) return;
      const result = await secretsApi.environments();
      setEnvironments(result.environments);
      setSelectedEnvId(current => current && result.environments.some(environment => environment.id === current) ? current : result.environments[0]?.id ?? '');
    } catch (cause) {
      setError(message(cause, 'Could not load secrets.'));
    } finally {
      if (!silent) setLoading(false);
    }
  }

  async function loadTokens() {
    try {
      const result = await secretsApi.tokens();
      setTokens(result.tokens);
    } catch (cause) {
      setActionError(message(cause, 'Could not load agent tokens.'));
    }
  }

  useEffect(() => {
    if (live === 0) return;
    void (async () => {
      await load(true);
      if (selectedEnvId) await loadSecrets(selectedEnvId);
      if (dialog === 'tokens') await loadTokens();
    })();
  }, [live]);

  async function loadSecrets(environmentId: string) {
    setSecretsLoading(true);
    try {
      const result = await secretsApi.secrets(environmentId);
      setSecrets(result.secrets);
      if (typeof result.canShare === 'boolean') setCanShare(result.canShare);
    } catch (cause) {
      setActionError(message(cause, 'Could not load secrets.'));
    } finally {
      setSecretsLoading(false);
    }
  }

  function selectEnvironment(environmentId: string) {
    setSelectedEnvId(environmentId);
    setQuery('');
    setActionError('');
  }

  async function syncFromProd() {
    if (syncing || busy) return;
    setSyncing(true);
    setActionError('');
    setSyncConflicts([]);
    try {
      const result = await secretsApi.sync();
      await load(true);
      if (selectedEnvId) await loadSecrets(selectedEnvId);
      setSyncConflicts(result.conflicts ?? []);
      const parts = [`Synced ${result.synced} ${result.synced === 1 ? 'secret' : 'secrets'}`];
      if (result.deleted) parts.push(`removed ${result.deleted}`);
      if (result.skipped) parts.push(`skipped ${result.skipped}`);
      setNotice(`${parts.join(', ')}.`);
    } catch (cause) {
      setActionError(message(cause, 'Could not sync shared secrets.'));
    } finally {
      setSyncing(false);
    }
  }

  function openEnvironment(environment?: SecretEnvironment) {
    setActionError('');
    setEditingEnv(environment ?? null);
    setEnvName(environment?.name ?? '');
    setEnvDescription(environment?.description ?? '');
    setDialog('environment');
  }

  async function saveEnvironment() {
    if (busy || !envName.trim()) return;
    setBusy(true);
    setActionError('');
    try {
      const result = editingEnv
        ? await secretsApi.updateEnvironment(editingEnv.id, { name: envName, description: envDescription })
        : await secretsApi.createEnvironment({ name: envName, description: envDescription });
      setEnvironments(current => {
        const exists = current.some(environment => environment.id === result.environment.id);
        const next = exists
          ? current.map(environment => environment.id === result.environment.id ? result.environment : environment)
          : [...current, result.environment];
        return next.sort((a, b) => a.name.localeCompare(b.name));
      });
      setSelectedEnvId(result.environment.id);
      setNotice(editingEnv ? 'Environment updated.' : 'Environment created.');
      setDialog(null);
      setEditingEnv(null);
    } catch (cause) {
      setActionError(message(cause, 'Could not save the environment.'));
    } finally {
      setBusy(false);
    }
  }

  function openDeleteEnvironment(environment: SecretEnvironment) {
    setActionError('');
    setEditingEnv(environment);
    setDialog('delete-environment');
  }

  async function deleteEnvironment() {
    if (!editingEnv || busy) return;
    setBusy(true);
    setActionError('');
    try {
      await secretsApi.deleteEnvironment(editingEnv.id);
      const remaining = environments.filter(environment => environment.id !== editingEnv.id);
      setEnvironments(remaining);
      setSelectedEnvId(current => current === editingEnv.id ? remaining[0]?.id ?? '' : current);
      setNotice('Environment deleted.');
      setDialog(null);
      setEditingEnv(null);
    } catch (cause) {
      setActionError(message(cause, 'Could not delete the environment.'));
    } finally {
      setBusy(false);
    }
  }

  function changeSecretKey(input: HTMLInputElement) {
    const start = input.selectionStart ?? input.value.length;
    const prefix = normalizeSecretKey(input.value.slice(0, start));
    setSecretKey(normalizeSecretKey(input.value));
    requestAnimationFrame(() => {
      if (document.activeElement === input) input.setSelectionRange(prefix.length, prefix.length);
    });
  }

  async function openSecret(secret?: SecretMetadata) {
    setActionError('');
    if (secret) {
      setRevealId(secret.id);
      try {
        const result = await secretsApi.revealSecret(secret.id);
        setEditingSecret(secret);
        setSecretKey(secret.key);
        setSecretDescription(secret.description);
        setSecretShared(secret.shared);
        setSecretValue(result.secret.value);
        setDialog('secret');
      } catch (cause) {
        setActionError(message(cause, 'Could not load the secret value.'));
      } finally {
        setRevealId('');
      }
      return;
    }
    setEditingSecret(null);
    setSecretKey('');
    setSecretDescription('');
    setSecretShared(false);
    setSecretValue('');
    setDialog('secret');
  }

  async function saveSecret() {
    if (!selectedEnv || busy || !secretKey.trim()) return;
    setBusy(true);
    setActionError('');
    try {
      const shareInput = canShare && isForgeEnvironment ? { shared: secretShared } : {};
      const result = editingSecret
        ? await secretsApi.updateSecret(editingSecret.id, { key: secretKey, value: secretValue, description: secretDescription, ...shareInput })
        : await secretsApi.createSecret(selectedEnv.id, { key: secretKey, value: secretValue, description: secretDescription, ...shareInput });
      setSecrets(current => {
        const exists = current.some(secret => secret.id === result.secret.id);
        const next = exists
          ? current.map(secret => secret.id === result.secret.id ? result.secret : secret)
          : [...current, result.secret];
        return next.sort((a, b) => a.key.localeCompare(b.key));
      });
      setNotice(editingSecret ? 'Secret updated.' : 'Secret added.');
      setDialog(null);
      setEditingSecret(null);
    } catch (cause) {
      setActionError(message(cause, 'Could not save the secret.'));
    } finally {
      setBusy(false);
    }
  }

  function openDeleteSecret(secret: SecretMetadata) {
    setActionError('');
    setEditingSecret(secret);
    setDialog('delete-secret');
  }

  async function deleteSecret() {
    if (!editingSecret || busy) return;
    setBusy(true);
    setActionError('');
    try {
      await secretsApi.deleteSecret(editingSecret.id);
      setSecrets(current => current.filter(secret => secret.id !== editingSecret.id));
      setNotice('Secret deleted.');
      setDialog(null);
      setEditingSecret(null);
    } catch (cause) {
      setActionError(message(cause, 'Could not delete the secret.'));
    } finally {
      setBusy(false);
    }
  }

  async function reveal(secret: SecretMetadata) {
    setActionError('');
    setRevealId(secret.id);
    try {
      const result = await secretsApi.revealSecret(secret.id);
      setRevealed(result.secret);
      setDialog('reveal');
    } catch (cause) {
      setActionError(message(cause, 'Could not reveal the secret.'));
    } finally {
      setRevealId('');
    }
  }

  async function pasteValue() {
    try {
      const text = await navigator.clipboard.readText();
      setSecretValue(text);
      valueRef.current?.focus();
    } catch {
      setActionError('Clipboard access is unavailable. Use Cmd+V or right-click paste.');
    }
  }

  async function copy(label: string, value: string) {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setNotice(`${label} copied.`);
    } catch {
      setActionError('Could not copy to the clipboard.');
    }
  }

  function openImport() {
    if (importBlocked) {
      setActionError('Managed in prod');
      return;
    }
    setActionError('');
    setImportText('');
    setImportConfirm(false);
    setDialog('import');
  }

  async function importSecrets() {
    if (!selectedEnv || busy || !importText.trim()) return;
    if (importBlocked) {
      setActionError('Managed in prod');
      return;
    }
    if (sharedImportWarning && !importConfirm) {
      setActionError('Confirm the shared-secret warning before importing.');
      return;
    }
    setBusy(true);
    setActionError('');
    try {
      const result = await secretsApi.importEnvironment(selectedEnv.id, importText);
      setSecrets(result.secrets);
      setNotice('Secrets imported.');
      setImportConfirm(false);
      setDialog(null);
    } catch (cause) {
      setActionError(message(cause, 'Could not import secrets.'));
    } finally {
      setBusy(false);
    }
  }

  async function openExport(format: 'dotenv' | 'shell') {
    if (!selectedEnv) return;
    setActionError('');
    try {
      const text = await secretsApi.exportEnvironment(selectedEnv.id, format);
      setExportFormat(format);
      setExportText(text);
      setDialog('export');
    } catch (cause) {
      setActionError(message(cause, 'Could not export secrets.'));
    }
  }

  function environmentNames(ids: string[]) {
    if (!ids.length) return 'All environments';
    return ids.map(id => environments.find(environment => environment.id === id)?.name ?? id).join(', ');
  }

  function managedInProd(secret: SecretMetadata) {
    return !canShare && secret.source === 'prod';
  }

  async function openTokens() {
    setActionError('');
    setCreatedToken(null);
    setCreatedTokenSecret(null);
    setTokenName('');
    setTokenEnvironmentIds([]);
    setTokenScopes([]);
    setSaveTokenAsSecret(false);
    setTokenSecretKeyEdited(false);
    setTokenSecretKey(tokenSecretKeyFor(''));
    const defaultEnvironment = environments.find(environment => environment.name.toLowerCase() === 'forge') ?? environments[0];
    setTokenSecretEnvironmentId(defaultEnvironment?.id ?? '');
    setDialog('tokens');
    try {
      const result = await secretsApi.tokens();
      setTokens(result.tokens);
    } catch (cause) {
      setActionError(message(cause, 'Could not load agent tokens.'));
    }
  }

  async function createToken() {
    if (busy || !tokenName.trim()) return;
    const secretKey = tokenSecretKey.trim();
    if (saveTokenAsSecret && (!secretKey || !tokenSecretEnvironmentId)) {
      setActionError('Enter a secret key and choose an environment to save the token.');
      return;
    }
    setBusy(true);
    setActionError('');
    try {
      const secretEnvironment = environments.find(environment => environment.id === tokenSecretEnvironmentId);
      const result = await secretsApi.createToken({
        name: tokenName,
        scopes: [...allScopes, ...tokenScopes],
        environmentIds: tokenEnvironmentIds,
        ...(saveTokenAsSecret ? { saveAsSecret: { environmentId: tokenSecretEnvironmentId, key: secretKey } } : {}),
      });
      setCreatedToken(result.token);
      setCreatedTokenSecret(saveTokenAsSecret ? { key: secretKey, environmentName: secretEnvironment?.name ?? tokenSecretEnvironmentId } : null);
      setTokens(current => [result.token, ...current]);
      setTokenName('');
      setTokenScopes([]);
      setNotice(saveTokenAsSecret ? 'Agent token created and saved as a secret.' : 'Agent token created.');
    } catch (cause) {
      setActionError(message(cause, 'Could not create the agent token.'));
    } finally {
      setBusy(false);
    }
  }

  async function revokeToken(token: AgentToken) {
    if (busy) return;
    setBusy(true);
    setActionError('');
    try {
      const result = await secretsApi.revokeToken(token.id);
      setTokens(current => current.map(item => item.id === result.token.id ? result.token : item));
      setNotice('Agent token revoked.');
    } catch (cause) {
      setActionError(message(cause, 'Could not revoke the token.'));
    } finally {
      setBusy(false);
    }
  }

  async function deleteToken(token: AgentToken) {
    if (busy) return;
    setBusy(true);
    setActionError('');
    try {
      await secretsApi.deleteToken(token.id);
      setTokens(current => current.filter(item => item.id !== token.id));
      setNotice('Agent token deleted.');
    } catch (cause) {
      setActionError(message(cause, 'Could not delete the token.'));
    } finally {
      setBusy(false);
    }
  }

  function openEditToken(token: AgentToken) {
    setActionError('');
    setEditingToken(token);
    setEditTokenScopes([...token.scopes]);
    setDialog('edit-token');
  }

  async function saveTokenScopes() {
    if (busy || !editingToken || editTokenScopes.length === 0) return;
    setBusy(true);
    setActionError('');
    try {
      const result = await secretsApi.updateToken(editingToken.id, { scopes: editTokenScopes });
      setTokens(current => current.map(item => item.id === result.token.id ? result.token : item));
      setNotice('Agent token scopes updated.');
      setDialog('tokens');
      setEditingToken(null);
    } catch (cause) {
      setActionError(message(cause, 'Could not update the token scopes.'));
    } finally {
      setBusy(false);
    }
  }

  function cancelEditToken() {
    if (busy) return;
    setDialog('tokens');
    setEditingToken(null);
    setActionError('');
  }

  function closeDialog() {
    if (busy) return;
    setDialog(null);
    setEditingEnv(null);
    setEditingSecret(null);
    setRevealed(null);
    setActionError('');
  }

  return (
    <div className="vault-workspace">
      <header className="vault-toolbar">
        <span className="vault-title"><Icon icon={KeyRound} /> Secrets</span>
        {available && <span className="vault-count">{environments.length} {environments.length === 1 ? 'environment' : 'environments'}</span>}
        {available && !canShare && <span className="vault-meta secrets-synced">Last synced {formatDate(lastSyncedAt)}</span>}
        <div className="vault-toolbar-spacer" />
        {available && !canShare && <button className="button secondary" type="button" onClick={() => void syncFromProd()} disabled={syncing || busy}><Icon icon={RefreshCw} className={syncing ? 'spin' : ''} /> {syncing ? 'Syncing…' : 'Sync from prod'}</button>}
        <button className="button secondary" type="button" onClick={() => openEnvironment()} disabled={!available}><Icon icon={Plus} /> New environment</button>
        <button className="button secondary" type="button" onClick={() => void openTokens()} disabled={!available}><Icon icon={ShieldCheck} /> Tokens</button>
        <button className="icon-button" type="button" aria-label="Refresh secrets" title="Refresh" onClick={() => void load()} disabled={loading}><Icon icon={RefreshCw} className={loading ? 'spin' : ''} /></button>
      </header>
      {error && <div className="vault-banner error" role="alert"><p>{error}</p><button className="text-button" type="button" onClick={() => setError('')}>Dismiss</button></div>}
      {actionError && <div className="vault-banner error" role="alert"><p>{actionError}</p><button className="text-button" type="button" onClick={() => setActionError('')}>Dismiss</button></div>}
      {syncConflicts.length > 0 && <div className="vault-banner warning" role="alert"><p>Replaced dev-local {syncConflicts.length === 1 ? 'secret' : 'secrets'} with the prod copy: {syncConflicts.join(', ')}.</p><button className="text-button" type="button" onClick={() => setSyncConflicts([])}>Dismiss</button></div>}
      <div className="vault-announcement announcement" role="status">{notice}</div>

      {available === false ? <div className="vault-detail-empty"><Icon icon={CircleAlert} /><h2>Secrets unavailable</h2><p>Secrets require the Neo4j store.</p></div>
        : loading ? <div className="vault-detail-empty"><Icon icon={LoaderCircle} className="spin" /><h2>Opening secrets</h2></div>
          : <div className="vault-body">
            <aside className="vault-list" aria-label="Environments">
              <div className="vault-list-items">
                {environments.length === 0 && <p className="vault-empty">No environments yet.</p>}
                {environments.map(environment => (
                  <div key={environment.id} className={`vault-card${environment.id === selectedEnvId ? ' selected' : ''}`}>
                    <button type="button" className="secrets-card-main" onClick={() => selectEnvironment(environment.id)}>
                      <span className="vault-card-title">{environment.name}</span>
                      <span className="vault-card-sub">{environment.description || 'No description'}</span>
                    </button>
                    <div className="secrets-card-actions">
                      <button type="button" className="icon-button" aria-label={`Edit ${environment.name}`} title="Edit" onClick={() => openEnvironment(environment)}><Icon icon={Pencil} /></button>
                      <button type="button" className="icon-button" aria-label={`Delete ${environment.name}`} title="Delete" onClick={() => openDeleteEnvironment(environment)}><Icon icon={Trash2} /></button>
                    </div>
                  </div>
                ))}
              </div>
            </aside>

            <section className="vault-detail">
              {selectedEnv ? <>
                <div className="vault-detail-head">
                  <div>
                    <h2>{selectedEnv.name}</h2>
                    <p className="vault-meta">{selectedEnv.description || 'No description'}</p>
                  </div>
                  <div className="vault-detail-actions">
                    <button className="button primary" type="button" onClick={() => void openSecret()}><Icon icon={Plus} /> Add secret</button>
                    {!importBlocked && <button className="button secondary" type="button" onClick={openImport}><Icon icon={Upload} /> Import</button>}
                    <button className="button secondary" type="button" onClick={() => void openExport('dotenv')}><Icon icon={Download} /> .env</button>
                    <button className="button secondary" type="button" onClick={() => void openExport('shell')}><Icon icon={Download} /> Shell</button>
                  </div>
                </div>
                <div className="secrets-search">
                  <Icon icon={Search} />
                  <input aria-label="Search secrets" placeholder="Search secrets" value={query} onChange={event => setQuery(event.target.value)} />
                </div>
                {secretsLoading ? <div className="vault-detail-empty"><Icon icon={LoaderCircle} className="spin" /><h2>Loading secrets</h2></div>
                  : filteredSecrets.length === 0 ? <div className="vault-detail-empty"><Icon icon={KeyRound} /><h2>No secrets</h2><p>Add a key to this environment.</p></div>
                    : <div className="secrets-list">
                      {filteredSecrets.map(secret => (
                        <div key={secret.id} className="secrets-row">
                          <div className="secrets-row-main">
                            <span className="secrets-key-line">
                              <span className="secrets-key">{secret.key}</span>
                              {secret.shared && <span className="secrets-badge">Shared</span>}
                              {managedInProd(secret) && <span className="secrets-managed">Managed in prod</span>}
                            </span>
                            <span className="secrets-desc">{secret.description || '—'}</span>
                            <span className="secrets-meta">Updated {formatDate(secret.updatedAt)}</span>
                          </div>
                          <div className="secrets-row-actions">
                            <button type="button" className="icon-button" aria-label={`Reveal ${secret.key}`} title="Reveal" disabled={revealId === secret.id} onClick={() => void reveal(secret)}><Icon icon={revealId === secret.id ? LoaderCircle : Eye} className={revealId === secret.id ? 'spin' : ''} /></button>
                            <button type="button" className="icon-button" aria-label={`Edit ${secret.key}`} title={managedInProd(secret) ? 'Managed in prod' : 'Edit'} disabled={revealId === secret.id || managedInProd(secret)} onClick={() => void openSecret(secret)}><Icon icon={revealId === secret.id ? LoaderCircle : Pencil} className={revealId === secret.id ? 'spin' : ''} /></button>
                            <button type="button" className="icon-button" aria-label={`Delete ${secret.key}`} title={managedInProd(secret) ? 'Managed in prod' : 'Delete'} disabled={managedInProd(secret)} onClick={() => openDeleteSecret(secret)}><Icon icon={Trash2} /></button>
                          </div>
                        </div>
                      ))}
                    </div>}
              </> : <div className="vault-detail-empty"><Icon icon={KeyRound} /><h2>No environment selected</h2><p>Create an environment to store secrets.</p><button className="button primary" type="button" onClick={() => openEnvironment()}><Icon icon={Plus} /> New environment</button></div>}
            </section>
          </div>}

      {dialog === 'environment' && (
        <Dialog title={editingEnv ? 'Edit environment' : 'New environment'} busy={busy} onClose={closeDialog}>
          <form className="vault-form-fields" onSubmit={event => { event.preventDefault(); void saveEnvironment(); }}>
            <label htmlFor="secrets-environment-name">Name</label>
            <input id="secrets-environment-name" data-dialog-initial-focus value={envName} onChange={event => setEnvName(event.target.value)} maxLength={80} autoComplete="off" />
            <label htmlFor="secrets-environment-description">Description</label>
            <textarea id="secrets-environment-description" rows={2} value={envDescription} onChange={event => setEnvDescription(event.target.value)} maxLength={500} onKeyDown={event => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void saveEnvironment(); } }} />
            {actionError && <div className="vault-banner error" role="alert"><p>{actionError}</p></div>}
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={closeDialog} disabled={busy}>Cancel</button>
              <button type="submit" className="button primary" disabled={busy || !envName.trim()}>{busy ? <><Icon icon={LoaderCircle} className="spin" /> Saving…</> : editingEnv ? 'Save' : 'Create'}</button>
            </div>
          </form>
        </Dialog>
      )}

      {dialog === 'delete-environment' && editingEnv && (
        <Dialog title={`Delete ${editingEnv.name}?`} busy={busy} onClose={closeDialog}>
          <form className="vault-form-fields" onSubmit={event => { event.preventDefault(); void deleteEnvironment(); }}>
            <p className="vault-meta">This deletes the environment and all of its secrets.</p>
            {actionError && <div className="vault-banner error" role="alert"><p>{actionError}</p></div>}
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={closeDialog} disabled={busy}>Cancel</button>
              <button type="submit" className="button danger" disabled={busy}>{busy ? 'Deleting…' : 'Delete'}</button>
            </div>
          </form>
        </Dialog>
      )}

      {dialog === 'secret' && (
        <Dialog title={editingSecret ? 'Edit secret' : 'New secret'} busy={busy} onClose={closeDialog}>
          <form className="vault-form-fields" onSubmit={event => { event.preventDefault(); void saveSecret(); }}>
            <label htmlFor="secrets-key">Key</label>
            <input id="secrets-key" value={secretKey} onChange={event => changeSecretKey(event.target)} maxLength={128} autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="e.g. DATABASE_URL" />
            <div className="secrets-value-label">
              <label htmlFor="secrets-value">Value</label>
              <button type="button" className="text-button" onClick={() => void pasteValue()}>Paste</button>
            </div>
            <textarea
              ref={valueRef}
              id="secrets-value"
              data-dialog-initial-focus
              className="secrets-value"
              rows={8}
              value={secretValue}
              onChange={event => setSecretValue(event.target.value)}
              onPaste={event => event.stopPropagation()}
              onKeyDown={event => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void saveSecret(); } }}
              spellCheck={false}
            />
            <label htmlFor="secrets-description">Description</label>
            <input id="secrets-description" value={secretDescription} onChange={event => setSecretDescription(event.target.value)} maxLength={500} autoComplete="off" />
            {shareableSecret && (
              <label className="secrets-share">
                <input type="checkbox" checked={secretShared} onChange={event => setSecretShared(event.target.checked)} />
                Shared with dev
              </label>
            )}
            {actionError && <div className="vault-banner error" role="alert"><p>{actionError}</p></div>}
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={closeDialog} disabled={busy}>Cancel</button>
              <button type="submit" className="button primary" disabled={busy || !secretKey.trim()}>{busy ? <><Icon icon={LoaderCircle} className="spin" /> Saving…</> : editingSecret ? 'Save' : 'Add'}</button>
            </div>
          </form>
        </Dialog>
      )}

      {dialog === 'delete-secret' && editingSecret && (
        <Dialog title={`Delete ${editingSecret.key}?`} busy={busy} onClose={closeDialog}>
          <form className="vault-form-fields" onSubmit={event => { event.preventDefault(); void deleteSecret(); }}>
            <p className="vault-meta">This permanently removes the secret from {selectedEnv?.name ?? 'the environment'}.</p>
            {actionError && <div className="vault-banner error" role="alert"><p>{actionError}</p></div>}
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={closeDialog} disabled={busy}>Cancel</button>
              <button type="submit" className="button danger" disabled={busy}>{busy ? 'Deleting…' : 'Delete'}</button>
            </div>
          </form>
        </Dialog>
      )}

      {dialog === 'reveal' && revealed && (
        <Dialog title={revealed.key} busy={false} onClose={closeDialog}>
          <div className="vault-form-fields">
            <textarea className="secrets-value" rows={8} readOnly value={revealed.value} spellCheck={false} />
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={() => void copy(revealed.key, revealed.value)}><Icon icon={Copy} /> Copy value</button>
              <button type="button" className="button primary" onClick={closeDialog}>Close</button>
            </div>
          </div>
        </Dialog>
      )}

      {dialog === 'import' && selectedEnv && !importBlocked && (
        <Dialog title={`Import .env into ${selectedEnv.name}`} busy={busy} onClose={closeDialog}>
          <form className="vault-form-fields" onSubmit={event => { event.preventDefault(); void importSecrets(); }}>
            <p className="vault-meta">This replaces all secrets in this environment.</p>
            {sharedImportWarning && (
              <div className="vault-banner warning" role="alert"><p>Shared secrets that are not included below will be deleted and unshared from dev.</p></div>
            )}
            <textarea
              data-dialog-initial-focus
              className="secrets-value"
              rows={10}
              value={importText}
              onChange={event => setImportText(event.target.value)}
              onKeyDown={event => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void importSecrets(); } }}
              placeholder="KEY=value"
              spellCheck={false}
            />
            {sharedImportWarning && (
              <label className="secrets-share">
                <input type="checkbox" checked={importConfirm} onChange={event => setImportConfirm(event.target.checked)} />
                I understand shared secrets omitted here will be unshared from dev.
              </label>
            )}
            {actionError && <div className="vault-banner error" role="alert"><p>{actionError}</p></div>}
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={closeDialog} disabled={busy}>Cancel</button>
              <button type="submit" className="button primary" disabled={busy || !importText.trim() || (sharedImportWarning && !importConfirm)}>{busy ? 'Importing…' : 'Import'}</button>
            </div>
          </form>
        </Dialog>
      )}

      {dialog === 'export' && selectedEnv && (
        <Dialog title={`Export ${exportFormat === 'shell' ? 'shell' : '.env'}`} busy={false} onClose={closeDialog}>
          <div className="vault-form-fields">
            <textarea className="secrets-value" rows={12} readOnly value={exportText} spellCheck={false} />
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={() => void copy('Export', exportText)}><Icon icon={Copy} /> Copy</button>
              <button type="button" className="button primary" onClick={closeDialog}>Close</button>
            </div>
          </div>
        </Dialog>
      )}

      {dialog === 'tokens' && (
        <Dialog title="Agent tokens" subtitle="Read-only access for agents and the CLI" busy={busy} onClose={closeDialog}>
          <div className="vault-form-fields">
            {createdToken && (
              <div className="secrets-created">
                <p className="vault-meta">Copy this token now. It is shown once.</p>
                <code className="secrets-token-value">{createdToken.token}</code>
                <button type="button" className="button secondary" onClick={() => void copy('Agent token', createdToken.token)}><Icon icon={Copy} /> Copy token</button>
                {createdTokenSecret && <p className="vault-meta">Saved as <code>{createdTokenSecret.key}</code> in {createdTokenSecret.environmentName}.</p>}
              </div>
            )}
            <form className="secrets-token-create" onSubmit={event => { event.preventDefault(); void createToken(); }}>
              <label htmlFor="secrets-token-name">New token name</label>
              <input
                id="secrets-token-name"
                data-dialog-initial-focus
                value={tokenName}
                onChange={event => {
                  const name = event.target.value;
                  setTokenName(name);
                  if (!tokenSecretKeyEdited) setTokenSecretKey(tokenSecretKeyFor(name));
                }}
                maxLength={80}
                autoComplete="off"
              />
              <p className="vault-meta">Read-only: secrets, backlog, models, and graph.</p>
              <fieldset className="secrets-token-environments">
                <legend>Environments</legend>
                <label>
                  <input type="checkbox" checked={tokenEnvironmentIds.length === 0} onChange={() => setTokenEnvironmentIds([])} />
                  All environments
                </label>
                {environments.map(environment => (
                  <label key={environment.id}>
                    <input
                      type="checkbox"
                      checked={tokenEnvironmentIds.includes(environment.id)}
                      onChange={event => setTokenEnvironmentIds(current => event.target.checked ? [...current, environment.id] : current.filter(id => id !== environment.id))}
                    />
                    {environment.name}
                  </label>
                ))}
              </fieldset>
              <fieldset className="secrets-token-environments">
                <legend>Additional scopes</legend>
                {additionalScopes.map(scope => (
                  <label key={scope.value} title={scope.description}>
                    <input
                      type="checkbox"
                      checked={tokenScopes.includes(scope.value)}
                      onChange={event => setTokenScopes(current => event.target.checked ? [...current, scope.value] : current.filter(value => value !== scope.value))}
                    />
                    {scope.label} <code>{scope.value}</code>
                  </label>
                ))}
              </fieldset>
              <div className="secrets-token-save">
                <label className="secrets-token-checkbox">
                  <input type="checkbox" checked={saveTokenAsSecret} onChange={event => setSaveTokenAsSecret(event.target.checked)} />
                  Save as a Forge secret
                </label>
                {saveTokenAsSecret && <>
                  <p className="vault-meta">Stores the token encrypted so agents with read:secrets can fetch it via forge_secrets_get.</p>
                  <label htmlFor="secrets-token-secret-key">Secret key</label>
                  <input
                    id="secrets-token-secret-key"
                    value={tokenSecretKey}
                    onChange={event => { setTokenSecretKeyEdited(true); setTokenSecretKey(event.target.value); }}
                    maxLength={128}
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                  />
                  <label htmlFor="secrets-token-secret-environment">Environment</label>
                  <select id="secrets-token-secret-environment" value={tokenSecretEnvironmentId} onChange={event => setTokenSecretEnvironmentId(event.target.value)}>
                    {environments.map(environment => <option key={environment.id} value={environment.id}>{environment.name}</option>)}
                  </select>
                </>}
              </div>
              <button type="submit" className="button primary" disabled={busy || !tokenName.trim()}>{busy ? <><Icon icon={LoaderCircle} className="spin" /> Creating…</> : <><Icon icon={Plus} /> Create token</>}</button>
            </form>
            {actionError && <div className="vault-banner error" role="alert"><p>{actionError}</p></div>}
            <div className="secrets-token-list">
              {tokens.length === 0 && <p className="vault-empty">No agent tokens yet.</p>}
              {tokens.map(token => (
                <div key={token.id} className="secrets-token">
                  <div className="secrets-token-main">
                    <span className="secrets-token-name">{token.name}</span>
                    <span className="secrets-token-meta">{token.tokenPrefix}… · {token.scopes.join(', ')}</span>
                    <span className="secrets-token-meta">{environmentNames(token.environmentIds)}</span>
                    <span className="secrets-token-meta">Last used {formatDate(token.lastUsedAt)}{token.revokedAt ? ' · Revoked' : ''}</span>
                  </div>
                  <div className="secrets-row-actions">
                    {!token.revokedAt && <button type="button" className="icon-button" aria-label={`Edit scopes for ${token.name}`} title="Edit scopes" onClick={() => openEditToken(token)} disabled={busy}><Icon icon={Pencil} /></button>}
                    {!token.revokedAt && <button type="button" className="icon-button" aria-label={`Revoke ${token.name}`} title="Revoke" onClick={() => void revokeToken(token)} disabled={busy}><Icon icon={ShieldCheck} /></button>}
                    <button type="button" className="icon-button" aria-label={`Delete ${token.name}`} title="Delete" onClick={() => void deleteToken(token)} disabled={busy}><Icon icon={Trash2} /></button>
                  </div>
                </div>
              ))}
            </div>
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={closeDialog} disabled={busy}>Close</button>
            </div>
          </div>
        </Dialog>
      )}

      {dialog === 'edit-token' && editingToken && (
        <Dialog title="Edit scopes" subtitle={editingToken.name} busy={busy} onClose={cancelEditToken}>
          <form className="vault-form-fields" onSubmit={event => { event.preventDefault(); void saveTokenScopes(); }}>
            <fieldset className="secrets-token-environments">
              <legend>Scopes</legend>
              {editScopeOptions.map((scope, index) => (
                <label key={scope.value} title={scope.description || undefined}>
                  <input
                    type="checkbox"
                    data-dialog-initial-focus={index === 0 ? '' : undefined}
                    checked={editTokenScopes.includes(scope.value)}
                    onChange={event => setEditTokenScopes(current => event.target.checked ? [...current, scope.value] : current.filter(value => value !== scope.value))}
                  />
                  {scope.label} <code>{scope.value}</code>
                </label>
              ))}
            </fieldset>
            {actionError && <div className="vault-banner error" role="alert"><p>{actionError}</p></div>}
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={cancelEditToken} disabled={busy}>Cancel</button>
              <button type="submit" className="button primary" disabled={busy || editTokenScopes.length === 0}>{busy ? 'Saving…' : 'Save'}</button>
            </div>
          </form>
        </Dialog>
      )}
    </div>
  );
}
