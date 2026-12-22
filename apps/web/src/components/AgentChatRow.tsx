import { useRef, useState } from 'react';
import { Check, Pencil, Trash2, X } from 'lucide-react';
import { Icon } from './Icon';

export function AgentChatRow({ title, workspaceLabel, active, disabled, select, rename, remove }: {
  title: string; workspaceLabel?: string; active: boolean; disabled: boolean; select: () => void;
  rename: (title: string) => Promise<void>; remove: () => Promise<void>;
}) {
  const [mode, setMode] = useState<'view' | 'edit' | 'delete'>('view');
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const titleButton = useRef<HTMLButtonElement>(null);
  function close() { setMode('view'); setError(''); requestAnimationFrame(() => titleButton.current?.focus()); }
  async function confirm() {
    if (disabled || saving || (mode === 'edit' && !draft.trim())) return;
    setSaving(true); setError('');
    try { if (mode === 'edit') await rename(draft.trim()); else await remove(); close(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not update chat. Try again.'); }
    finally { setSaving(false); }
  }
  return <div className="agent-chat-row" role="group" aria-label={title} onKeyDown={e => {
    if (e.key === 'Escape' && mode !== 'view' && !saving) { e.preventDefault(); close(); }
  }}>
    {mode === 'view' ? <>
      <span className="agent-chat-title-wrap">
        <button ref={titleButton} type="button" className="agent-chat-title" aria-current={active || undefined} onClick={select} title={title}>{title}</button>
        {workspaceLabel && <small className="agent-chat-workspace">{workspaceLabel}</small>}
      </span>
      <button className="icon-button" type="button" aria-label={`Edit ${title}`} title="Rename chat" disabled={disabled} onClick={() => { setDraft(title); setMode('edit'); }}><Icon icon={Pencil} /></button>
      <button className="icon-button danger-text" type="button" aria-label={`Delete ${title}`} title="Delete chat" disabled={disabled} onClick={() => setMode('delete')}><Icon icon={Trash2} /></button>
    </> : <>
      {mode === 'edit' ? <input autoFocus aria-label="Chat title" value={draft} disabled={saving} onFocus={e => e.target.select()} onChange={e => setDraft(e.target.value)} onKeyDown={e => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void confirm(); }
      }} /> : <span className="agent-chat-confirm">Delete “{title}”?</span>}
      <button className="icon-button" type="button" aria-label={mode === 'edit' ? 'Save title' : 'Confirm deletion'} title={mode === 'edit' ? 'Save title' : 'Confirm deletion'} disabled={disabled || saving || (mode === 'edit' && !draft.trim())} onClick={() => void confirm()}><Icon icon={mode === 'edit' ? Check : Trash2} /></button>
      <button autoFocus={mode === 'delete'} className="icon-button" type="button" aria-label="Cancel" title="Cancel" disabled={saving} onClick={close}><Icon icon={X} /></button>
    </>}
    {error && <small className="form-error" role="alert">{error}</small>}
  </div>;
}
