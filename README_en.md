# OpenCode Go Sync

[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE) [![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-plugin-3a42d6)](https://github.com/deepseek-ai/deepseek-harness)

[中文](./README.md) · **English**

A DeepSeek Harness plugin that serves every OpenCode Go model through **one route**, with the model list taken from the official OpenCode gateway instead of the static snapshot bundled with `pi-ai`. It syncs at boot and then hourly, so models the gateway adds become usable on their own; models it retires disappear — all under a single "OpenCode Go" group.

## Why

The `opencode-go` catalog inside `pi-ai` is a **build-time snapshot** (the shipped `opencode-go.json`; the copy this repo was written against was generated on 2026-10-15). The moment the gateway adds or retires a model, the list in DSH stops matching [opencode.ai/go](https://opencode.ai/go): it keeps models the site no longer serves, and misses models the site just published.

`llm-pi-ai`'s configuration schema cannot express the fix either: a `models` entry cannot declare its own wire protocol, and the OpenCode Go gateway is mixed-protocol (Chat Completions / Responses / Anthropic Messages / Gemini). Adding the new models there means one route per protocol, which shows up as several groups in the picker.

This plugin takes over the `opencode-go` route and reuses pi-ai's own OpenCode Go provider — all four protocol streams and the gateway's required `x-opencode-session` header ship with it — replacing only the model list:

- **One group**: every chat model under "OpenCode Go", never split by protocol.
- **Follows the gateway**: the catalog comes from `GET https://opencode.ai/inference/go/v1/models`.
- **Keeps curated entries**: models the installed snapshot still describes keep their own objects (protocol, compat switches, thinking levels, pricing).
- **Fails safe**: a failed sync retries and falls back to the last good listing, never to the October snapshot.

## Features

| Capability | Detail |
| --- | --- |
| Single model group | Every official chat model under the one `opencode-go` route |
| Gateway sync | At boot, then hourly after a success |
| Merge policy | Curated catalog objects win per id; ids only the gateway knows are built from its metadata |
| Mirrors the gateway | Models the gateway dropped leave the route; `keepShippedModels: true` keeps installed-catalog entries instead when a stable list matters more |
| Uninterrupted takeover | While `llm-pi-ai` still owns `opencode-go`, the old route keeps serving; the plugin claims the route in the same event turn that releases it — no restart, no gap |
| Still in Settings after the hand-over | The built-in OpenCode Go row stops rendering once the plugin owns the route (the Models page lists only providers the settings document configures); a plugin-owned card at the page's footer shows the live and key state and stores the key |
| Backoff retries | 2 s → 5 s → 15 s → 45 s → 2 min → 5 min → every 15 min until it succeeds |
| Retained models | `keepShippedModels` defaults to false; set true to keep installed-catalog models the gateway dropped |
| Last good listing on disk | Serves the cached catalog when offline or blocked instead of a stale snapshot |
| Status file | Every attempt writes `~/.cache/dsh-opencode-sync/status.json` |
| Live UI refresh | Publishes `llm/models-updated` on a real change; an open picker updates without a restart |
| Protocol aware | A new model's protocol comes from the gateway's `recommended_api`, its endpoint from that protocol's `base_url` |
| Same credential | Still reads `OPENCODE_GO_API_KEY`, resolved per request, never persisted in plaintext |

## Install

Requires DeepSeek Harness `>= 0.2.2-rc.5` (for the `@deepseek-ai/dsh-llm-pi-ai` that exports `PiAiAdapter`) and `@earendil-works/pi-ai` `1.3.x`.

### 1. Add this directory as a plugin (recommended)

In DSH open **Plugins → Add plugin** and pick this repository's directory (the one holding `package.json` and `cordis.patch.yml`). The install links it into the profile and appends it to `dsh.profile.bundles`; it takes effect immediately.

### 2. Confirm the profile loads it

After installing, `~/.dsh/profiles/<profile>/package.json` should look like:

```json
{
  "dependencies": {
    "dsh-opencode-sync": "link:/absolute/path/to/dsh-opencode-sync"
  },
  "dsh": {
    "profile": {
      "bundles": ["…", "dsh-opencode-sync"]
    }
  }
}
```

**Take-over order: install the plugin first, empty `llm-pi-ai` whenever you like (either order works).** If `llm-pi-ai` still declares `opencode-go`, the plugin neither errors nor races: the existing route keeps serving, `status.json` records `route-busy`, and it retries every 10 s. Empty that config:

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config: {}
```

The moment `llm-pi-ai` releases the route (hot reload or next boot), the plugin claims it inside the same `llm/adapters-updated` turn. The picker never empties, and a running task never dies from the hand-over.

After the hand-over the built-in OpenCode Go row in **Settings → Models** stops rendering. That is a rendering rule, not deleted configuration: the page lists only providers the settings document still configures, and `llm-pi-ai.providers` is empty by design. A plugin-owned **OpenCode Go** card appears at the bottom of the same page with a route-ownership hint and the key state, and it can store the key. The card writes only the credential and never writes a provider back into `llm-pi-ai`. The sync path never writes settings, and later refreshes touch neither `cordis.patch.yml` nor credentials.

> **Remove the config, not the provider.** Delete only the `providers.opencode-go` block under `llm-pi-ai` in `cordis.patch.yml`; the `OPENCODE_GO_API_KEY` credential in `$DSH_HOME/.credentials.yaml` stays, and the plugin keeps using the same reference. Clicking **Delete provider** in **Settings → Models** also deletes that credential — that is DSH's normal delete-provider behavior, not something the plugin install does. If the credential was removed, the plugin reports `MISSING_CREDENTIAL` in `status.json`; saving the key once in the plugin card at the bottom of the Models page writes it back, and the card writes only the credential, so it never re-declares the provider.

### Local development

After editing `index.js`, `client.js` or anything under `lib/`, restart DSH: a linked local package needs a restart to load a fresh module generation, because HMR does not reload it. For a browser-half-only edit, refresh the page after the restart.

## Usage

### Open

The model picker gains exactly one **OpenCode Go** group, and expanding it lists every model the gateway currently serves. There is nothing else to switch on.

### Switch models

Pick any model and chat. Models still described by the installed `pi-ai` catalog (such as `glm-5.3` or `deepseek-v4.1-flash`) keep their thinking levels and pricing; new ones (such as `glm-5.4` or `qwen4-max`) take their levels from the gateway's `capabilities.reasoning.effort`.

### Refresh

Nothing manual. It syncs once at boot and hourly after that, retrying on a backoff ladder when it fails. To check the state, read the status file:

```bash
cat ~/.cache/dsh-opencode-sync/status.json
```

`ok: true` with `source: "live"` means the gateway's live listing is serving; `source: "cache"` means the last successful listing is; `source: "shipped"` means there was no cache and the bundled snapshot is in use.

## Configuration

Every field of the `opencode-go-sync` row is optional:

| Field | Default | Meaning |
| --- | --- | --- |
| `apiKeyEnv` | `OPENCODE_GO_API_KEY` | credential reference for requests and syncs; volatile, so the Models card reads the configured reference live and a change reaches the next request without a restart |
| `displayName` | `OpenCode Go` | picker group label; the route key stays `opencode-go` — do not change it |
| `modelsUrl` | `https://opencode.ai/inference/go/v1/models` | listing endpoint |
| `refreshHours` | `1` | hours between refreshes after a success; `0` syncs once per boot |
| `attempts` | `3` | fetch attempts per sync before the backoff ladder takes over |

## How the sync works

### Merge rules

Entries are processed in the gateway's own order:

1. **The installed catalog still describes the id** → its `pi-ai` model object is reused verbatim; protocol, endpoint, `compat`, thinking levels and pricing stay untouched.
2. **Only the gateway knows the id** → it is built from gateway metadata: protocol from `recommended_api`, endpoint from that protocol's `base_url` (the Anthropic SDK appends `/v1` itself, so a trailing `/v1` is normalized away), capacities from `limit`, modalities from `modalities.input`, thinking levels from `capabilities.reasoning.effort`, and `compat` mirroring the patterns the installed catalog already uses per protocol.
3. **The catalog has it, the gateway does not** → it leaves the route.

### Failure and recovery

A first sync can run before the credentials service is ready, and the network can fail transiently, so one failed attempt is never the final answer:

- each attempt re-resolves the credential reference;
- failures climb a backoff ladder (2 s → 5 s → 15 s → 45 s → 2 min → 5 min → every 15 min) until one succeeds;
- the last successful listing is cached at `~/.cache/dsh-opencode-sync/models.json`, so an offline boot shows the real catalog;
- every attempt records its outcome in `status.json` (time, source, model count, added/removed ids, error);
- a real change publishes `llm/models-updated`, so open surfaces reload.

## Known limits

- **A take-over plugin**: do not configure an `opencode-go` route in `llm-pi-ai` or on the Models page; registrations would collide. That is the design, not a bug.
- **The built-in row vanishing is expected**: with `llm-pi-ai.providers.opencode-go` empty, the Models page cannot draw that row, and the route keeps serving. The route's Settings surface is the plugin card at the bottom of the Models page, which appears only while the plugin serves the route and `llm-pi-ai` no longer configures it; either condition missing hides it, so the same route never has two entries. The card writes the credential, never `llm-pi-ai` configuration.
- **Region-limited models**: some models (e.g. `muse-ember-1.1-free`) carry the gateway's `limited_regions` flag and answer with `403 RegionError` outside supported countries. The plugin rewrites that into a clear “region not available” message instead of a bogus API-key/auth failure.
- **Thinking levels are inferred** when the gateway publishes no `effort` vocabulary: a new model then gets the conservative `low` / `medium` / `high` ladder. If the gateway rejects a level, edit that entry's `reasoningEfforts`.
- **An unknown protocol is skipped**: if the gateway publishes a model on a protocol this provider does not serve, that model is skipped and reported in the log and in `skipped` inside `status.json`; the rest of the route keeps working.
- **Cache-write price records as 0** for newly built models; input, output and cache-read prices are carried over.
- **The UI is only notified on change**: an unchanged listing does not re-announce itself.
- **Verified on the macOS desktop profile only**; other compositions (no credential seam, no attachment service) were not exercised.

## Development

```text
index.js           plugin entry: route registration, credential resolution, sync scheduling, status
client.js          browser half: the footer card on the Models page (live state, key save); writes the credential only
lib/models.js      pure functions: gateway listing × installed catalog → model list (no harness deps)
lib/store.js       pure functions: listing cache and status file
cordis.patch.yml   the plugin row insert
locale/            plugin page title and description (zh / en)
docs/DETAIL.md     the plugin detail page body
icon.svg           plugin icon
```

Design notes:

- **Reuse, not reimplementation**: `stream` / `streamSimple` delegate to pi-ai's `opencodeGoProvider()`, so all four protocols and the `x-opencode-session` header need no local copy. Only `getModels()` is replaced.
- **The missing piece was a surface, not data**: sync touches only the in-memory catalog and the cache under `~/.cache/dsh-opencode-sync/`; it never writes the settings document. After the hand-over the Settings row is gone, so the footer card replaces that surface instead of writing `llm-pi-ai` configuration.
- **Offline-testable**: nothing under `lib/` imports a harness service. Run `npm install` first (the runtime packages are dev dependencies), then `npm test`; `node:test` covers the merge, the cache, region errors, the card state, the Remote join, key validation, footer registration and a Host-entry boot against a stub context.
- **Observable by default**: for any "the list looks wrong" question, read `status.json` first, then grep the log for `opencode-go-sync:`.

## Privacy

The plugin makes exactly one outbound request: it asks `https://opencode.ai/inference/go/v1/models` for the model list with your API key. It never sends conversation content, prompts or file paths. Two things land on disk, both under `~/.cache/dsh-opencode-sync/`: the model listing cache and the sync status, and neither contains the API key.

## License

[MIT](./LICENSE) © 2026 Lewis Wu
