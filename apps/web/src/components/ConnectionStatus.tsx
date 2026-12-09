import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

type State = 'checking' | 'connected' | 'disconnected' | 'sqlite' | 'unavailable';

export function ConnectionStatus() {
  const [state, setState] = useState<State>('checking');
  const [environment, setEnvironment] = useState<string | null>(null);
  const busy = useRef(false);

  async function check() {
    if (busy.current) return;
    busy.current = true;
    try {
      const status = await api.status();
      setState(status.store === 'sqlite' ? 'sqlite' : status.graph === 'connected' ? 'connected' : 'disconnected');
      setEnvironment(status.environment ?? null);
    } catch {
      setState('unavailable');
    } finally {
      busy.current = false;
    }
  }

  useEffect(() => {
    void check();
    const timer = window.setInterval(() => void check(), 30_000);
    const onVisible = () => { if (!document.hidden) void check(); };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const label = state === 'connected' ? 'Neo4j connected' : state === 'disconnected' ? 'Neo4j disconnected' : state === 'sqlite' ? 'SQLite store' : state === 'unavailable' ? 'Server unavailable' : 'Checking connection';

  return <div className={`connection-status ${state}`} role="status" aria-live="polite">
    <span className="connection-dot" aria-hidden="true" />
    <span>{label}</span>
    {environment === 'dev' && <span className="environment-badge">DEV</span>}
  </div>;
}
