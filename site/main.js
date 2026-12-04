(() => {
  document.documentElement.classList.remove('no-js');
  document.documentElement.classList.add('js');
  const menu = document.querySelector('.menu-button');
  const nav = document.getElementById('site-nav');
  if (menu && nav) {
    const setOpen = (open) => {
      nav.classList.toggle('is-open', open);
      menu.setAttribute('aria-expanded', String(open));
      menu.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    };
    menu.addEventListener('click', () => setOpen(!nav.classList.contains('is-open')));
    nav.addEventListener('click', (event) => {
      if (event.target instanceof Element && event.target.closest('a')) setOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') setOpen(false);
    });
    document.addEventListener('pointerdown', (event) => {
      if (!nav.classList.contains('is-open')) return;
      if (event.target instanceof Node && (nav.contains(event.target) || menu.contains(event.target))) return;
      setOpen(false);
    });
    window.addEventListener('resize', () => {
      if (window.matchMedia('(min-width: 761px)').matches) setOpen(false);
    });
  }

  const year = document.getElementById('year');
  if (year) year.textContent = String(new Date().getFullYear());

  const accountMenu = document.querySelector('[data-account-menu]');
  const accountTrigger = document.querySelector('[data-account-trigger]');
  const accountPopover = document.querySelector('[data-account-popover]');
  const accountAvatar = document.querySelector('[data-account-avatar]');
  const accountName = document.querySelector('[data-account-name]');
  const accountSignout = document.querySelector('[data-account-signout]');
  if (accountMenu && accountTrigger && accountPopover) {
    const closeAccount = (focus = false) => {
      accountPopover.hidden = true;
      accountTrigger.setAttribute('aria-expanded', 'false');
      if (focus) accountTrigger.focus();
    };
    const openAccount = () => {
      accountPopover.hidden = false;
      accountTrigger.setAttribute('aria-expanded', 'true');
      accountPopover.querySelector('a, button')?.focus();
    };
    accountTrigger.addEventListener('click', () => {
      if (accountPopover.hidden) openAccount();
      else closeAccount();
    });
    accountTrigger.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') { event.preventDefault(); openAccount(); }
      if (event.key === 'Escape') closeAccount();
    });
    document.addEventListener('pointerdown', (event) => {
      if (accountPopover.hidden) return;
      if (event.target instanceof Node && accountMenu.contains(event.target)) return;
      closeAccount();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !accountPopover.hidden) closeAccount(true);
    });
    accountSignout?.addEventListener('click', async () => {
      try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }); }
      finally { location.replace('/login'); }
    });
    fetch('/api/auth/me', { credentials: 'same-origin' })
      .then((response) => response.ok ? response.json() : null)
      .then((data) => {
        if (!data?.user) return;
        accountMenu.hidden = false;
        const display = [data.user.firstName, data.user.lastName].filter(Boolean).join(' ') || data.user.username;
        if (accountAvatar) accountAvatar.textContent = (data.user.firstName?.trim()?.[0] ?? data.user.username[0]).toUpperCase();
        if (accountName) accountName.textContent = `Signed in as ${display}`;
      })
      .catch(() => {});
  }

  const reveals = [...document.querySelectorAll('.reveal')];
  if (!reveals.length) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || !('IntersectionObserver' in window)) {
    reveals.forEach((element) => element.classList.add('is-visible'));
    return;
  }
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add('is-visible');
      observer.unobserve(entry.target);
    }
  }, { threshold: 0.15, rootMargin: '0px 0px -8% 0px' });
  reveals.forEach((element, index) => {
    element.style.transitionDelay = `${Math.min(index * 45, 240)}ms`;
    observer.observe(element);
  });
})();
