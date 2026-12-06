// Internal cross-app links, resolved per environment.
//
// Dev and prod differ only by hostname, so the links are derived at runtime
// instead of hardcoded. Keep this map in sync with the Luce site's
// `site/links.js`.
function isDevHost(host: string): boolean {
  return host === 'dev.thelucelab.com' || host === 'forge-dev.thelucelab.com';
}

export function forgeUrl(host: string = window.location.hostname): string {
  return isDevHost(host) ? 'https://forge-dev.thelucelab.com' : 'https://forge.thelucelab.com';
}

export function luceUrl(host: string = window.location.hostname): string {
  return isDevHost(host) ? 'https://dev.thelucelab.com' : 'https://thelucelab.com';
}
