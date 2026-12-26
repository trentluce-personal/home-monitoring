// Internal cross-app links.
//
// Keep this map in sync with the Forge app's `apps/web/src/internalLinks.ts`.
(() => {
  const forge = 'https://forge.thelucelab.com';
  const apply = () => {
    for (const link of document.querySelectorAll('[data-forge-link]')) {
      link.setAttribute('href', forge);
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
  else apply();
})();
