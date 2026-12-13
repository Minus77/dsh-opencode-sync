# Changelog

## 1.3.0 — OpenCode Go stays visible after the hand-over

### Fixed

- The built-in OpenCode Go row is replaced by a plugin-owned card in **Settings → Models**
  after this plugin takes the route. The cause was a missing surface, not
  deleted configuration: taking over leaves `llm-pi-ai.providers` empty by
  design, and DSH renders only providers the settings document still
  configures, so the row vanished while the route kept serving. Nothing in the
  sync path ever wrote settings, and refreshes still touch neither
  `cordis.patch.yml` nor credentials.

### Added

- The plugin ships a browser half (`client.js`) that registers one card in the
  `settings.models.footer` slot. The card appears exactly while this plugin
  serves `opencode-go` and `llm-pi-ai` no longer configures it; it shows the
  that this plugin serves the route plus the API-key state, and stores the key. It writes only
  the credential, never `llm-pi-ai` configuration.
- 24 `node:test` cases cover the card state, the Remote join, key validation,
  footer registration, a Host-entry boot against a stub context, and the published-manifest
  version match. The runtime packages are dev dependencies now, so run
  `npm install` before `npm test`.

### Changed

- `apiKeyEnv` is a volatile Config field now, so the browser half reads the
  configured credential reference live; a change reaches the next request
  without a restart.
- The generic auto-generated settings page for the `opencode-go-sync` namespace
  is suppressed, since the Models-page card is this plugin's surface.

### Docs

- Both READMEs and the plugin detail page explain the hand-over surface: the
  built-in row is intentionally replaced by the footer card, the card is where
  a missing key is stored, and refresh never rewrites `llm-pi-ai`
  configuration. The `apiKeyEnv` row notes the field is volatile, and the
  development notes cover `client.js` and the `npm install` step before
  `npm test`.

## 1.2.3 — region errors stop impersonating bad keys

### Fixed

- OpenCode answers a region-locked model with
  `403 {"type":"RegionError","message":"This model is not available in your country"}`.
  pi-ai rendered the leading 403 and `dsh-llm-pi-ai` classified it as `AUTH`, so
  the transcript blamed the API key. The terminal stream event is now rewritten
  before that classification: the message says the model is unavailable in the
  current region, that the key is not the problem, and what to do instead.
  Requests are otherwise untouched, and the original error stays available as
  `cause` for logs.

### Docs

- Installing/taking over does **not** delete the `llm-pi-ai` provider profile or
  its `OPENCODE_GO_API_KEY` credential. Only clear the `providers.opencode-go`
  block in `cordis.patch.yml`; using **Delete provider** on the Models page also
  deletes the credential, which is DSH's normal delete behavior. Both READMEs now
  spell this out.

## 1.2.2 — mirror the gateway again

### Fixed

- `keepShippedModels` now defaults to `false`: the picker mirrors the official
  listing again, so retired models disappear. 1.2.0 turned retention on by
  default, which left 12 retired ids (`glm-5.2`, `hy3`, `mimo-v2.5`, …)
  selectable. Retention remains available as an explicit opt-in
  (`keepShippedModels: true`) for a stable list; a retained model the gateway
  really retired then fails at request time.
- The install-safety work from 1.2.0 is unchanged: the route hand-over is
  still non-destructive and never leaves the picker empty.

## 1.2.1 — status tells the truth about the served catalog

### Fixed

- `status.json` (and the sync log line) now diff the **served** catalog, not
  the raw live listing. With `keepShippedModels` on, models the gateway
  stopped listing stay selectable, so 1.2.0 reported them under `removed`
  even though the picker still offered them. `added`/`removed` now describe
  exactly what changed in the route.

## 1.2.0 — installing must not invalidate the model list

### Fixed

- **A take-over no longer collides with `llm-pi-ai`.** When the profile still
  declares an `opencode-go` provider for `llm-pi-ai`, `registerAdapter()` used
  to throw `DUPLICATE_ADAPTER` out of `apply()`. The plugin now treats an
  occupied route as a normal state: the existing route keeps serving, the
  failure is contained, `status.json` records `phase: route-busy`, and the
  plugin retries every 10 s.
- **The route is claimed the moment it is released.** A listener on
  `llm/adapters-updated` claims `opencode-go` inside the same synchronous turn
  that frees it, so there is no window in which the picker is empty, and a
  running task keeps its model. No restart is required: emptying the
  `llm-pi-ai` provider is enough.
- **Installed-catalog models are no longer dropped by a live sync.** A model
  the picker already offered could disappear as soon as the gateway stopped
  listing it, including the model a running task was using. The merge now
  keeps every id the installed `pi-ai` catalog describes (`keepShippedModels`,
  default `true`); set `keepShippedModels: false` to mirror the gateway
  exactly.
- **Plugin disposal no longer throws.** The route registration handle is a
  function; `registration.dispose()` raised a `TypeError` on every unload,
  which is exactly what a live profile reload (installing a plugin) performs.
- **A failed first sync no longer logs a stale `source`.** The change event is
  decided from the pre-sync source, so the first successful sync always
  announces itself.

### Changed

- The install instructions no longer require emptying `llm-pi-ai` before
  adding the plugin; both orders are safe, and the hand-over is automatic.
- Version is single-sourced in `index.js` (`VERSION`) and used in status
  records, log lines, and the sync `User-Agent`.

## 1.1.0

- Initial release: takes over the `opencode-go` route, keeps one picker group,
  syncs the catalog with `GET /inference/go/v1/models` at boot and hourly,
  reuses curated `pi-ai` entries, builds new models from the gateway's
  metadata, caches the last successful listing, retries with backoff, and
  records every attempt in `~/.cache/dsh-opencode-sync/status.json`.
