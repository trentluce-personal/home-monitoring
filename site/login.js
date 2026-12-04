(() => {
  document.documentElement.classList.remove('no-js');
  document.documentElement.classList.add('js');
  const form = document.querySelector('.login-form');
  const error = document.querySelector('.login-error');
  const note = document.querySelector('.login-note');
  if (!(form instanceof HTMLFormElement)) return;
  const submit = form.querySelector('button[type="submit"]');

  const setBusy = (busy) => {
    if (!(submit instanceof HTMLButtonElement)) return;
    submit.disabled = busy;
    submit.textContent = busy ? 'Signing in…' : 'Sign in';
  };

  async function check() {
    try {
      const response = await fetch('/api/auth/status', { credentials: 'same-origin' });
      const data = await response.json();
      if (data.user) { location.replace(data.user.mustChangePassword ? '/profile' : '/'); return; }
      if (data.setupRequired) {
        if (note) note.textContent = 'Forge is not set up yet. Ask the owner to finish setup.';
        if (submit instanceof HTMLButtonElement) submit.disabled = true;
      }
    } catch { /* Keep the form usable if status is unavailable. */ }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!(error instanceof HTMLElement)) return;
    error.hidden = true;
    setBusy(true);
    try {
      const data = new FormData(form);
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          username: String(data.get('username') ?? ''),
          password: String(data.get('password') ?? ''),
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Could not sign in.');
      location.replace(body.user?.mustChangePassword ? '/profile' : '/');
    } catch (cause) {
      error.textContent = cause instanceof Error ? cause.message : 'Could not sign in.';
      error.hidden = false;
      setBusy(false);
    }
  });

  void check();
})();
