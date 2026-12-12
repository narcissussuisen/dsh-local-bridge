# dsh-local-bridge

A **DeepSeek Harness (dsh) plugin project** that turns your own, logged-in **WorkBuddy desktop** account into a local, OpenAI-compatible model provider for DSH — with no third-party gateway and no API key to copy around.

This repository contains two things in one clone:

| Path | What it is |
|---|---|
| [`bundle/`](bundle/) | The **DSH plugin bundle**. A Host plugin (`host.js`) keeps DSH's model list in step with the bridge and serves `/local-bridge/*` on the DSH web server; a Client plugin (`client.js`) puts a WorkBuddy credit/quota badge in the composer; `cordis.patch.yml` also registers the local endpoint as an `llm-pi-ai` provider (the bootstrap list). |
| [`bridge/`](bridge/) | The **bridge service** — a standalone, auditable Node.js process that reads WorkBuddy's encrypted login state on your machine and exposes `http://127.0.0.1:8791/v1` (`/healthz`, `/v1/models`, `/v1/catalog`, `/v1/chat/completions`, `/v1/magpie/quotas`, `/v1/magpie/usage`). |

```
DSH  (@deepseek-ai/dsh-llm-pi-ai, api: openai-completions)
        │  http://127.0.0.1:8791/v1        ← configured by bundle/cordis.patch.yml
        │  GET /v1/catalog (every 60 s)    ← Host plugin: live model list
        ▼
   bridge/wb-bridge.mjs                    ← this repo, run locally, loopback only
        │  decrypt credential (in memory) + auth headers + scrub fingerprints
        │  + neutral tool names + pass through SSE + record credit/quota
        ▼
   copilot.tencent.com  (Bearer <your WorkBuddy accessToken>)
        ▲
   WorkBuddy desktop app login state (read-only, never modified)
```

What v2 adds:

- **实时模型清单** — the bridge returns the live roster (60 s catalog cache, metadata
  merged from `/v3/config`), and the Host plugin rewrites the `llm-pi-ai` route through
  the runtime settings path when it changes. No `refresh-models.mjs --apply` + restart
  cycle any more; the picker follows the account within a minute.
- **积分抵扣** — every completed request's `usage.credit` (and the upstream quota
  window, when present) is recorded into a local ledger: today / 7 days / 30 days / all,
  per model, plus per-request history. Nothing leaves the machine.
- **Magpie 风格的额度接口** — `GET /v1/magpie/quotas` speaks Magpie's `{object:"list",
  data:[…]}` shape, and `GET /v1/magpie/usage?period=1d|7d|30d|all` returns the local
  totals, so a Magpie quota UI can read this bridge unchanged.
- **输入框徽章** — 模型名后面跟这个模型自己的计费倍率与今天花掉的积分（切换模型立刻变），
  发送键旁边另有一个总数徽章（今日积分 + 额度剩余），点开是完整面板。

> Both halves are needed. Installing the bundle alone only teaches DSH *where* to call; the bridge is the process that actually answers. The bridge never edits DSH's config, and the bundle never starts the bridge — that separation keeps the whole thing auditable.

---

## On the second computer — quick start

Prerequisites: Windows, **Node.js 22.19+**, **DeepSeek Harness** installed, and the **WorkBuddy desktop app installed and signed in** (the bridge reuses that login; it does not store your password or token on disk).

```powershell
# 1. Get the code
git clone https://github.com/narcissussuisen/dsh-local-bridge.git
cd dsh-local-bridge

# 2. Start the bridge (keep the window open / minimized)
.\bridge\start-wb-bridge.cmd

