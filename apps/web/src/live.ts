import { useEffect, useState } from 'react';

export type LiveDomain = 'backlog' | 'models' | 'secrets' | 'vault' | 'codespaces' | 'graph' | 'github';
export type LiveConnection = 'connecting' | 'live' | 'offline';

type Listener = () => void;
const listeners = new Map<string, Set<Listener>>();
const connectionListeners = new Set<(value: LiveConnection) => void>();
let source: EventSource | null = null;
let connected = false;
let liveConnection: LiveConnection = 'connecting';
let refs = 0;
let lastResync = 0;

function emit(domain: string) {
  for (const listener of listeners.get(domain) ?? []) listener();
}
function emitAll() {
  for (const domain of listeners.keys()) emit(domain);
}
function setLiveConnection(value: LiveConnection) {
  if (liveConnection === value) return;
  liveConnection = value;
  for (const listener of connectionListeners) listener(value);
}
function resync() {
  const now = Date.now();
  if (now - lastResync < 10_000) return;
  lastResync = now;
  emitAll();
}
function onVisible() {
  if (!document.hidden) resync();
}
function connect() {
  if (source) return;
  setLiveConnection('connecting');
  try {
    source = new EventSource('/api/events');
  } catch {
    source = null;
    setLiveConnection('offline');
    return;
  }
  source.onopen = () => setLiveConnection('live');
  source.onerror = () => setLiveConnection('offline');
  source.addEventListener('ready', () => {
    setLiveConnection('live');
    if (connected) emitAll();
    connected = true;
  });
  source.addEventListener('change', event => {
    try {
      const data = JSON.parse((event as MessageEvent).data) as { domains?: string[] };
      for (const domain of data.domains ?? []) emit(domain);
    } catch { /* ignore malformed events */ }
  });
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('focus', onVisible);
}
function disconnect() {
  source?.close();
  source = null;
  connected = false;
  setLiveConnection('offline');
  document.removeEventListener('visibilitychange', onVisible);
  window.removeEventListener('focus', onVisible);
}
function subscribe(domain: LiveDomain, listener: Listener) {
  refs += 1;
  connect();
  let set = listeners.get(domain);
  if (!set) listeners.set(domain, set = new Set());
  set.add(listener);
}
function unsubscribe(domain: LiveDomain, listener: Listener) {
  listeners.get(domain)?.delete(listener);
  refs -= 1;
  if (refs <= 0) disconnect();
}

export function useLive(domain: LiveDomain): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const listener = () => setVersion(value => value + 1);
    subscribe(domain, listener);
    return () => unsubscribe(domain, listener);
  }, [domain]);
  return version;
}

export function useLiveConnection(): LiveConnection {
  const [value, setValue] = useState(liveConnection);
  useEffect(() => {
    const listener = (next: LiveConnection) => setValue(next);
    connectionListeners.add(listener);
    setValue(liveConnection);
    return () => { connectionListeners.delete(listener); };
  }, []);
  return value;
}
