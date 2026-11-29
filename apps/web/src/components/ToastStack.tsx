import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Icon } from './Icon';
import './ToastStack.css';

export interface Toast {
  id: string;
  message: string;
  tone?: 'success' | 'error' | 'info';
  actionLabel?: string;
  onAction?: () => void | Promise<void>;
  duration?: number;
}

export function ToastStack({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: string) => void }) {
  return <div className="toast-stack" aria-live="polite">
    {toasts.map(toast => <ToastItem key={toast.id} toast={toast} onDismiss={onDismiss} />)}
  </div>;
}

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: (id: string) => void }) {
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => onDismiss(toast.id), toast.duration ?? 6000);
    return () => window.clearTimeout(timer);
  }, [onDismiss, toast.duration, toast.id]);

  async function act() {
    if (busy) return;
    setBusy(true);
    try { await toast.onAction?.(); }
    finally {
      setBusy(false);
      onDismiss(toast.id);
    }
  }

  return <div className={`toast ${toast.tone ?? 'info'}`} role={toast.tone === 'error' ? 'alert' : 'status'}>
    <span>{toast.message}</span>
    {toast.actionLabel && <button className="text-button" type="button" disabled={busy} onClick={() => void act()}>{toast.actionLabel}</button>}
    <button className="icon-button toast-close" type="button" aria-label="Dismiss notification" onClick={() => onDismiss(toast.id)}><Icon icon={X} /></button>
  </div>;
}