# 3. Sanity check — should print region, credential cache, model count
curl http://127.0.0.1:8791/healthz
```

Then install the plugin bundle into DSH (see [Install the bundle](#install-the-bundle)), and pick **WorkBuddy** as the provider / a model from the list in DSH's model selector.

Optional but recommended on a machine you use daily:

```powershell
# Register logon start + a watchdog + a daily self-check (fills in your SID/paths itself)
powershell -ExecutionPolicy Bypass -File .\bridge\install-tasks.ps1
```

Full details, port/Node overrides, and troubleshooting are in [`bridge/README.md`](bridge/README.md).

---

## Install the bundle

The bundle is a plain directory on disk, so there is no package to publish or build. Pick **one** of the two methods.

### Method A — let DSH install it (recommended)

In a DSH session, ask the agent (or use the Plugin Manager tool):

> Install the local plugin bundle at the absolute path `<clone>\bundle` (a directory).

Concretely that is `plugin_manager` with `action: install_bundle` and `target` set to the absolute path of the `bundle/` directory. DSH links the checkout, reads `dsh.bundle.patch`, and applies `bundle/cordis.patch.yml`. Enable the bundle if it comes up disabled.

The bundle now carries **code** (a Host plugin and a Client UI), so a fresh install needs **one DSH restart** (or a profile reload) to load `host.js`; the Client badge appears after a page refresh. Only a configuration-only bundle can be picked up without that restart.

> Replacing an already-installed copy of this bundle: `remove_bundle` then `install_bundle`, then restart DSH once — a running Host module is not swapped in place.

### Method B — copy the config into your profile manually

If you prefer to edit your profile directly, open `~/.dsh/profiles/<profile>/cordis.patch.yml` and merge the `- id: llm-pi-ai` block from [`bundle/cordis.patch.yml`](bundle/cordis.patch.yml). **Do not add a second `llm-pi-ai` row** — it is a single instance whose `config.providers` holds every provider.

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      local-gateway:
        displayName: WorkBuddy
        api: openai-completions
        baseURL: http://127.0.0.1:8791/v1
        headers:
          Authorization: Bearer local-gateway-placeholder   # required but unused locally
        models:
          - id: hy4-preview
            name: Hy4 preview
            contextWindow: 960000
            maxTokens: 64000
            input: [text, image]
            reasoningEfforts: { high: high }
          # ... see bundle/cordis.patch.yml for the full list
    compat:
      supportsDeveloperRole: false
      supportsStore: false
      maxTokensField: max_tokens
      requiresReasoningContentOnAssistantMessages: true
```

> **Layer order:** the profile's own `cordis.patch.yml` is applied *after* every bundle layer. If that file already has an `- id: llm-pi-ai` override, it wins — merge the `providers.local-gateway` block into it rather than relying on the bundle.

The `headers.Authorization` value is a placeholder: `pi-ai` throws `No API key for provider` for a provider with no credential at all, but the local bridge does not validate the value.

---

## Updating: install from GitHub, then bump the version

If you run DSH on more than one machine, **install from GitHub rather than a local path** — a `link:` install points at one checkout, so the other machine can never see a newer release:

```powershell
# in the DSH Plugin Manager (or plugin_manager tool)
install_bundle  target: github:narcissussuisen/dsh-local-bridge#path:/bundle
```

`#path:/bundle` is required: the repo root has no `package.json`, the plugin bundle lives in `bundle/`. The equivalent profile entry is
`"@local/dsh-local-bridge": "github:narcissussuisen/dsh-local-bridge#path:/bundle"`.

How DSH decides that an update exists (the plugin market's `checkUpdates`):

| Signal | Where it is read | Effect |
|---|---|---|
| new commit | `git ls-remote` on the repo | `unreleasedCommit` only **if** the version did not change |
| **`version`** | `https://raw.githubusercontent.com/<repo>/HEAD/bundle/package.json` | **this is what produces a real "update available"** |

So a code change alone is invisible. Bump the version with every release:

```powershell
node scripts/bump.mjs patch     # 2.1.1 -> 2.1.2   (also: minor | major | x.y.z)
git add bundle/package.json
git commit -m "bundle: v2.1.2"
git tag -a v2.1.2 -m "dsh-local-bridge v2.1.2"
git push origin main --follow-tags
```

On the other machine, check for updates in the plugin market and reinstall; a bundle that carries code (this one does) needs one DSH restart to load the new `host.js`, and a page refresh for the client badge.

Two related fields in [`bundle/package.json`](bundle/package.json) matter for this:

- `engines.dsh` — the DSH versions this bundle supports. The market **blocks** an install/upgrade whose `engines.dsh` range excludes the running DSH, and it is consulted *instead of* `peerDependencies`. Keep it as broad as reality allows (`>=0.2.0-rc.2` today) so an upgrade does not get refused for a version you never tested against.
- `engines.node`, `repository.directory` — `directory` tells the market that `bundle/` is this package inside the monorepo.

---

## Live models, credits and quota

The bundle is not a static provider list any more. Five parts cooperate:

### 1. Real-time model list (`GET /v1/providers` → Host plugin → `llm-pi-ai`)

The bridge reads the account's chat roster from `/v3/config` (one call, 60 s cache,
`?refresh=1` bypasses it) and merges each model's metadata: context window, output cap,
image support, tool support, the billing multiplier and the default thinking level.

