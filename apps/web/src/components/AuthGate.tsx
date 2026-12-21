import { createContext, useCallback, useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { LoaderCircle, ShieldCheck } from 'lucide-react';
import { authApi, type AuthStatus, type AuthUser } from '../auth-api';
import { Icon } from './Icon';
import './AuthScreens.css';

interface AuthContextValue {
  user: AuthUser | null;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue>({ user: null, signOut: async () => {} });

export function useAuth(): AuthContextValue {
  return useContext(AuthContext);
}

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

function AuthFrame({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return <main className="auth-screen">
    <section className="auth-card" aria-labelledby="auth-title">
      <div className="auth-brand"><img src="/forge-logo.svg" alt="" /><span><span>The</span> Forge</span></div>
      <h1 id="auth-title">{title}</h1>
      {subtitle && <p className="auth-subtitle">{subtitle}</p>}
      {children}
    </section>
  </main>;
}

function SetupForm({ onDone }: { onDone: (user: AuthUser) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (password !== confirm) { setError('Passwords do not match.'); return; }
    setBusy(true); setError('');
    try { onDone((await authApi.setup(username, password)).user); }
    catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  return <AuthFrame title="Set up Forge" subtitle="Create the owner account for this workspace.">
    <form className="auth-form" onSubmit={submit} noValidate>
      <label htmlFor="setup-username">Username</label>
      <input id="setup-username" autoComplete="username" autoFocus value={username} onChange={event => setUsername(event.target.value)} required />
      <label htmlFor="setup-password">Password</label>
      <input id="setup-password" type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} required />
      <label htmlFor="setup-confirm">Confirm password</label>
      <input id="setup-confirm" type="password" autoComplete="new-password" value={confirm} onChange={event => setConfirm(event.target.value)} required />
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="button primary" disabled={busy}>{busy ? 'Creating account…' : 'Create owner account'}</button>
    </form>
  </AuthFrame>;
}

function LoginForm({ onDone }: { onDone: (user: AuthUser) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError('');
    try { onDone((await authApi.login(username, password)).user); }
    catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  return <AuthFrame title="Sign in" subtitle="Welcome back to the workbench.">
    <form className="auth-form" onSubmit={submit} noValidate>
      <label htmlFor="login-username">Username</label>
      <input id="login-username" autoComplete="username" autoFocus value={username} onChange={event => setUsername(event.target.value)} required />
      <label htmlFor="login-password">Password</label>
      <input id="login-password" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required />
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="button primary" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
    </form>
  </AuthFrame>;
}

function ChangePasswordForm({ user, onDone, signOut }: { user: AuthUser; onDone: (user: AuthUser) => void; signOut: () => Promise<void> }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (newPassword !== confirm) { setError('Passwords do not match.'); return; }
    setBusy(true); setError('');
    try { onDone((await authApi.changePassword(currentPassword, newPassword)).user); }
    catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  return <AuthFrame title="Choose a new password" subtitle={`Signed in as ${user.username}.`}>
    <form className="auth-form" onSubmit={submit} noValidate>
      <label htmlFor="change-current">Current password</label>
      <input id="change-current" type="password" autoComplete="current-password" autoFocus value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} required />
      <label htmlFor="change-new">New password</label>
      <input id="change-new" type="password" autoComplete="new-password" value={newPassword} onChange={event => setNewPassword(event.target.value)} required />
      <label htmlFor="change-confirm">Confirm new password</label>
      <input id="change-confirm" type="password" autoComplete="new-password" value={confirm} onChange={event => setConfirm(event.target.value)} required />
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="auth-actions">
        <button type="button" className="text-button" disabled={busy} onClick={() => void signOut()}>Sign out</button>
        <button className="button primary" disabled={busy}>{busy ? 'Saving…' : 'Update password'}</button>
      </div>
    </form>
  </AuthFrame>;
}

export function AuthGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const next = await authApi.status();
      setStatus(next);
      setUser(next.user);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const signOut = useCallback(async () => {
    try { await authApi.logout(); }
    finally { setUser(null); }
  }, []);

  if (loading) {
    return <AuthFrame title="Opening Forge">
      <p className="auth-status" role="status"><Icon icon={LoaderCircle} className="auth-spin" /> Checking your session…</p>
    </AuthFrame>;
  }
  if (error) {
    return <AuthFrame title="Can’t reach Forge" subtitle={error}>
      <button className="button primary" onClick={() => void load()}>Try again</button>
    </AuthFrame>;
  }
  if (!status?.enabled) {
    return <AuthContext.Provider value={{ user: null, signOut }}>{children}</AuthContext.Provider>;
  }
  if (status.setupRequired && !user) return <SetupForm onDone={setUser} />;
  if (!user) return <LoginForm onDone={setUser} />;
  if (user.mustChangePassword) return <ChangePasswordForm user={user} onDone={setUser} signOut={signOut} />;
  return <AuthContext.Provider value={{ user, signOut }}>{children}</AuthContext.Provider>;
}

export function AuthBadge() {
  const { user, signOut } = useAuth();
  if (!user) return null;
  return <div className="auth-badge">
    <span className="auth-badge-name"><Icon icon={ShieldCheck} />{user.username}</span>
    <span className="auth-badge-role">{user.role}</span>
    <button className="text-button" type="button" onClick={() => void signOut()}>Sign out</button>
  </div>;
}
