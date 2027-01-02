import { lazy, Suspense, useEffect, useState } from 'react';
import { api } from '../api';
import { useAuth } from './AuthGate';
import './CentralChats.css';

const AgentWorkspaces = lazy(() => import('./AgentWorkspaces').then(module => ({ default: module.AgentWorkspaces })));
const CentralChats = lazy(() => import('./CentralChats').then(module => ({ default: module.CentralChats })));
const KEY = 'home-monitoring-agents-view';

/** The Agents tab. With central sessions on, owners and admins can switch to chats on the central server. */
export function AgentsArea({ active }: { active: boolean }) {
  const { user } = useAuth();
  const allowed = !user || user.role === 'owner' || user.role === 'admin';
  const [enabled, setEnabled] = useState(false);
  const [central, setCentral] = useState(() => localStorage.getItem(KEY) === 'central');
  useEffect(() => {
    if (allowed) api.status().then(status => setEnabled(status.centralSessions === true)).catch(() => {});
  }, [allowed]);

  if (!allowed || !enabled) return <AgentWorkspaces />;
  const choose = (next: boolean) => {
    setCentral(next);
    localStorage.setItem(KEY, next ? 'central' : 'workspaces');
  };
  return <div className="agents-area">
    <div className="agents-view-switch" role="group" aria-label="Chat server">
      <button type="button" aria-pressed={!central} onClick={() => choose(false)}>Workspaces</button>
      <button type="button" aria-pressed={central} onClick={() => choose(true)}>Central server</button>
    </div>
    <Suspense fallback={<div className="workspace-loading" role="status">Opening agents</div>}>
      {central ? <CentralChats active={active} /> : <AgentWorkspaces />}
    </Suspense>
  </div>;
}
