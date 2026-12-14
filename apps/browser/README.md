# Forge browser capability service

Loopback-only Playwright service used by the API and MCP layers to verify the
Home Monitoring UI. It launches installed Chrome, exposes narrow session
actions, and writes a JSONL audit log. The service binds to a loopback address
and requires a bearer token.

## Targets

| Target | Env | Default | Access |
| --- | --- | --- | --- |
| `forge-dev` | `BROWSER_FORGE_DEV_URL` | `http://127.0.0.1:3101` | Dev default, read/write |
| `luce-dev` | `BROWSER_LUCE_DEV_URL` | `http://dev.thelucelab.com:3101` | Dev default, read/write |
| `prod` | `BROWSER_PROD_URL` | `http://127.0.0.1:3001` | Read-only |

`forge-dev` and `luce-dev` are the default dev targets and keep their existing
behavior. `prod` is never the default. The prod URL defaults to the prod app's
loopback listener on `app-host`; `BROWSER_PROD_URL` accepts `http` or `https`
URLs without credentials.

## Endpoints

- `GET /healthz` - unauthenticated Chrome health.
- `POST /open` - open a session for `target`, `path`, `viewport`, `colorScheme`.
- `POST /screenshot` - capture the page.
- `POST /click`, `POST /fill` - mutate dev sessions only.
- `POST /text` - read page text.
- `GET /sessions` - list sessions; each entry includes `target`.
- `POST /close` - close a session.

Every audit entry for open, actions, and close includes the session `target`.

## Read-only enforcement

`prod` sessions are read-only:

- `POST /click` and `POST /fill` return HTTP 403 with error code
  `target-read-only`.
- `POST /screenshot`, `POST /text`, and `POST /close` are allowed.
- Request routing aborts any non-`GET`/`HEAD`/`OPTIONS` request from a prod
  page, so a loaded page cannot issue writes through `fetch`/XHR.
- Request origins are scoped to the session target: a `forge-dev` or `luce-dev`
  session may only request its own dev origin, and a prod session may only
  request the prod origin. Cross-target requests are aborted.
- The request origin allowlist is exact (scheme, host, and port); there are no
  wildcards or port-insensitive matches.

## Approval boundary

Owner approval is enforced by the API layer, not this service. The browser
service only enforces read-only behavior and audits the target it was asked to
open. A caller cannot turn a `prod` session writable through this service, but
opening `prod` without approval is a policy failure in the API layer.

## Limitations

- Read-only routing is not full write-proofing. WebSocket frames are not covered
  by request routing, so a prod page that opens a WebSocket can still send
  application messages over it. Treat this as a residual risk.
- The service does not authenticate the UI. An unauthenticated prod page, or a
  page whose session state is missing, may render differently from the owner's
  signed-in view; screenshots are not a guarantee of the authenticated UI.
- Chrome can still perform browser-local side effects (storage, service worker
  blocking, downloads cancelled) even when app writes are blocked.

## Configuration

Copy `forge-browser.env.example` to `/etc/forge-browser/forge-browser.env`
(0600) and replace the token. Key values:

| Variable | Default |
| --- | --- |
| `BROWSER_SERVICE_TOKEN` | required |
| `HOST` | `127.0.0.1` (loopback only) |
| `PORT` | `3008` |
| `BROWSER_WORK_ROOT` | `/srv/forge-browser` |
| `BROWSER_PROD_URL` | `http://127.0.0.1:3001` |

## Development

From the Home Monitoring checkout:

```sh
npm run test --workspace apps/browser
npm run build --workspace apps/browser
```

`npm run verify:dev --workspace apps/browser` exercises the dev target
end-to-end. `npm run verify:prod --workspace apps/browser` opens a prod session,
takes a screenshot and text, and closes it without clicking or filling. Do not
run the prod check against the deployed prod app without owner approval.
