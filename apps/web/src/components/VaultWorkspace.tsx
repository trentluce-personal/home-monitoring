import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  CircleAlert,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  LoaderCircle,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { vaultApi, VaultApiError, type VaultEntry, type VaultEntryInput, type VaultStatus } from '../vault-api';
import { useLive } from '../live';
import './VaultWorkspace.css';

type Phase = 'loading' | 'setup' | 'locked' | 'unlocked' | 'unavailable' | 'error';
type DialogKind = 'entry' | 'delete' | 'password' | null;

function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

function isLocked(cause: unknown) {
  return cause instanceof VaultApiError && cause.status === 423;
}

function safeHref(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

type PasswordSets = { lower: boolean; upper: boolean; digits: boolean; symbols: boolean };

function generatePassword(length: number, options: PasswordSets) {
  const sets = [
    options.lower ? 'abcdefghijkmnopqrstuvwxyz' : '',
    options.upper ? 'ABCDEFGHJKLMNPQRSTUVWXYZ' : '',
    options.digits ? '23456789' : '',
    options.symbols ? '!@#$%^&*()-_=+[]{}' : '',
  ].filter(Boolean);
  if (!sets.length) return '';
  const all = sets.join('');
  const random = (max: number) => {
    const values = new Uint32Array(1);
    crypto.getRandomValues(values);
    return values[0]! % max;
  };
  const characters = sets.map(set => set[random(set.length)]!);
  while (characters.length < length) characters.push(all[random(all.length)]!);
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const swap = random(index + 1);
    [characters[index], characters[swap]] = [characters[swap]!, characters[index]!];
  }
  return characters.join('');
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
}

