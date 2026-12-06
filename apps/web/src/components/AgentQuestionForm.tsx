import { useEffect, useRef, useState } from 'react';
import type { AgentQuestion } from '../agent-workspaces-api';

export function AgentQuestionForm({ request, respond }: { request: AgentQuestion; respond: (answers: string[][] | null) => Promise<void> }) {
  const [choices, setChoices] = useState<string[][]>(() => request.questions.map(() => []));
  const [custom, setCustom] = useState<string[]>(() => request.questions.map(() => ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [i, setStep] = useState(0);
  const legend = useRef<HTMLLegendElement>(null);
  const previousStep = useRef(i);
  useEffect(() => {
    if (previousStep.current !== i) legend.current?.focus();
    previousStep.current = i;
  }, [i]);
  const q = request.questions[i];
  const last = i === request.questions.length - 1;
  const answers = choices.map((list, i) => [...new Set([...list, ...(custom[i]?.trim() ? [custom[i]!.trim()] : [])])]);
  async function submit(value: string[][] | null) {
    if (busy) return;
    setBusy(true); setError('');
    try { await respond(value); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not send the answer. Try again.'); }
    finally { setBusy(false); }
  }
  if (!q) return null;
  return <form className="agent-question" aria-label="Agent question" onSubmit={e => {
    e.preventDefault();
    if (busy || !answers[i]?.length) return;
    if (last) void submit(answers); else setStep(i + 1);
  }}>
    <fieldset key={i} disabled={busy}>
      <legend ref={legend} tabIndex={-1}><small>Question {i + 1} of {request.questions.length}</small>{q.question}</legend>
      {q.options.map(option => <label key={option.label}>
        <input type={q.multiple ? 'checkbox' : 'radio'} name={`${request.id}-${i}`} checked={choices[i]!.includes(option.label)} onChange={e => {
          const checked = e.currentTarget.checked;
          setChoices(old => old.map((v, n) => n !== i ? v : !q.multiple ? [option.label] : checked ? [...v, option.label] : v.filter(s => s !== option.label)));
          if (!q.multiple) setCustom(old => old.map((v,n) => n === i ? '' : v));
        }} /><span>{option.label}{option.description && <small>{option.description}</small>}</span>
      </label>)}
      {q.custom !== false && <label>Other answer<input type="text" value={custom[i]} onChange={e => {
        const text = e.currentTarget.value; setCustom(old => old.map((v,n) => n === i ? text : v));
        if (text.trim() && !q.multiple) setChoices(old => old.map((v,n) => n === i ? [] : v));
      }} /></label>}
    </fieldset>
    {error && <p role="alert" className="form-error">{error}</p>}
    <div className="agent-question-actions">
    {i > 0 && <button type="button" className="button secondary" disabled={busy} onClick={() => { setError(''); setStep(i - 1); }}>Back</button>}
    <button type="submit" className="button primary" disabled={busy || !answers[i]?.length}>{last ? 'Send answers' : 'Next'}</button>
    <button type="button" className="button secondary" disabled={busy} onClick={() => void submit(null)}>Dismiss question</button>
    </div>
  </form>;
}