The Host plugin (`bundle/host.js`) polls `/v1/providers` every 60 s and writes **one
provider group per engine**: WorkBuddy stays on the configured provider id, every other
engine becomes `local-bridge-<engine>` (for example `local-bridge-qoder`) with its own
`x-bridge-upstream` header, so the stock picker lists them separately instead of mixing
Qoder models into WorkBuddy. Groups go through DSH's **volatile** `llm-pi-ai` settings
path; pi-ai re-registers the routes atomically and the model picker re-reads them — no
restart, no manual YAML edit. Model entries already curated in DSH keep their
hand-written `reasoningEfforts`; a model that appears for the first time gets the
thinking level upstream itself reports.

The Client also asks `/local-bridge/sync` on each 60 s refresh, which is what makes the
first sync reliable even in a profile where the plugin was activated inside an HMR
transaction (a config write is refused there; an HTTP request is not).

The Host half exposes these same-origin routes to the Client (cross-site requests are
refused; they read loopback only, never write):

| Route | Purpose |
|---|---|
| `GET /local-bridge/sync` | Force one model sync now (`?force=1` bypasses the bridge's 60 s catalog cache) |
| `GET /local-bridge/status` | The route id this bundle owns, bridge base, last sync |
| `GET /local-bridge/catalog` | Proxies `/v1/catalog` for the badge's per-model quota metadata |
| `GET /local-bridge/usage?period=` | Proxies `/v1/magpie/usage` for the totals chip |
| `GET /local-bridge/quotas` | Proxies `/v1/magpie/quotas` for the quota popover |
| `GET /local-bridge/trace?limit=8` | Proxies `/v1/magpie/usage/requests` — the newest requests with their routing path |

Manual fallbacks still work: `node bridge\refresh-models.mjs --apply` writes the
bootstrap list in `bundle/cordis.patch.yml`, and `node bridge\probe-models.mjs` dumps the
raw upstream catalog.

### 2. Credit accounting (`GET /v1/magpie/usage`)

Every completed chat — streaming or aggregated — carries a terminal `usage` object
upstream: `credit` (what this request cost), `prompt_tokens` / `completion_tokens`, and
for some families a `quota` window (`percent` used, `reset_at`). The bridge records them
into `bridge/usage/`:

```
usage/days/YYYY-MM-DD.json   per-day aggregate (requests, credits, tokens, per-model)
usage/recent.jsonl           the newest 500 individual requests
usage/quota.json             the last observed quota window
```

`GET /v1/magpie/usage?period=1d|7d|30d|all` returns totals + per-model + per-day, and
`GET /v1/magpie/usage/requests?limit=N` returns the recent ledger. `usage/` is git-ignored
and local only — no message content is stored, just model id, token counts and credits.

### 3. Magpie-shaped quota endpoint (`GET /v1/magpie/quotas`)

`{ object: "list", data: [{ provider: "workbuddy", kind: "subscription", windows: [...],
credits: {...} }] }` — the same envelope Magpie uses, so an existing Magpie quota UI can
read this bridge unchanged. WorkBuddy reports only the used share of a metering window,
so that is what `windows[]` carries (`used`, `remaining`, `resetsAt`, `display`), and the
local ledger is attached under `credits`.

### 4. Usage dashboard (`GET /dashboard`)

`http://127.0.0.1:8791/dashboard` is a single self-contained HTML file (`bridge/dashboard.html`)
served by the bridge: KPI cards, a daily requests/credits chart, per-upstream and per-model
breakdowns, upstream health, the Magpie-shaped subscription windows, and the recent request
log. It reads the same JSON routes the Client uses (`/v1/stats`, `/v1/upstreams`,
`/v1/magpie/quotas`, `/v1/magpie/usage/requests`), so it works with no build step and no
extra dependency. It is read-only and lives on the same loopback boundary as the chat route.

It also answers **which path a request actually took**, which is the question a model
picker alone cannot: the *current path* panel renders the last request as a hop chain
(DSH session → `local-bridge:8791` → engine → model) with the routing reason
(`by header` / `by prefix` / `default`) and that request's tokens, credits, duration and
status; the *path make-up* panel groups the newest 50 requests by `engine → model` so a
provider that quietly stopped being used is visible at a glance. Both read the `via` field
the bridge records on every ledger entry.

### 5. More than WorkBuddy: the upstream registry

`bridge/upstreams.mjs` lets other OpenAI-compatible gateways share this port behind a model
prefix: `qoder/*` is forwarded to a local `qoder-proxy` (Qoder CN credits, `127.0.0.1:8317`)
and `magpie/*` to Magpie (`127.0.0.1:3425`) when enabled, while unprefixed ids keep going to
WorkBuddy. `/v1/models` and `/v1/catalog` merge the rosters (a dead upstream only drops its
own models, it does not fail the catalog), `/v1/stats` splits the ledger per provider — each
keeps its own unit (`credits` for WorkBuddy/Qoder, `usd` for Magpie) — and `/v1/upstreams`
plus `/healthz` report their health. Two caveats: `qoder-proxy` drops function calling, so
`qoder/*` models are chat-only inside DSH, and its token counts are character estimates.

Prefixes still work, but they are no longer how DSH picks an engine. The request header
`x-bridge-upstream: <engine>` is authoritative when present, and the bridge rejects an
unknown or disabled engine with `400 unknown or disabled upstream "<name>"` instead of
silently falling back to WorkBuddy — a typo in a provider group must not spend money on the
wrong account. Precedence is header → `prefix/model` → default engine, and every ledger entry
records which of the three decided (`via`), which is what the dashboard's path face reads.
`GET /v1/providers` is the split catalog the Host plugin consumes: WorkBuddy keeps its own
ids, every other engine is listed with the model ids the engine itself answers to plus the
`header` that selects it, so a provider group never needs a `qoder/` prefix in the id it
sends upstream.

The composer carries two things:

- **Per-model badge, inside the model name** (`conversation.input.model.label`): the
  selected model's credit multiplier (`×0.11`, or `免费` for a zero-cost model) and what
  that model has spent today. This slot's props carry the exact provider/model the
  session is routed to, so switching models changes it immediately — a global total here
  would be misleading, because it cannot answer "what does the model I just picked cost".
  The badge is **filtered by provider id** (`local-gateway` by default): the official
  DeepSeek account ships a model with the same id (`deepseek-v4-pro` exists on both
  sides), and matching on the id alone would attach WorkBuddy's price to it.
- **Totals chip next to the send button** (`conversation.input.right`): today's total
  credits plus the subscription window's remaining share; click for the quota window, the
  today/7d/30d/all totals and the per-model leaderboard. The chip **hides itself** while
  the session is routed to another provider, and comes back when the session returns to
  a WorkBuddy model.

> `conversation.input.model.label` is a `single` slot: a contribution **replaces** the
> built-in label, so the component renders the model name itself and appends the badge.

Both surfaces key off the **route id**, never the model id alone. DSH ships an official
DeepSeek account whose model ids are the same strings WorkBuddy serves
(`deepseek-v4-pro` exists on both sides), so an id-only match would print WorkBuddy's
×0.51 next to DeepSeek's own model. The label therefore compares `provider.id` with the
route this bundle owns (`local-gateway` by default, reported by
`GET /local-bridge/status`), and the chip reads the session's live selection from the
model-selection Client service and hides itself while another provider is selected.

---

## What the bridge actually does (why it isn't a trivial proxy)

The upstream endpoint is an internal, interactive-use API, not a public OpenAI API. The bridge exists to bridge that gap. Its [`bridge/README.md`](bridge/README.md) documents the details; the short version:

- **Encrypted credentials** — WorkBuddy 5.6+ wraps `auth.accessToken` in `{$wbEncrypted:1, envelope}`. The key lives on the machine and is only reachable through WorkBuddy's own Electron binary (`ELECTRON_RUN_AS_NODE=1`, private `workbuddyStorage` binding). AES-256-GCM is opened **in memory**; tokens/keys are never written to disk or logged.
- **Only streaming upstream** — non-stream requests are aggregated from SSE into a standard `chat.completion`.
- **Client-fingerprint scrubbing** — known agent-framework phrases anywhere in any message are removed (`CONTENT_SCRUBS` / `scrubFingerprints()`), and DSH-specific tool names are bi-directionally renamed (`tool-rename.mjs`, 54 rules) so upstream sees neutral names. Functionality is preserved; only the wire names change.
- **Explicit context windows** — every `models[]` entry declares `contextWindow`, or `pi-ai` rejects long sessions locally before sending.
- **Self-healing** — exponential-backoff retry on 429/5xx, 11128 downgrade variants, archived failed request bodies, a 5-minute watchdog, and a daily self-check with real upstream probes and drift detection.

### Tool calls that arrive as prose

An upstream that answers a tool-bearing request with the call written into `content`
(`<pws><invoke name="pwsh"> <parameter name="command">…</parameter></invoke>`, finish
reason `stop`) does not fail loudly: DSH renders the markup as an assistant message, the
turn "completes", no tool runs, and the credits are already spent. `bridge/text-tool-calls.mjs`
lifts that shape out of the content and hands DSH a real `tool_calls` delta plus
`finish_reason: "tool_calls"`.

The hold-back window is what makes it invisible: the last ~48 characters of content are
kept back until the stream ends, so the markup never reaches the client as text. The
finish frame and `[DONE]` are deferred for the same reason — the frame has to say
`tool_calls` if the text turned out to be one. Both the WorkBuddy and the gateway path do
this. A turn that is plain prose still streams normally and still ends with `stop`.

Two shapes are deliberately **not** converted, because a false positive would run a tool
nobody asked for: markup that does not start its own line (an explanation *about* the
syntax, e.g. "代码里用了 `<invoke name="x">`"), and a name that is not a plausible tool id.
`bridge/test-text-tool-calls.mjs` pins both.

---

## Security boundary and known risks

Read this before using it on the second computer.

- The bridge listens on **`127.0.0.1` only** — never on the network.
- It **reads** WorkBuddy's credential file, never writes it. Tokens and keys are not persisted or printed.
- This repo publishes **code only**: `config.json`, logs, `reports/`, `failed-body-*.json` (which can contain full conversations), and vendored `_yamlpkg/` are excluded by [`bridge/.gitignore`](bridge/.gitignore) and were never committed. Task XML templates use `{{USER_SID}}` / `{{USER_NAME}}` placeholders — no real SID, username, or absolute path is in the repo.
- **Using subscription credits programmatically is not an officially supported WorkBuddy/DSH integration.** Even with fingerprint scrubbing and tool renaming:
  - upstream can add new checks at any time and break it;
  - very large single requests (long sessions) differ from normal interactive use;
  - it may conflict with the WorkBuddy terms of service; account enforcement is upstream's.
- Recommended: one account, one machine, one session at a time; open fresh sessions often; stop at the first non-200.

---

## Repository layout

```
dsh-local-bridge/
├── README.md                  ← this file (plugin + install guide)
├── .gitignore
├── scripts/
│   └── bump.mjs               ← raise bundle/package.json version for a release
├── bundle/                    ← the DSH plugin bundle (install this)
│   ├── package.json           ← dsh.bundle.patch + dsh.client manifest
│   ├── cordis.patch.yml       ← provider bootstrap + Host plugin row
│   ├── host.js                ← Host plugin: live model sync + /local-bridge/* routes
│   ├── client.js              ← Client plugin: composer credit/quota badge
│   ├── locale/en.json         ← Plugin Manager title/description (EN)
│   ├── locale/zh.json         ← Plugin Manager title/description (ZH)
│   ├── icon.svg               ← original artwork
│   └── test-plugin.mjs / test-sync.mjs  ← offline tests
├── bridge/                    ← the standalone Node service (run this)
│   ├── wb-bridge.mjs          ← the server (chat proxy + catalog + credit ledger)
│   ├── usage-store.mjs        ← per-day credit aggregates, recent ledger, quota state
│   ├── upstreams.mjs          ← Qoder / Magpie upstream registry + forwarding
│   ├── dashboard.html         ← self-contained usage dashboard (served at /dashboard)
│   ├── start-wb-bridge.cmd    ← double-click to run
│   ├── install-tasks.ps1      ← logon / watchdog / daily tasks
│   ├── refresh-models.mjs     ← manual write of the bootstrap model list
│   ├── probe-models.mjs       ← dump the upstream catalog
│   ├── watchdog.mjs / daily-check.mjs / tool-rename.mjs / config.mjs
│   ├── config.example.json    ← optional per-machine overrides
│   ├── *.task.xml             ← scheduled-task templates (placeholders)
│   ├── test-*.mjs             ← self-tests
│   └── README.md              ← runtime internals + operations
```

---

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