export function VaultWorkspace() {
  const [phase, setPhase] = useState<Phase>('loading');
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [entries, setEntries] = useState<VaultEntry[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [query, setQuery] = useState('');
  const [gateError, setGateError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [editing, setEditing] = useState<VaultEntry | null>(null);
  const [activity, setActivity] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [lockAt, setLockAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const live = useLive('vault');
  const mounted = useRef(true);
  const clipboardTimer = useRef<number | null>(null);

  const filtered = useMemo(() => {
    const value = query.trim().toLowerCase();
    return value
      ? entries.filter(entry => [entry.title, entry.username, entry.url].some(field => field.toLowerCase().includes(value)))
      : entries;
  }, [entries, query]);
  const selected = entries.find(entry => entry.id === selectedId) ?? null;

  useEffect(() => {
    mounted.current = true;
    void initialize();
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (live === 0) return;
    if (phase === 'unlocked') void loadEntries();
    else void initialize();
  }, [live]);

  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(''), 4000);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  useEffect(() => { setRevealed(false); }, [selectedId]);

  useEffect(() => {
    if (phase !== 'unlocked') { setLockAt(0); return; }
    const timeoutMs = status?.idleTimeoutMs ?? 15 * 60 * 1000;
    setLockAt(Date.now() + timeoutMs);
    const timeout = window.setTimeout(() => void lockVault(), timeoutMs);
    return () => window.clearTimeout(timeout);
  }, [phase, activity, status?.idleTimeoutMs]);

  useEffect(() => {
    if (phase !== 'unlocked' || !lockAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [phase, lockAt]);

  useEffect(() => () => {
    if (clipboardTimer.current) window.clearTimeout(clipboardTimer.current);
  }, []);

  async function initialize() {
    setPhase('loading');
    setLoadError('');
    try {
      const next = await vaultApi.status();
      if (!mounted.current) return;
      setStatus(next);
      if (!next.available) setPhase('unavailable');
      else if (!next.configured) setPhase('setup');
      else if (!next.unlocked) setPhase('locked');
      else await loadEntries();
    } catch (cause) {
      if (!mounted.current) return;
      setLoadError(message(cause, 'Could not open the password vault.'));
      setPhase('error');
    }
  }

  async function loadEntries() {
    try {
      const result = await vaultApi.entries();
      if (!mounted.current) return;
      setEntries(result.entries);
      setSelectedId(current => result.entries.some(entry => entry.id === current) ? current : result.entries[0]?.id ?? '');
      setPhase('unlocked');
      setLoadError('');
    } catch (cause) {
      if (!mounted.current) return;
      if (isLocked(cause)) {
        setPhase('locked');
        setEntries([]);
        setSelectedId('');
        setGateError('The vault locked after inactivity. Unlock it to continue.');
        setStatus(current => current ? { ...current, unlocked: false } : current);
        return;
      }
      setLoadError(message(cause, 'Could not load vault entries.'));
      setPhase('error');
    }
  }

  async function lockVault() {
    try { await vaultApi.lock(); } catch { /* Hiding local secrets still takes priority. */ }
    if (!mounted.current) return;
    setLockAt(0);
    setEntries([]);
    setSelectedId('');
    setRevealed(false);
    setDialog(null);
    setEditing(null);
    setPhase('locked');
    setGateError('');
    setStatus(current => current ? { ...current, unlocked: false } : current);
  }

  function handleFailure(cause: unknown, fallback: string) {
    if (isLocked(cause)) {
      setLockAt(0);
      setEntries([]);
      setSelectedId('');
      setRevealed(false);
      setDialog(null);
      setEditing(null);
      setPhase('locked');
      setGateError('The vault locked after inactivity. Unlock it to continue.');
      setStatus(current => current ? { ...current, unlocked: false } : current);
      return;
    }
    setActionError(message(cause, fallback));
  }

  async function keepAlive() {
    try {
      const next = await vaultApi.touch();
      if (!mounted.current) return;
      setStatus(next);
      setActivity(value => value + 1);
    } catch (cause) {
      handleFailure(cause, 'Could not keep the vault unlocked.');
    }
  }

  async function copy(label: string, value: string) {
    if (!value) return;
    setActionError('');
    try {
      if (!navigator.clipboard) throw new Error('Clipboard access is unavailable.');
      await navigator.clipboard.writeText(value);
      setNotice(`${label} copied. Clipboard clears in 30 seconds.`);
      if (clipboardTimer.current) window.clearTimeout(clipboardTimer.current);
      clipboardTimer.current = window.setTimeout(() => {
        navigator.clipboard?.writeText('').catch(() => {});
        clipboardTimer.current = null;
      }, 30_000);
    } catch (cause) {
      setActionError(message(cause, 'Could not copy to the clipboard.'));
    }
  }

  function saved(entry: VaultEntry) {
    const exists = entries.some(item => item.id === entry.id);
    setEntries(current => (exists ? current.map(item => item.id === entry.id ? entry : item) : [...current, entry])
      .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id)));
    setSelectedId(entry.id);
    setDialog(null);
    setEditing(null);
    setNotice(exists ? 'Entry updated.' : 'Entry added.');
  }

  function removed(id: string) {
    const remaining = entries.filter(entry => entry.id !== id);
    setEntries(remaining);
    setSelectedId(current => current === id ? remaining[0]?.id ?? '' : current);
    setDialog(null);
    setNotice('Entry deleted.');
  }

  function markActivity() {
    setActivity(value => value + 1);
  }

  return (
    <div className="vault-workspace" onPointerDown={markActivity} onKeyDown={markActivity}>
      <header className="vault-toolbar">
        <span className="vault-title"><Icon icon={KeyRound} /> Password vault</span>
        {phase === 'unlocked' && <span className="vault-count">{entries.length} {entries.length === 1 ? 'entry' : 'entries'}</span>}
        <div className="vault-toolbar-spacer" />
        {phase === 'unlocked' && <>
          <button className="button secondary" type="button" onClick={() => { setEditing(null); setDialog('entry'); }}><Icon icon={Plus} /> New entry</button>
          <button className="button secondary" type="button" onClick={() => setDialog('password')}><Icon icon={KeyRound} /> Master password</button>
          <button className="button secondary" type="button" onClick={() => void lockVault()}><Icon icon={Lock} /> Lock</button>
        </>}
      </header>
      {actionError && <div className="vault-banner error" role="alert"><p>{actionError}</p><button className="text-button" type="button" onClick={() => setActionError('')}>Dismiss</button></div>}
      <div className="vault-announcement announcement" role="status">{notice}</div>
      {phase === 'unlocked' && lockAt > 0 && lockAt - now <= 60_000 && <div className="vault-lock-warning" role="status">
        <Icon icon={Lock} />
        <p>Locking in {Math.max(0, Math.ceil((lockAt - now) / 1000))}s.</p>
        <button className="text-button" type="button" onClick={() => void keepAlive()}>Stay unlocked</button>
      </div>}
      {phase === 'loading' && <Gate icon={LoaderCircle} title="Opening the vault" description="Checking your master password and stored entries…" busy />}
      {phase === 'unavailable' && <Gate icon={CircleAlert} title="Neo4j is required" description="The password vault stores encrypted entries in Neo4j. Configure the Neo4j backlog store, then try again." onRetry={() => void initialize()} />}
      {phase === 'error' && <Gate icon={CircleAlert} title="Let’s reconnect" description={loadError} error onRetry={() => void initialize()} />}
      {phase === 'setup' && <SetupForm onDone={next => { setStatus(next); void loadEntries(); }} />}
      {phase === 'locked' && <UnlockForm configured={status?.configured ?? true} initialError={gateError} onDone={next => { setStatus(next); void loadEntries(); }} onConfigure={() => setPhase('setup')} />}
      {phase === 'unlocked' && <div className="vault-body">
        <aside className="vault-list" aria-label="Vault entries">
          <div className="vault-search">
            <Icon icon={Search} />
            <label htmlFor="vault-search" className="sr-only">Search vault entries</label>
            <input id="vault-search" type="search" placeholder="Search entries…" value={query} onChange={event => setQuery(event.target.value)} />
          </div>
          <div className="vault-list-items">
            {filtered.map(entry => <button key={entry.id} type="button" className={`vault-card${entry.id === selectedId ? ' selected' : ''}`} aria-current={entry.id === selectedId ? 'true' : undefined} onClick={() => setSelectedId(entry.id)}>
              <span className="vault-card-title">{entry.title}</span>
              {entry.username && <span className="vault-card-sub">{entry.username}</span>}
            </button>)}
            {filtered.length === 0 && <p className="vault-empty">{entries.length ? 'No entries match your search.' : 'No entries yet.'}</p>}
          </div>
        </aside>
        <section className="vault-detail" aria-label="Entry details">
          {selected ? <>
            <div className="vault-detail-head">
              <h2>{selected.title}</h2>
              <div className="vault-detail-actions">
                <button className="button secondary" type="button" onClick={() => { setEditing(selected); setDialog('entry'); }}><Icon icon={Pencil} /> Edit</button>
                <button className="button danger-text" type="button" onClick={() => { setEditing(selected); setDialog('delete'); }}><Icon icon={Trash2} /> Delete</button>
              </div>
            </div>
            <div className="vault-fields">
              <Field label="Username">
                {selected.username ? <>
                  <span className="vault-value">{selected.username}</span>
                  <button className="icon-button" type="button" aria-label="Copy username" title="Copy username" onClick={() => void copy('Username', selected.username)}><Icon icon={Copy} /></button>
                </> : <span className="vault-empty-value">No username saved.</span>}
              </Field>
              <Field label="Password">
                {selected.password ? <>
                  <span className="vault-value vault-secret">{revealed ? selected.password : '••••••••••••'}</span>
                  <button className="icon-button" type="button" aria-label={revealed ? 'Hide password' : 'Show password'} title={revealed ? 'Hide password' : 'Show password'} onClick={() => setRevealed(value => !value)}><Icon icon={revealed ? EyeOff : Eye} /></button>
                  <button className="icon-button" type="button" aria-label="Copy password" title="Copy password" onClick={() => void copy('Password', selected.password)}><Icon icon={Copy} /></button>
                </> : <span className="vault-empty-value">No password saved.</span>}
              </Field>
              <Field label="URL">
                {selected.url ? <>
                  {safeHref(selected.url)
                    ? <a className="vault-value vault-link" href={safeHref(selected.url)!} target="_blank" rel="noreferrer">{selected.url}<Icon icon={ExternalLink} /></a>
                    : <span className="vault-value">{selected.url}</span>}
                  <button className="icon-button" type="button" aria-label="Copy URL" title="Copy URL" onClick={() => void copy('URL', selected.url)}><Icon icon={Copy} /></button>
                </> : <span className="vault-empty-value">No URL saved.</span>}
              </Field>
              <Field label="Notes">
                {selected.notes ? <p className="vault-value vault-notes">{selected.notes}</p> : <span className="vault-empty-value">No notes saved.</span>}
              </Field>
              <p className="vault-meta">Created {formatDate(selected.createdAt)} · Updated {formatDate(selected.updatedAt)}</p>
            </div>
          </> : <div className="vault-detail-empty">
            <span className="vault-gate-icon"><Icon icon={ShieldCheck} /></span>
            <h2>{entries.length ? 'Select an entry' : 'Your vault is ready'}</h2>
            <p>{entries.length ? 'Choose an entry from the list to view its details.' : 'Add your first credential. Everything is encrypted with your master password.'}</p>
            <button className="button primary" type="button" onClick={() => { setEditing(null); setDialog('entry'); }}><Icon icon={Plus} /> New entry</button>
          </div>}
        </section>
      </div>}
      {dialog === 'entry' && <EntryForm entry={editing ?? undefined} onClose={() => { setDialog(null); setEditing(null); }} onSaved={saved} onError={handleFailure} />}
      {dialog === 'delete' && editing && <DeleteEntry entry={editing} onClose={() => { setDialog(null); setEditing(null); }} onDeleted={() => removed(editing.id)} onError={handleFailure} />}
      {dialog === 'password' && <ChangePassword onClose={() => setDialog(null)} onSaved={() => { setDialog(null); setNotice('Master password changed.'); }} onError={handleFailure} />}
    </div>
  );
}

function Gate({ icon, title, description, busy = false, error = false, onRetry }: {
  icon: typeof KeyRound;
  title: string;
  description: string;
  busy?: boolean;
  error?: boolean;
  onRetry?: () => void;
}) {
  return <div className="vault-gate">
    <div className={`vault-gate-card${error ? ' error' : ''}`}>
      <span className="vault-gate-icon"><Icon icon={icon} className={busy ? 'vault-spin' : ''} /></span>
      <h2>{title}</h2>
      <p>{description}</p>
      {onRetry && <button className="button primary" type="button" onClick={onRetry}><Icon icon={RefreshCw} /> Try again</button>}
    </div>
  </div>;
}

function SetupForm({ onDone }: { onDone: (status: VaultStatus) => void }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    if (password.length < 8) { setError('Use at least 8 characters.'); document.getElementById('vault-master-password')?.focus(); return; }
    if (password !== confirm) { setError('The passwords do not match.'); document.getElementById('vault-master-confirm')?.focus(); return; }
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const next = await vaultApi.setup(password);
      onDone(next);
    } catch (cause) {
      setError(message(cause, 'Could not create the vault.'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <div className="vault-gate">
    <form className="vault-gate-card" onSubmit={submit} noValidate>
      <span className="vault-gate-icon"><Icon icon={ShieldCheck} /></span>
      <h2>Create your vault</h2>
      <p>Choose a master password. It encrypts every entry and is never stored. There is no recovery if you forget it.</p>
      <fieldset disabled={busy} className="vault-gate-form">
        <div><label htmlFor="vault-master-password">Master password</label><input id="vault-master-password" type="password" autoComplete="new-password" data-dialog-initial-focus value={password} onChange={event => { setPassword(event.target.value); setError(''); }} /></div>
        <div><label htmlFor="vault-master-confirm">Confirm master password</label><input id="vault-master-confirm" type="password" autoComplete="new-password" value={confirm} onChange={event => { setConfirm(event.target.value); setError(''); }} /></div>
        <p className="vault-gate-hint">At least 8 characters.</p>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="button primary" aria-disabled={busy}>{busy ? 'Creating…' : 'Create vault'}</button>
      </fieldset>
    </form>
  </div>;
}

function UnlockForm({ configured, initialError, onDone, onConfigure }: {
  configured: boolean;
  initialError: string;
  onDone: (status: VaultStatus) => void;
  onConfigure: () => void;
}) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);
  const pending = useRef(false);

  useEffect(() => { setError(initialError); }, [initialError]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    if (!password) { setError('Enter your master password.'); document.getElementById('vault-unlock-password')?.focus(); return; }
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const next = await vaultApi.unlock(password);
      onDone(next);
    } catch (cause) {
      if (cause instanceof VaultApiError && cause.status === 409) { onConfigure(); return; }
      setError(message(cause, 'Could not unlock the vault.'));
      document.getElementById('vault-unlock-password')?.focus();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <div className="vault-gate">
    <form className="vault-gate-card" onSubmit={submit} noValidate>
      <span className="vault-gate-icon"><Icon icon={Lock} /></span>
      <h2>{configured ? 'Unlock your vault' : 'Create your vault'}</h2>
      <p>{configured ? 'Enter your master password to decrypt your entries.' : 'Set a master password before adding entries.'}</p>
      {configured ? <fieldset disabled={busy} className="vault-gate-form">
        <div><label htmlFor="vault-unlock-password">Master password</label><input id="vault-unlock-password" type="password" autoComplete="current-password" data-dialog-initial-focus value={password} onChange={event => { setPassword(event.target.value); setError(''); }} /></div>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="button primary" aria-disabled={busy}>{busy ? 'Unlocking…' : 'Unlock vault'}</button>
      </fieldset> : <button className="button primary" type="button" onClick={onConfigure}>Create vault</button>}
    </form>
  </div>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="vault-field"><span className="vault-field-label">{label}</span><div className="vault-field-value">{children}</div></div>;
}

function EntryForm({ entry, onClose, onSaved, onError }: {
  entry?: VaultEntry;
  onClose: () => void;
  onSaved: (entry: VaultEntry) => void;
  onError: (cause: unknown, fallback: string) => void;
}) {
  const initial = useRef<VaultEntryInput>({
    title: entry?.title ?? '',
    username: entry?.username ?? '',
    password: entry?.password ?? '',
    url: entry?.url ?? '',
    notes: entry?.notes ?? '',
  }).current;
  const [draft, setDraft] = useState(initial);
  const [length, setLength] = useState(20);
  const [sets, setSets] = useState<PasswordSets>({ lower: true, upper: true, digits: true, symbols: true });
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldError, setFieldError] = useState('');
  const pending = useRef(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);

  function set<K extends keyof VaultEntryInput>(key: K, value: VaultEntryInput[K]) {
    setDraft(current => ({ ...current, [key]: value }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    if (!draft.title.trim()) {
      setFieldError('Enter a title.');
      document.getElementById('vault-entry-title')?.focus();
      return;
    }
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const input = { ...draft, title: draft.title.trim() };
      const result = entry ? await vaultApi.update(entry.id, input) : await vaultApi.create(input);
      onSaved(result.entry);
    } catch (cause) {
      if (isLocked(cause)) onError(cause, 'Could not save this entry.');
      setError(message(cause, 'Could not save this entry.'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <Dialog title={entry ? 'Edit entry' : 'New entry'} subtitle={entry ? 'Update the details for this credential.' : 'Keep a credential close at hand.'} busy={busy} dirty={dirty} onClose={onClose}>
    <form onSubmit={submit} noValidate>
      <fieldset disabled={busy} className="vault-form-fields">
        <div><label htmlFor="vault-entry-title">Title</label><input id="vault-entry-title" data-dialog-initial-focus maxLength={200} value={draft.title} onChange={event => { set('title', event.target.value); setFieldError(''); }} placeholder="e.g. Home router" aria-invalid={fieldError ? true : undefined} aria-describedby={fieldError ? 'vault-entry-title-error' : undefined} /></div>
        <div><label htmlFor="vault-entry-username">Username <span className="label-hint">optional</span></label><input id="vault-entry-username" maxLength={200} autoComplete="off" value={draft.username} onChange={event => set('username', event.target.value)} /></div>
        <div>
          <label htmlFor="vault-entry-password">Password <span className="label-hint">optional</span></label>
          <div className="vault-password-row">
            <input id="vault-entry-password" type={show ? 'text' : 'password'} maxLength={2000} autoComplete="new-password" value={draft.password} onChange={event => set('password', event.target.value)} />
            <button className="icon-button" type="button" aria-label={show ? 'Hide password' : 'Show password'} title={show ? 'Hide password' : 'Show password'} onClick={() => setShow(value => !value)}><Icon icon={show ? EyeOff : Eye} /></button>
          </div>
          <div className="vault-generator">
            <label htmlFor="vault-generator-length">Length</label>
            <input id="vault-generator-length" type="number" min={8} max={64} value={length} onChange={event => setLength(Math.min(64, Math.max(8, Number(event.target.value) || 8)))} />
            <button className="button secondary" type="button" disabled={!Object.values(sets).some(Boolean)} onClick={() => { set('password', generatePassword(length, sets)); setShow(true); }}>Generate</button>
          </div>
          <div className="vault-generator-options">
            {(['lower', 'upper', 'digits', 'symbols'] as const).map(key => <label key={key} className="vault-generator-option">
              <input type="checkbox" checked={sets[key]} onChange={event => setSets(current => ({ ...current, [key]: event.target.checked }))} />
              {key === 'lower' ? 'Lowercase' : key === 'upper' ? 'Uppercase' : key === 'digits' ? 'Digits' : 'Symbols'}
            </label>)}
          </div>
        </div>
        <div><label htmlFor="vault-entry-url">URL <span className="label-hint">optional</span></label><input id="vault-entry-url" type="url" maxLength={2000} autoComplete="off" value={draft.url} onChange={event => set('url', event.target.value)} placeholder="https://" /></div>
        <div><label htmlFor="vault-entry-notes">Notes <span className="label-hint">optional</span></label><textarea id="vault-entry-notes" rows={4} maxLength={5000} value={draft.notes} onChange={event => set('notes', event.target.value)} /></div>
      </fieldset>
      {fieldError && <p className="form-error" role="alert" id="vault-entry-title-error">{fieldError}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <div className="action-spacer" />
        <button className="button secondary" type="button" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="button primary" aria-disabled={busy}>{busy ? 'Saving…' : entry ? 'Save changes' : 'Add entry'}</button>
      </div>
    </form>
  </Dialog>;
}

function DeleteEntry({ entry, onClose, onDeleted, onError }: {
  entry: VaultEntry;
  onClose: () => void;
  onDeleted: () => void;
  onError: (cause: unknown, fallback: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);

  async function remove() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await vaultApi.remove(entry.id);
      onDeleted();
    } catch (cause) {
      if (isLocked(cause)) onError(cause, 'Could not delete this entry.');
      setError(message(cause, 'Could not delete this entry.'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <Dialog title="Delete this entry?" onClose={onClose} busy={busy}>
    <p className="delete-description">“<strong>{entry.title}</strong>” will be permanently deleted. This cannot be undone.</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="dialog-actions">
      <div className="action-spacer" />
      <button className="button secondary" type="button" disabled={busy} onClick={onClose}>Cancel</button>
      <button className="button danger" type="button" disabled={busy} onClick={() => void remove()}>{busy ? 'Deleting…' : 'Delete entry'}</button>
    </div>
  </Dialog>;
}

function ChangePassword({ onClose, onSaved, onError }: {
  onClose: () => void;
  onSaved: () => void;
  onError: (cause: unknown, fallback: string) => void;
}) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    if (!currentPassword) { setError('Enter your current master password.'); return; }
    if (newPassword.length < 8) { setError('Use at least 8 characters for the new master password.'); return; }
    if (newPassword !== confirm) { setError('The new passwords do not match.'); return; }
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await vaultApi.changePassword(currentPassword, newPassword);
      onSaved();
    } catch (cause) {
      if (isLocked(cause)) onError(cause, 'Could not change the master password.');
      setError(message(cause, 'Could not change the master password.'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <Dialog title="Change master password" subtitle="Every entry will be re-encrypted with the new password." busy={busy} dirty={Boolean(currentPassword || newPassword || confirm)} onClose={onClose}>
    <form onSubmit={submit} noValidate>
      <fieldset disabled={busy} className="vault-form-fields">
        <div><label htmlFor="vault-current-password">Current master password</label><input id="vault-current-password" type="password" autoComplete="current-password" data-dialog-initial-focus value={currentPassword} onChange={event => { setCurrentPassword(event.target.value); setError(''); }} /></div>
        <div><label htmlFor="vault-new-password">New master password</label><input id="vault-new-password" type="password" autoComplete="new-password" value={newPassword} onChange={event => { setNewPassword(event.target.value); setError(''); }} /></div>
        <div><label htmlFor="vault-confirm-password">Confirm new master password</label><input id="vault-confirm-password" type="password" autoComplete="new-password" value={confirm} onChange={event => { setConfirm(event.target.value); setError(''); }} /></div>
      </fieldset>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <div className="action-spacer" />
        <button className="button secondary" type="button" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="button primary" aria-disabled={busy}>{busy ? 'Changing…' : 'Change password'}</button>
      </div>
    </form>
  </Dialog>;
}
