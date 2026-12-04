import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { KeyRound, LoaderCircle, Plus, RefreshCw, ShieldCheck, UserX, Users } from 'lucide-react';import { authApi, type AuthAuditEntry, type AuthUser, type ForgeRole } from '../auth-api';
import { useAuth } from './AuthGate';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import './AdminWorkspace.css';

const roleLabels: Record<ForgeRole, string> = { owner: 'Owner', admin: 'Admin', member: 'Member', viewer: 'Viewer' };

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

function when(value: string | null) {
  if (!value) return '—';
  return new Date(value).toLocaleString();
}

function canManage(actor: AuthUser, target: AuthUser) {
  if (target.role === 'owner' || target.id === actor.id) return false;
  return actor.role === 'owner' || target.role !== 'admin';
}

function assignableRoles(actor: AuthUser): ForgeRole[] {
  return actor.role === 'owner' ? ['admin', 'member', 'viewer'] : ['member', 'viewer'];
}

function ResetPasswordDialog({ target, onClose, onDone }: { target: AuthUser; onClose: () => void; onDone: (text: string) => void }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (password !== confirm) { setError('Passwords do not match.'); return; }
    setBusy(true); setError('');
    try {
      await authApi.resetPassword(target.id, password);
      onDone(`Password reset for ${target.username}. They must change it on next sign-in.`);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  return <Dialog title={`Reset password for ${target.username}`} subtitle="Existing sessions will be revoked." onClose={onClose} busy={busy} dirty={password !== '' || confirm !== ''}>
    <form onSubmit={submit} noValidate>
      <fieldset disabled={busy}>
        <label htmlFor="reset-password">Temporary password</label>
        <input id="reset-password" data-dialog-initial-focus type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} required />
        <label htmlFor="reset-confirm" style={{ marginTop: 16 }}>Confirm password</label>
        <input id="reset-confirm" type="password" autoComplete="new-password" value={confirm} onChange={event => setConfirm(event.target.value)} required />
      </fieldset>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <div className="action-spacer" />
        <button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="button primary" disabled={busy}>{busy ? 'Resetting…' : 'Reset password'}</button>
      </div>
    </form>
  </Dialog>;
}

