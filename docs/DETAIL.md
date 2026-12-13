# OpenCode Go live sync / OpenCode Go 官方模型同步

## What it does / 功能

This bundle owns the `opencode-go` LLM route directly, so all OpenCode Go
models appear under **one** picker group instead of one group per wire
protocol. The model catalog is rebuilt from the official listing endpoint
(`GET https://opencode.ai/inference/go/v1/models`):

- at every app start, immediately after the route registers;
- again every `refreshHours` (default 1; `0` disables the timer);
- every successful change publishes `llm/models-updated`, so an open model
  picker reloads without restarting the app.

### Resilience

A boot-time sync runs before the credentials service may be ready, and the
network can fail transiently, so the plugin never treats one failed attempt as
the final answer:

- each attempt resolves the credential reference afresh;
- a failed sync retries on a backoff ladder (2 s, 5 s, 15 s, 45 s, 2 min,
  5 min, then every 15 min) until it succeeds;
- the last successful listing is cached at
  `~/.cache/dsh-opencode-sync/models.json`, so an offline or blocked boot shows
  the real upstream catalog instead of the stale build-time snapshot;
- every attempt records its outcome in
  `~/.cache/dsh-opencode-sync/status.json` (attempt time, source
  `live`/`cache`/`shipped`, model count, added/removed ids, error) — read that
  file first when the picker looks wrong.

Merge policy per live entry:

- Models the installed pi-ai catalog still describes keep their curated
  objects (protocol, endpoint, compat, thinking levels, pricing).
- Models only the live listing knows are built from that listing's own
  metadata: wire protocol from `recommended_api`, endpoint from the
  protocol's `base_url`, context/output limits, input modalities, reasoning
  effort vocabulary, structured-output and system-update flags, and prices.
- Models the gateway dropped are removed, so the picker mirrors the gateway; set `keepShippedModels: true` to keep installed-catalog entries instead (a retired model then fails at request time).

A failed or empty listing keeps the previous catalog serving (warnings in the
log); the route never goes down because the listing endpoint changed shape.
Authentication stays the `OPENCODE_GO_API_KEY` credential reference, resolved
per request exactly as before.

## Take-over contract / 接管约定

This bundle owns `opencode-go`. While the `llm-pi-ai` row still declares an
`opencode-go` provider, that adapter keeps the route: this plugin does **not**
throw `DUPLICATE_ADAPTER` into the loader, it reports `phase: route-busy` in
`status.json`, retries every 10 s, and claims the route the moment the other
registration releases it — in the same `llm/adapters-updated` turn, so the
picker is never empty and a running task keeps its model. Empty the
`opencode-go` provider under `llm-pi-ai` whenever convenient; do not add it
again through the Models settings page.

The hand-over also removes the route's built-in row from the Models page,
because DSH renders only providers the settings document still configures and
`llm-pi-ai.providers` is empty by design. That is a missing surface, not deleted
configuration: the
sync path never writes settings, and every refresh leaves `cordis.patch.yml`
and credentials untouched. The plugin ships a browser half (`client.js`) that
registers one card in the `settings.models.footer` slot. The card appears only
while this plugin serves the route and `llm-pi-ai` no longer configures it,
shows that this plugin serves the route plus the API-key state, and lets the user save the
key. It writes only the credential, never `llm-pi-ai` configuration, so the
same route never has two Settings entries.

Only edit the config: removing the `providers.opencode-go` block keeps the
`OPENCODE_GO_API_KEY` credential intact, and the plugin keeps resolving it.
Using **Delete provider** on the Models page also deletes that credential (DSH's
normal delete-provider behavior), which would make later requests fail with
`MISSING_CREDENTIAL` — that is not the install doing it. Saving the key in the
footer card writes it back without re-declaring the provider.

## Region errors / 区域限制错误

The Go gateway rejects a model marked `go.limited_regions` outside its
supported countries with `403 RegionError`. The plugin rewrites the pi-ai
terminal event's `errorMessage` before `dsh-llm-pi-ai` classifies it:
the failure now reads as “model unavailable in the current region; the key is
not the problem”, and it is no longer reported as `AUTH`. This keeps the
mistake from sending users into a pointless API-key rotation.

## Configuration / 配置

Row `opencode-go-sync`, all fields optional:

| Field | Default | Meaning |
|---|---|---|
| `apiKeyEnv` | `OPENCODE_GO_API_KEY` | credential reference for requests and syncs; volatile, so the browser half reads the configured reference live and a change reaches the next request without a restart |
| `displayName` | `OpenCode Go` | route key must stay `opencode-go`; this is the picker label |
| `modelsUrl` | `https://opencode.ai/inference/go/v1/models` | listing endpoint |
| `attempts` | `3` | fetch attempts per sync before the backoff ladder takes over |
| `refreshHours` | `1` | hours between refreshes after a success; `0` = once per boot |
| `keepShippedModels` | `false` | mirror the gateway (drop omitted ids); `true` keeps installed-catalog ids the live listing omits |

## Limitations / 已知边界

- The built-in OpenCode Go row on the Models page stops rendering after the
  hand-over: the page lists only configured providers, and this plugin serves
  the route from its own adapter. The footer card is the replacement surface.
  It stays hidden while `llm-pi-ai` still configures `opencode-go` or while the
  route is not served, so the same route never shows twice.
- Reasoning levels for brand-new models follow the listing's effort
  vocabulary with identity spellings; a model publishing no effort list gets
  the conservative `low`/`medium`/`high` ladder.
- A live entry whose `recommended_api` maps to no protocol this provider
  serves is skipped with a warning rather than breaking the route.
- Cache-write prices are recorded as 0 for new models (the gateway's catalog
  convention); usage accounting still shows input/output/cache-read costs.
- With `keepShippedModels: true`, a retained model that the gateway really
  retired fails at request time with the upstream's error; switch models or
  turn the flag off.
