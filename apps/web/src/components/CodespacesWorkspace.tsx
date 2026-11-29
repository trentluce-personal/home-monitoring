import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Boxes, CircleAlert, GitBranch, Globe, LoaderCircle, Maximize2, Minimize2, PanelLeftClose, PanelLeftOpen, Pencil, Play, Plus, RefreshCw, Search, Square, Trash2, X } from 'lucide-react';
import { codespacesApi, type Codespace, type GitHubRepo, type GitHubStatus } from '../codespaces-api';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import './CodespacesWorkspace.css';

type DialogKind = 'new' | 'rename' | 'delete' | null;

export function CodespacesWorkspace() {
  const [codespaces, setCodespaces] = useState<Codespace[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [github, setGithub] = useState<GitHubStatus | null>(null);
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [reposLoading, setReposLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [editing, setEditing] = useState<Codespace | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [repoFullName, setRepoFullName] = useState('');
  const [branch, setBranch] = useState('');
  const [repoQuery, setRepoQuery] = useState('');
  const [repoOpen, setRepoOpen] = useState(false);
  const [activeRepo, setActiveRepo] = useState(-1);
  const [creating, setCreating] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const [listCollapsed, setListCollapsed] = useState(() => {
    try { return localStorage.getItem('forge-codespaces-list-collapsed') === '1'; } catch { return false; }
  });
  const [fullscreen, setFullscreen] = useState(false);
  const [zoom, setZoom] = useState(() => {
    try {
      const value = Number(localStorage.getItem('forge-codespaces-zoom-v2'));
      return [1, 1.25, 1.5, 1.75, 2].includes(value) ? value : 1;
    } catch {
      return 1;
    }
  });
  const workspaceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try { localStorage.setItem('forge-codespaces-list-collapsed', listCollapsed ? '1' : '0'); } catch { /* ignore */ }
  }, [listCollapsed]);

  useEffect(() => {
    try { localStorage.setItem('forge-codespaces-zoom-v2', String(zoom)); } catch { /* ignore */ }
  }, [zoom]);

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === workspaceRef.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const selected = codespaces.find(codespace => codespace.id === selectedId) ?? null;
  const filteredRepos = useMemo(() => {
    const query = repoQuery.trim().toLowerCase();
    return query ? repos.filter(repo => repo.fullName.toLowerCase().includes(query)) : repos;
  }, [repos, repoQuery]);

  async function load() {
    setLoading(true);
    setError('');
    try {
      const [list, status] = await Promise.all([codespacesApi.list(), codespacesApi.githubStatus()]);
      setCodespaces(list.codespaces);
      setGithub(status);
      setSelectedId(current => current && list.codespaces.some(codespace => codespace.id === current) ? current : list.codespaces[0]?.id ?? '');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load codespaces.');
    } finally {
      setLoading(false);
    }
  }

  async function loadRepos() {
    if (!github?.connected || repos.length > 0) return;
    setReposLoading(true);
    try {
      const result = await codespacesApi.githubRepos();
      setRepos(result.repos);
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : 'Could not load GitHub repositories.');
    } finally {
      setReposLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);
  useEffect(() => { if (dialog === 'new') void loadRepos(); }, [dialog, github?.connected]);

  function updateCodespace(next: Codespace) {
    setCodespaces(current => current.map(codespace => codespace.id === next.id ? next : codespace));
  }

  function openDialog(kind: 'new' | 'rename' | 'delete', codespace?: Codespace) {
    setActionError('');
    setDialogError('');
    setEditing(codespace ?? null);
    setDialog(kind);
    if (kind === 'new') {
      setName('');
      setDescription('');
      setRepoFullName('');
      setBranch('');
      setRepoQuery('');
      setRepoOpen(false);
      setActiveRepo(-1);
    } else if (codespace) {
      setName(codespace.name);
      setDescription(codespace.description);
    }
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement === workspaceRef.current) await document.exitFullscreen();
      else await workspaceRef.current?.requestFullscreen();
    } catch {
      setActionError('Full screen is unavailable.');
    }
  }

  async function openCodespace(codespace: Codespace) {
    setActionError('');
    setSelectedId(codespace.id);
    if (codespace.status === 'running' && codespace.url) return;
    if (codespace.status === 'missing') {
      setActionError('The codespace container is missing. Delete and recreate it.');
      return;
    }
    setBusyId(codespace.id);
    try {
      const result = await codespacesApi.open(codespace.id);
      updateCodespace(result.codespace);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : 'Could not open the codespace.');
    } finally {
      setBusyId('');
    }
  }

  async function toggle(codespace: Codespace) {
    setActionError('');
    setBusyId(codespace.id);
    try {
      const result = codespace.status === 'running'
        ? await codespacesApi.stop(codespace.id)
        : await codespacesApi.open(codespace.id);
      updateCodespace(result.codespace);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : 'Could not change the codespace state.');
    } finally {
      setBusyId('');
    }
  }

  async function create() {
    if (!name.trim() || creating) return;
    setCreating(true);
    setDialogError('');
    try {
      const repo = repoFullName ? { fullName: repoFullName, branch: branch.trim() || undefined } : undefined;
      const result = await codespacesApi.create({ name, description, ...(repo ? { repo } : {}) });
      setCodespaces(current => [result.codespace, ...current]);
      setSelectedId(result.codespace.id);
      setDialog(null);
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : 'Could not create the codespace.');
    } finally {
      setCreating(false);
    }
  }

  async function rename() {
    if (!editing || !name.trim() || creating) return;
    setCreating(true);
    setDialogError('');
    try {
      const result = await codespacesApi.update(editing.id, { name, description });
      updateCodespace(result.codespace);
      setDialog(null);
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : 'Could not rename the codespace.');
    } finally {
      setCreating(false);
    }
  }

  async function remove() {
    if (!editing || creating) return;
    setCreating(true);
    setDialogError('');
    try {
      await codespacesApi.remove(editing.id);
      setCodespaces(current => current.filter(codespace => codespace.id !== editing.id));
      if (selectedId === editing.id) setSelectedId('');
      setDialog(null);
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : 'Could not delete the codespace.');
    } finally {
      setCreating(false);
    }
  }

  function chooseRepo(repo: GitHubRepo | null) {
    if (!repo) {
      setRepoFullName('');
      setRepoQuery('');
      setBranch('');
      setRepoOpen(false);
      return;
    }
    setRepoFullName(repo.fullName);
    setRepoQuery(repo.fullName);
    setBranch(repo.defaultBranch);
    setRepoOpen(false);
  }

  function handleRepoKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!repoOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setRepoOpen(true);
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveRepo(index => Math.min(index + 1, filteredRepos.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveRepo(index => Math.max(index - 1, -1));
    } else if (event.key === 'Enter') {
      const repo = activeRepo >= 0 ? filteredRepos[activeRepo] : undefined;
      if (repo) {
        event.preventDefault();
        chooseRepo(repo);
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setRepoOpen(false);
    }
  }

  return (
    <div className="codespaces-workspace" ref={workspaceRef}>
      <header className="codespaces-toolbar">
        <span className="codespaces-title"><Icon icon={Boxes} /> Codespaces</span>
        <span className={`codespaces-github ${github?.connected ? 'connected' : ''}`} title={github?.message}>
          <Icon icon={github?.connected ? Globe : CircleAlert} />
          {github?.connected ? `GitHub: ${github.login ?? 'connected'}` : 'GitHub not connected'}
        </span>
        <span className="codespaces-toolbar-spacer" />
        <label className="codespaces-zoom">
          <span>Zoom</span>
          <select aria-label="Codespace zoom" value={zoom} onChange={event => setZoom(Number(event.target.value))}>
            {[1, 1.25, 1.5, 1.75, 2].map(value => <option key={value} value={value}>{Math.round(value * 100)}%</option>)}
          </select>
        </label>
        <button type="button" className="button primary" onClick={() => openDialog('new')}><Icon icon={Plus} /> New codespace</button>
        <button type="button" className="icon-button" aria-label="Refresh codespaces" title="Refresh" onClick={() => void load()}><Icon icon={RefreshCw} className={loading ? 'spin' : ''} /></button>
        <button type="button" className="icon-button" aria-label={fullscreen ? 'Exit full screen' : 'Full screen'} title={fullscreen ? 'Exit full screen' : 'Full screen'} onClick={() => void toggleFullscreen()}><Icon icon={fullscreen ? Minimize2 : Maximize2} /></button>
      </header>
      {error && <div className="codespaces-inline-error" role="alert"><Icon icon={CircleAlert} /><span>{error}</span></div>}
      {actionError && <div className="codespaces-inline-error" role="alert"><Icon icon={CircleAlert} /><span>{actionError}</span><button type="button" className="text-button" onClick={() => setActionError('')}>Dismiss</button></div>}
      {loading ? <div className="codespaces-state loading" role="status"><Icon icon={LoaderCircle} className="spin" /><p>Loading codespaces…</p></div> : (
        <div className="codespaces-body">
          <aside className={`codespaces-list${listCollapsed ? ' collapsed' : ''}`} aria-label="Codespaces">
            <div className="codespaces-list-head">
              <span>{codespaces.length} {codespaces.length === 1 ? 'codespace' : 'codespaces'}</span>
              <button type="button" className="icon-button" aria-label={listCollapsed ? 'Expand codespaces list' : 'Collapse codespaces list'} title={listCollapsed ? 'Expand list' : 'Collapse list'} onClick={() => setListCollapsed(value => !value)}><Icon icon={listCollapsed ? PanelLeftOpen : PanelLeftClose} /></button>
            </div>
            <div className="codespaces-list-body">
              {codespaces.length === 0 && <p className="codespaces-empty-note">No codespaces yet.</p>}
              {codespaces.map(codespace => (
                <div key={codespace.id} className={`codespaces-card${codespace.id === selectedId ? ' selected' : ''}`}>
                  <button type="button" className="codespaces-card-main" onClick={() => void openCodespace(codespace)}>
                    <span className="codespaces-card-name">{codespace.name}</span>
                    <span className="codespaces-card-repo">
                      {codespace.repoFullName ? <><Icon icon={GitBranch} /> {codespace.repoFullName}{codespace.repoBranch ? ` · ${codespace.repoBranch}` : ''}</> : 'Empty workspace'}
                    </span>
                    <span className={`codespaces-status ${codespace.status}`}>{codespace.status}</span>
                  </button>
                  <div className="codespaces-card-actions">
                    <button type="button" className="icon-button" aria-label={codespace.status === 'running' ? `Stop ${codespace.name}` : `Start ${codespace.name}`} title={codespace.status === 'running' ? 'Stop' : 'Start'} disabled={busyId === codespace.id || codespace.status === 'missing'} onClick={() => void toggle(codespace)}>
                      <Icon icon={busyId === codespace.id ? LoaderCircle : codespace.status === 'running' ? Square : Play} className={busyId === codespace.id ? 'spin' : ''} />
                    </button>
                    <button type="button" className="icon-button" aria-label={`Edit ${codespace.name}`} title="Edit" onClick={() => openDialog('rename', codespace)}><Icon icon={Pencil} /></button>
                    <button type="button" className="icon-button" aria-label={`Delete ${codespace.name}`} title="Delete" onClick={() => openDialog('delete', codespace)}><Icon icon={Trash2} /></button>
                  </div>
                </div>
              ))}
            </div>
          </aside>
          <section className="codespaces-main">
            {selected ? (
              <>
                <div className="codespaces-main-head">
                  <span className="codespaces-main-name">{selected.name}</span>
                  <span className="codespaces-main-repo">{selected.repoFullName ?? 'Empty workspace'}{selected.repoBranch ? ` · ${selected.repoBranch}` : ''}</span>
                  <span className={`codespaces-status ${selected.status}`}>{selected.status}</span>
                  <div className="codespaces-main-actions">
                    <button type="button" className="icon-button" aria-label={selected.status === 'running' ? `Stop ${selected.name}` : `Start ${selected.name}`} title={selected.status === 'running' ? 'Stop' : 'Start'} disabled={busyId === selected.id || selected.status === 'missing'} onClick={() => void toggle(selected)}>
                      <Icon icon={busyId === selected.id ? LoaderCircle : selected.status === 'running' ? Square : Play} className={busyId === selected.id ? 'spin' : ''} />
                    </button>
                    <button type="button" className="icon-button" aria-label={`Edit ${selected.name}`} title="Edit" onClick={() => openDialog('rename', selected)}><Icon icon={Pencil} /></button>
                    <button type="button" className="icon-button" aria-label={`Delete ${selected.name}`} title="Delete" onClick={() => openDialog('delete', selected)}><Icon icon={Trash2} /></button>
                  </div>
                </div>
                {selected.status === 'running' && selected.url
                  ? <div className="codespaces-frame-wrap">
                      <iframe
                        key={`${selected.id}:${selected.url}`}
                        className="codespaces-frame"
                        src={selected.url}
                        title={`Codespace ${selected.name}`}
                        allow="clipboard-read; clipboard-write; fullscreen"
                        allowFullScreen
                        style={{ transform: `scale(${zoom})`, width: `${100 / zoom}%`, height: `${100 / zoom}%` }}
                      />
                    </div>
                  : <div className="codespaces-state" role="status">
                      <Icon icon={selected.status === 'missing' ? CircleAlert : Play} />
                      <h2>{selected.status === 'missing' ? 'Container missing' : 'Codespace stopped'}</h2>
                      <p>{selected.status === 'missing' ? 'Delete and recreate this codespace.' : 'Start it to open VS Code.'}</p>
                      {selected.status !== 'missing' && <button type="button" className="button primary" disabled={busyId === selected.id} onClick={() => void toggle(selected)}><Icon icon={Play} /> Start</button>}
                    </div>}
              </>
            ) : <div className="codespaces-state"><Icon icon={Boxes} /><h2>No codespace selected</h2><p>Create one from a GitHub repository.</p><button type="button" className="button primary" onClick={() => openDialog('new')}><Icon icon={Plus} /> New codespace</button></div>}
          </section>
        </div>
      )}
      {dialog === 'new' && (
        <Dialog title="New codespace" subtitle={github?.connected ? `GitHub: ${github.login ?? 'connected'}` : 'GitHub is not connected'} busy={creating} onClose={() => setDialog(null)}>
          <div className="codespaces-form">
            {!github?.connected && <div className="codespaces-inline-error" role="alert"><Icon icon={CircleAlert} /><span>{github?.message ?? 'Set GITHUB_TOKEN in the Forge server environment to list repositories.'}</span></div>}
            <label htmlFor="codespace-name">Name</label>
            <input id="codespace-name" data-dialog-initial-focus value={name} onChange={event => setName(event.target.value)} maxLength={80} autoComplete="off" />
            <label htmlFor="codespace-repo">Repository</label>
            <div className="codespaces-combobox" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setRepoOpen(false); }}>
              <div className="codespaces-repo-search">
                <Icon icon={Search} />
                <input
                  id="codespace-repo"
                  role="combobox"
                  aria-expanded={repoOpen}
                  aria-controls="codespace-repo-list"
                  aria-autocomplete="list"
                  placeholder={github?.connected ? 'Search repositories' : 'GitHub not connected'}
                  value={repoQuery}
                  disabled={!github?.connected}
                  autoComplete="off"
                  onFocus={() => { if (github?.connected) setRepoOpen(true); }}
                  onChange={event => {
                    setRepoQuery(event.target.value);
                    setRepoFullName('');
                    setBranch('');
                    setActiveRepo(-1);
                    setRepoOpen(true);
                  }}
                  onKeyDown={handleRepoKeyDown}
                />
                {repoQuery && <button type="button" className="icon-button" aria-label="Clear repository" onMouseDown={event => event.preventDefault()} onClick={() => chooseRepo(null)}><Icon icon={X} /></button>}
              </div>
              {repoOpen && github?.connected && (
                <div className="codespaces-repo-menu" id="codespace-repo-list" role="listbox">
                  <button type="button" role="option" aria-selected={!repoFullName} className={`codespaces-repo-option${!repoFullName ? ' active' : ''}`} onMouseDown={event => event.preventDefault()} onClick={() => chooseRepo(null)}>Empty workspace</button>
                  {reposLoading && <div className="codespaces-repo-empty"><Icon icon={LoaderCircle} className="spin" /> Loading repositories…</div>}
                  {!reposLoading && filteredRepos.length === 0 && <div className="codespaces-repo-empty">No repositories.</div>}
                  {filteredRepos.map((repo, index) => (
                    <button
                      key={repo.id}
                      type="button"
                      role="option"
                      aria-selected={repoFullName === repo.fullName}
                      className={`codespaces-repo-option${activeRepo === index ? ' active' : ''}`}
                      onMouseDown={event => event.preventDefault()}
                      onClick={() => chooseRepo(repo)}
                    >
                      <span>{repo.fullName}</span>
                      <span className="codespaces-repo-private">{repo.private ? 'Private' : 'Public'}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <label htmlFor="codespace-branch">Branch</label>
            <input id="codespace-branch" value={branch} onChange={event => setBranch(event.target.value)} placeholder="main" disabled={!repoFullName} autoComplete="off" />
            <label htmlFor="codespace-description">Description</label>
            <textarea id="codespace-description" rows={2} value={description} onChange={event => setDescription(event.target.value)} maxLength={500} />
            {dialogError && <div className="codespaces-inline-error" role="alert"><Icon icon={CircleAlert} /><span>{dialogError}</span></div>}
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={() => setDialog(null)} disabled={creating}>Cancel</button>
              <button type="button" className="button primary" onClick={() => void create()} disabled={creating || !name.trim()}>{creating ? <><Icon icon={LoaderCircle} className="spin" /> Creating…</> : 'Create'}</button>
            </div>
          </div>
        </Dialog>
      )}
      {dialog === 'rename' && editing && (
        <Dialog title="Edit codespace" busy={creating} onClose={() => setDialog(null)}>
          <div className="codespaces-form">
            <label htmlFor="codespace-rename">Name</label>
            <input id="codespace-rename" data-dialog-initial-focus value={name} onChange={event => setName(event.target.value)} maxLength={80} autoComplete="off" />
            <label htmlFor="codespace-description-edit">Description</label>
            <textarea id="codespace-description-edit" rows={2} value={description} onChange={event => setDescription(event.target.value)} maxLength={500} />
            {dialogError && <div className="codespaces-inline-error" role="alert"><Icon icon={CircleAlert} /><span>{dialogError}</span></div>}
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={() => setDialog(null)} disabled={creating}>Cancel</button>
              <button type="button" className="button primary" onClick={() => void rename()} disabled={creating || !name.trim()}>{creating ? <><Icon icon={LoaderCircle} className="spin" /> Saving…</> : 'Save'}</button>
            </div>
          </div>
        </Dialog>
      )}
      {dialog === 'delete' && editing && (
        <Dialog title={`Delete ${editing.name}?`} busy={creating} onClose={() => setDialog(null)}>
          <div className="codespaces-form">
            <p className="codespaces-warning">This deletes the container and its workspace, code-server, and OpenCode volumes.</p>
            {dialogError && <div className="codespaces-inline-error" role="alert"><Icon icon={CircleAlert} /><span>{dialogError}</span></div>}
            <div className="dialog-actions">
              <button type="button" className="button secondary" onClick={() => setDialog(null)} disabled={creating}>Cancel</button>
              <button type="button" className="button danger" onClick={() => void remove()} disabled={creating}>{creating ? <><Icon icon={LoaderCircle} className="spin" /> Deleting…</> : 'Delete'}</button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
