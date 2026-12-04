(() => {
  document.documentElement.classList.remove('no-js');
  document.documentElement.classList.add('js');
  const nameDisplay = document.querySelector('[data-profile-name]');
  const role = document.querySelector('[data-profile-role]');
  const avatar = document.querySelector('[data-profile-avatar]');
  const created = document.querySelector('[data-profile-created]');
  const lastLogin = document.querySelector('[data-profile-last-login]');
  const pageError = document.querySelector('[data-profile-error]');
  const mustChange = document.querySelector('[data-profile-must-change]');
  const detailsForm = document.querySelector('[data-profile-details]');
  const passwordForm = document.querySelector('[data-profile-password]');
  const signout = document.querySelector('[data-profile-signout]');

  const detailsError = detailsForm instanceof HTMLFormElement ? detailsForm.querySelector('.profile-error') : null;
  const detailsSuccess = detailsForm instanceof HTMLFormElement ? detailsForm.querySelector('.profile-success') : null;
  const passwordError = passwordForm instanceof HTMLFormElement ? passwordForm.querySelector('.profile-error') : null;
  const passwordSuccess = passwordForm instanceof HTMLFormElement ? passwordForm.querySelector('.profile-success') : null;
  const usernameInput = detailsForm instanceof HTMLFormElement ? detailsForm.querySelector('[name="username"]') : null;
  const firstNameInput = detailsForm instanceof HTMLFormElement ? detailsForm.querySelector('[name="firstName"]') : null;
  const lastNameInput = detailsForm instanceof HTMLFormElement ? detailsForm.querySelector('[name="lastName"]') : null;
  const emailInput = detailsForm instanceof HTMLFormElement ? detailsForm.querySelector('[name="email"]') : null;

  const formatDate = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
  };

  const displayName = (user) => [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username;

  function render(user) {
    if (nameDisplay) nameDisplay.textContent = displayName(user);
    if (role) role.textContent = user.role;
    if (avatar) avatar.textContent = (user.firstName?.trim()?.[0] ?? user.username[0]).toUpperCase();
    if (created) created.textContent = formatDate(user.createdAt);
    if (lastLogin) lastLogin.textContent = formatDate(user.lastLoginAt);
    if (mustChange) mustChange.hidden = !user.mustChangePassword;
    if (usernameInput instanceof HTMLInputElement) usernameInput.value = user.username;
    if (firstNameInput instanceof HTMLInputElement) firstNameInput.value = user.firstName ?? '';
    if (lastNameInput instanceof HTMLInputElement) lastNameInput.value = user.lastName ?? '';
    if (emailInput instanceof HTMLInputElement) emailInput.value = user.email ?? '';
  }

  async function load() {
    const response = await fetch('/api/auth/me', { credentials: 'same-origin' });
    if (response.status === 401) { location.replace('/login'); return; }
    if (!response.ok) throw new Error('Could not load your profile.');
    const data = await response.json();
    if (!data.user) { location.replace('/login'); return; }
    render(data.user);
  }

  async function submitDetails(event) {
    event.preventDefault();
    if (!(detailsForm instanceof HTMLFormElement)) return;
    if (!(detailsError instanceof HTMLElement) || !(detailsSuccess instanceof HTMLElement)) return;
    detailsError.hidden = true;
    detailsSuccess.hidden = true;
    const data = new FormData(detailsForm);
    const button = detailsForm.querySelector('button[type="submit"]');
    if (button instanceof HTMLButtonElement) {
      button.disabled = true;
      button.textContent = 'Saving…';
    }
    try {
      const response = await fetch('/api/auth/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          username: String(data.get('username') ?? ''),
          firstName: String(data.get('firstName') ?? ''),
          lastName: String(data.get('lastName') ?? ''),
          email: String(data.get('email') ?? ''),
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Could not save your profile.');
      if (body.user) render(body.user);
      detailsSuccess.textContent = 'Profile saved.';
      detailsSuccess.hidden = false;
    } catch (cause) {
      detailsError.textContent = cause instanceof Error ? cause.message : 'Could not save your profile.';
      detailsError.hidden = false;
    } finally {
      if (button instanceof HTMLButtonElement) {
        button.disabled = false;
        button.textContent = 'Save profile';
      }
    }
  }

  async function submitPassword(event) {
    event.preventDefault();
    if (!(passwordForm instanceof HTMLFormElement)) return;
    if (!(passwordError instanceof HTMLElement) || !(passwordSuccess instanceof HTMLElement)) return;
    passwordError.hidden = true;
    passwordSuccess.hidden = true;
    const data = new FormData(passwordForm);
    const currentPassword = String(data.get('currentPassword') ?? '');
    const newPassword = String(data.get('newPassword') ?? '');
    const confirmPassword = String(data.get('confirmPassword') ?? '');
    if (newPassword !== confirmPassword) {
      passwordError.textContent = 'New passwords do not match.';
      passwordError.hidden = false;
      return;
    }
    const button = passwordForm.querySelector('button[type="submit"]');
    if (button instanceof HTMLButtonElement) {
      button.disabled = true;
      button.textContent = 'Updating…';
    }
    try {
      const response = await fetch('/api/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Could not update your password.');
      passwordForm.reset();
      if (body.user) render(body.user);
      passwordSuccess.textContent = 'Password updated.';
      passwordSuccess.hidden = false;
    } catch (cause) {
      passwordError.textContent = cause instanceof Error ? cause.message : 'Could not update your password.';
      passwordError.hidden = false;
    } finally {
      if (button instanceof HTMLButtonElement) {
        button.disabled = false;
        button.textContent = 'Update password';
      }
    }
  }

  signout?.addEventListener('click', async () => {
    try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }); }
    finally { location.replace('/login'); }
  });

  if (detailsForm instanceof HTMLFormElement) detailsForm.addEventListener('submit', submitDetails);
  if (passwordForm instanceof HTMLFormElement) passwordForm.addEventListener('submit', submitPassword);
  load().catch((cause) => {
    if (pageError) {
      pageError.textContent = cause instanceof Error ? cause.message : 'Could not load your profile.';
      pageError.hidden = false;
    }
  });
})();