export function AdminWorkspace() {
  const { user } = useAuth();
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [audit, setAudit] = useState<AuthAuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState('');
  const [resetTarget, setResetTarget] = useState<AuthUser | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<ForgeRole>('member');
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const [userData, auditData] = await Promise.all([authApi.users(), authApi.audit(100)]);
      setUsers(userData.users);
      setAudit(auditData.audit);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (!user) return null;

  async function createUser(event: FormEvent) {
    event.preventDefault();
    setCreating(true); setError(''); setNotice('');
    try {
      await authApi.createUser(username, password, role);
      setUsername(''); setPassword('');
      setNotice('User created.');
      await load();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setCreating(false);
    }
  }

  async function update(target: AuthUser, patch: { role?: ForgeRole; disabled?: boolean }) {
    setBusyId(target.id); setError(''); setNotice('');
    try {
      await authApi.updateUser(target.id, patch);
      setNotice(`Updated ${target.username}.`);
      await load();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusyId('');
    }
  }

  async function revoke(target: AuthUser) {
    setBusyId(target.id); setError(''); setNotice('');
    try {
      await authApi.revokeSessions(target.id);
      setNotice(`Revoked sessions for ${target.username}.`);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusyId('');
    }
  }

  return <section className="admin-workspace" aria-labelledby="admin-title">
    <header className="admin-header">
      <div>
        <p className="eyebrow">ACCESS CONTROL</p>
        <h1 id="admin-title" tabIndex={-1}><Icon icon={ShieldCheck} /> Admin</h1>
      </div>
      <button className="button secondary" type="button" onClick={() => void load()} disabled={loading}><Icon icon={RefreshCw} /> Refresh</button>
    </header>

    <div className="admin-summary">
      <span><strong>{users.length}</strong> users</span>
      <span><strong>{users.filter(item => !item.disabled).length}</strong> active</span>
      <span><strong>{audit.length}</strong> recent events</span>
    </div>

    {error && <div className="error-banner" role="alert"><p>{error}</p><button className="text-button" onClick={() => setError('')}>Dismiss</button></div>}
    {notice && <div className="admin-notice" role="status">{notice}</div>}

    <section className="admin-panel" aria-labelledby="admin-create-title">
      <h2 id="admin-create-title"><Icon icon={Plus} /> Add user</h2>
      <form className="admin-create" onSubmit={createUser} noValidate>
        <label htmlFor="admin-new-username">Username</label>
        <input id="admin-new-username" autoComplete="off" value={username} onChange={event => setUsername(event.target.value)} required />
        <label htmlFor="admin-new-password">Temporary password</label>
        <input id="admin-new-password" type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} required />
        <label htmlFor="admin-new-role">Role</label>
        <select id="admin-new-role" value={role} onChange={event => setRole(event.target.value as ForgeRole)}>
          {assignableRoles(user).map(item => <option key={item} value={item}>{roleLabels[item]}</option>)}
        </select>
        <button className="button primary" disabled={creating}>{creating ? 'Adding…' : 'Add user'}</button>
      </form>
    </section>

    <section className="admin-panel" aria-labelledby="admin-users-title">
      <h2 id="admin-users-title"><Icon icon={Users} /> Users</h2>
      {loading ? <p className="admin-state" role="status"><Icon icon={LoaderCircle} className="admin-spin" /> Loading users…</p>
        : <div className="admin-table-wrap">
          <table className="admin-table">
            <thead><tr><th scope="col">User</th><th scope="col">Role</th><th scope="col">Status</th><th scope="col">Last sign-in</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {users.map(item => {
                const manageable = canManage(user, item);
                const busy = busyId === item.id;
                return <tr key={item.id} className={item.disabled ? 'disabled' : undefined}>
                  <td><span className="admin-username">{item.username}</span>{item.id === user.id && <span className="admin-you">you</span>}</td>
                  <td>
                    <select aria-label={`Role for ${item.username}`} value={item.role} disabled={!manageable || busy} onChange={event => void update(item, { role: event.target.value as ForgeRole })}>
                      {item.role === 'owner' ? <option value="owner">Owner</option> : assignableRoles(user).map(option => <option key={option} value={option}>{roleLabels[option]}</option>)}
                    </select>
                  </td>
                  <td>{item.disabled ? <span className="admin-status disabled">Disabled</span> : <span className="admin-status active">Active</span>}</td>
                  <td className="admin-when">{when(item.lastLoginAt)}</td>
                  <td>
                    <div className="admin-row-actions">
                      <button className="text-button" type="button" disabled={!manageable || busy} onClick={() => setResetTarget(item)}><Icon icon={KeyRound} /> Reset</button>
                      <button className="text-button" type="button" disabled={!manageable || busy} onClick={() => void revoke(item)}>Revoke sessions</button>
                      <button className="text-button" type="button" disabled={!manageable || busy} onClick={() => void update(item, { disabled: !item.disabled })}><Icon icon={UserX} /> {item.disabled ? 'Enable' : 'Disable'}</button>
                    </div>
                  </td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>}
    </section>

    <section className="admin-panel" aria-labelledby="admin-audit-title">
      <h2 id="admin-audit-title">Audit</h2>
      {audit.length === 0 ? <p className="admin-state">No events yet.</p>
        : <div className="admin-table-wrap">
          <table className="admin-table audit">
            <thead><tr><th scope="col">When</th><th scope="col">Actor</th><th scope="col">Action</th><th scope="col">Detail</th><th scope="col">IP</th></tr></thead>
            <tbody>{audit.map(entry => <tr key={entry.id}>
              <td className="admin-when">{when(entry.createdAt)}</td>
              <td>{entry.actorLabel}</td>
              <td><code>{entry.action}</code></td>
              <td>{entry.detail || '—'}</td>
              <td className="admin-when">{entry.ip || '—'}</td>
            </tr>)}</tbody>
          </table>
        </div>}
    </section>

    {resetTarget && <ResetPasswordDialog target={resetTarget} onClose={() => setResetTarget(null)} onDone={text => { setResetTarget(null); setNotice(text); void load(); }} />}
  </section>;
}
