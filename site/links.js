// Internal cross-app links, resolved per environment.
//
// Keep this map in sync with the Forge app's `apps/web/src/internalLinks.ts`.
(() => {
  const host = location.hostname;
  const isDev = host === 'dev.thelucelab.com' || host === 'forge-dev.thelucelab.com';
  const forge = isDev ? 'https://forge-dev.thelucelab.com' : 'https://forge.thelucelab.com';
  const apply = () => {
    for (const link of document.querySelectorAll('[data-forge-link]')) {
      link.setAttribute('href', forge);
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
  else apply();
})();
