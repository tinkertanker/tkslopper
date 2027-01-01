# First deployment from an operator machine

This is the shortest safe path from a fresh Cloudflare account to a working class. Run it on a trusted machine with `wrangler login` already done. Nothing here needs secrets in the repository, shell history or chat: `wrangler secret put` prompts for each value.

The general [deployment runbook](deployment.md) still applies for later production changes.

## 0. Before you start

- Node.js 22.13+ or 24+, pnpm 10+, `pnpm install` in a clone of this repository, and `pnpm wrangler whoami` showing the right account.
- One upstream provider API key (for example Anthropic, OpenAI or OpenRouter) created for tkslopper only.
- Decide the two hostnames. The simplest option is the account's `workers.dev` subdomain:
  - control plane: `https://tkslopper-control-plane.<subdomain>.workers.dev`
  - gateway: `https://tkslopper-gateway.<subdomain>.workers.dev`

  Custom domains work the same way; use them in place of the `workers.dev` names below.

## 1. Create the database

```bash
pnpm wrangler d1 create tkslopper
```

Note the `database_id` it prints.

## 2. Write private deployment configuration

Keep production configuration out of git in `deploy/` (ignored by `.gitignore`):

```bash
mkdir -p deploy
cp apps/control-plane/wrangler.jsonc deploy/control-plane.jsonc
cp apps/gateway/wrangler.jsonc deploy/gateway.jsonc
```

In **both** files:

- set `"main"` to `"../apps/<worker>/src/index.ts"` and `"migrations_dir"` to `"../db/migrations"`;
- set `"database_id"` to the value from step 1;
- set `"workers_dev": true` (or add your custom-domain `routes`);
- set `"DEPLOYMENT_ENV": "production"`;
- set `"TOKEN_ISSUER"` to the **control-plane** origin, for example `"https://tkslopper-control-plane.<subdomain>.workers.dev"`, identically in both files.

In `deploy/control-plane.jsonc` also:

- delete the whole `"access"` block (it only simulates Access locally);
- set `"DASHBOARD_ACCESS_AUD"` to `"pending"` for now; step 6 replaces it;
- set `"GATEWAY_PUBLIC_URL"` to the gateway origin (no `/v1` or other path), for example `"https://tkslopper-gateway.<subdomain>.workers.dev"`, so student cards show the right base URL;
- keep `"ENABLE_DEV_ISSUER": "false"`.

In `deploy/gateway.jsonc` replace `PROVIDER_ROUTES_JSON` with one real route. It must be a JSON string; the fixture routes are refused in production. For OpenAI:

```json
{
  "openai-luna": {
    "id": "openai-luna",
    "adapter": "openai-compatible",
    "provider": "openai",
    "profile": "openai",
    "model": "gpt-6-luna",
    "baseUrl": "https://api.openai.com",
    "credentialBinding": "UPSTREAM_API_KEY",
    "endpoints": ["chat", "responses"],
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsStructuredJson": true,
    "timeoutMs": 60000
  }
}
```

For OpenRouter use `"provider": "openrouter"`, `"profile": "openrouter"`, `"baseUrl": "https://openrouter.ai/api"` and an OpenRouter model name. The gateway appends `/v1` to `baseUrl`. A provider may report a dated snapshot such as `gpt-4o-mini-2024-07-18`; that is accepted automatically. List any other exact name it reports in `"acceptedModels"`.

For low-cost Claude, use this alternative route (not both under the same ID):

```json
{
  "anthropic-haiku": {
    "id": "anthropic-haiku",
    "adapter": "anthropic",
    "provider": "anthropic",
    "profile": "anthropic",
    "model": "claude-haiku-5-5",
    "baseUrl": "https://api.anthropic.com",
    "credentialBinding": "ANTHROPIC_API_KEY",
    "endpoints": ["chat", "responses"],
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsStructuredJson": true,
    "timeoutMs": 60000
  }
}
```

The model IDs were checked against official docs on 2027-01-01. See [current options and the native Anthropic request subset](../configuration.md#native-anthropic). Choose a deadline below the product's outer timeout. Do not silently remap an existing alias that accepts sampling controls or `json_object` to Claude; provision an approved compatible alias/version. New routes still need provider-account access and a synthetic canary.

### Optional November 2026 routes

These additional examples are opt-in private configuration, not replacements for the low-cost routes above. The checked-in `apps/gateway/wrangler.jsonc` intentionally stays fixture-only. With separate rollout approval, add the desired entry to the private `PROVIDER_ROUTES_JSON` object (serialize it as a JSON string in Wrangler); do not overwrite an existing route ID or remap an alias implicitly.

```json
{
  "openai-terra-6-1": {
    "id": "openai-terra-6-1",
    "adapter": "openai-compatible",
    "provider": "openai",
    "profile": "openai",
    "model": "gpt-6.1-terra",
    "baseUrl": "https://api.openai.com",
    "credentialBinding": "UPSTREAM_API_KEY",
    "endpoints": ["chat", "responses"],
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsStructuredJson": true,
    "timeoutMs": 60000
  },
  "anthropic-fable-5-1": {
    "id": "anthropic-fable-5-1",
    "adapter": "anthropic",
    "provider": "anthropic",
    "profile": "anthropic",
    "model": "claude-fable-5-1",
    "baseUrl": "https://api.anthropic.com",
    "credentialBinding": "ANTHROPIC_API_KEY",
    "endpoints": ["chat", "responses"],
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsStructuredJson": true,
    "timeoutMs": 60000
  }
}
```

Flags describe the gateway's supported subset, not every upstream feature. Terra tool calling requires Responses upstream, but the gateway exposes no tools on either endpoint. Fable always thinks adaptively; output ceilings include thinking, and the example 60-second deadline is not a long-horizon latency guarantee. Approve product-specific deadlines, conservative prices and ceilings before enablement. Verify account access and canary results separately; this refresh used no paid provider calls. Publish consistent display metadata only on explicitly approved aliases (`GPT-6.1 Terra` / `openai` / `balanced`, or `Claude Fable 5.1` / `anthropic` / `premium`).

### Optional December 2026 routes

These are further opt-in private examples under the same rules: they do not replace the low-cost routes, overwrite the November route IDs, or remap any alias. Existing GPT-6.1 Sol, GPT-6 Astra and Fable 5.1 routes remain valid; move an alias only through a separately approved new alias/version.

```json
{
  "openai-sol-6-2": {
    "id": "openai-sol-6-2",
    "adapter": "openai-compatible",
    "provider": "openai",
    "profile": "openai",
    "model": "gpt-6.2-sol",
    "baseUrl": "https://api.openai.com",
    "credentialBinding": "UPSTREAM_API_KEY",
    "endpoints": ["chat", "responses"],
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsStructuredJson": true,
    "timeoutMs": 60000
  },
  "openai-astra-6-2": {
    "id": "openai-astra-6-2",
    "adapter": "openai-compatible",
    "provider": "openai",
    "profile": "openai",
    "model": "gpt-6.2-astra",
    "baseUrl": "https://api.openai.com",
    "credentialBinding": "UPSTREAM_API_KEY",
    "endpoints": ["chat", "responses"],
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsStructuredJson": true,
    "timeoutMs": 60000
  },
  "anthropic-fable-5-2": {
    "id": "anthropic-fable-5-2",
    "adapter": "anthropic",
    "provider": "anthropic",
    "profile": "anthropic",
    "model": "claude-fable-5-2",
    "baseUrl": "https://api.anthropic.com",
    "credentialBinding": "ANTHROPIC_API_KEY",
    "endpoints": ["chat", "responses"],
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsStructuredJson": true,
    "timeoutMs": 60000
  }
}
```

GPT-6.2 Sol and Astra reject reasoning effort `none`; the gateway never sends it, because only `low|medium|high` are public. Their long-context rates rise above 272K input tokens, so approve a rate card for the context tier the product allows. Fable 5.2 behaves like Fable 5.1 for this adapter (always-on adaptive thinking counted in output, no sampling controls or forced tools), but the Anthropic organization or workspace must have 30-day data retention or requests return 400. Set `"supportsStructuredJson": false` on the Fable 5.2 route for an organization with customer-managed encryption keys, where Anthropic does not offer structured outputs; otherwise the gateway admits structured requests that upstream rejects. `supportsImages` follows the other examples but is not sufficient: the gateway currently rejects image input on every non-fixture route because no billable adapter has a reviewed image-token bound. Fable 5.2 has its own rate limit, separate from Fable 5.1. Verify account access and canary results separately; this refresh used no paid provider calls. Publish display metadata only on explicitly approved aliases (`GPT-6.2 Sol` / `openai` / `balanced`, `GPT-6.2 Astra` / `openai` / `premium`, or `Claude Fable 5.2` / `anthropic` / `premium`).

### Optional January 2027 routes

These are further opt-in private examples under the same rules: they do not replace the low-cost routes, overwrite the November or December route IDs, or remap any alias. Existing GPT-6.2 Astra, GPT-6 Astra, Sonnet 5.5 and Opus 5.5 routes remain valid; move an alias only through a separately approved new alias/version.

```json
{
  "openai-astra-6-3": {
    "id": "openai-astra-6-3",
    "adapter": "openai-compatible",
    "provider": "openai",
    "profile": "openai",
    "model": "gpt-6.3-astra",
    "baseUrl": "https://api.openai.com",
    "credentialBinding": "UPSTREAM_API_KEY",
    "endpoints": ["chat", "responses"],
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsStructuredJson": true,
    "timeoutMs": 60000
  },
  "anthropic-sonnet-5-6": {
    "id": "anthropic-sonnet-5-6",
    "adapter": "anthropic",
    "provider": "anthropic",
    "profile": "anthropic",
    "model": "claude-sonnet-5-6",
    "baseUrl": "https://api.anthropic.com",
    "credentialBinding": "ANTHROPIC_API_KEY",
    "endpoints": ["chat", "responses"],
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsStructuredJson": true,
    "timeoutMs": 60000
  },
  "anthropic-opus-5-6": {
    "id": "anthropic-opus-5-6",
    "adapter": "anthropic",
    "provider": "anthropic",
    "profile": "anthropic",
    "model": "claude-opus-5-6",
    "baseUrl": "https://api.anthropic.com",
    "credentialBinding": "ANTHROPIC_API_KEY",
    "endpoints": ["chat", "responses"],
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsStructuredJson": true,
    "timeoutMs": 60000
  }
}
```

GPT-6.3 Astra rejects reasoning effort `none` and has no Pro or Ultrafast mode; the gateway sends none of these. Its long-context rates apply to the whole request above 272K input tokens, so approve a rate card for the context tier the product allows. Sonnet 5.6 and Opus 5.6 always think adaptively, and thinking counts toward the output ceiling. With no `reasoning_effort`, both default to `medium`, where Sonnet 5.5 defaulted to `high`; an effort level does not mean the same amount of thinking on each model, so test the workload. Opus 5.6 needs an Anthropic organization or workspace with 30-day data retention, or confirmed Legacy ZDR eligibility, or requests return 400; Sonnet 5.6 has no such requirement. On both Claude models, structured schemas with nonstandard keywords such as `nullable` return 400, and a rare schema mismatch arrives as `schema_enforcement_failed`, which the gateway reports as incomplete. Check each product's schemas before enabling `supportsStructuredJson`. As with the December examples, `supportsImages` alone does not enable image input on a non-fixture route. Verify account access and canary results separately; this refresh used no paid provider calls. Publish display metadata only on explicitly approved aliases (`GPT-6.3 Astra` / `openai` / `premium`, `Claude Sonnet 5.6` / `anthropic` / `balanced`, or `Claude Opus 5.6` / `anthropic` / `premium`).

## 3. Apply migrations

```bash
pnpm wrangler d1 migrations apply tkslopper --remote --config deploy/control-plane.jsonc
```

## 4. Set secrets

Generate each value independently, for example with `openssl rand -base64 48`, and paste it at the prompt. Use the **same** signing secret for both Workers, and different values for everything else.

```bash
pnpm wrangler secret put TOKEN_SIGNING_SECRET --config deploy/control-plane.jsonc
pnpm wrangler secret put CREDENTIAL_PEPPER --config deploy/control-plane.jsonc
pnpm wrangler secret put ADMIN_TOKEN --config deploy/control-plane.jsonc
pnpm wrangler secret put TOKEN_SIGNING_SECRET --config deploy/gateway.jsonc
pnpm wrangler secret put UPSTREAM_API_KEY --config deploy/gateway.jsonc
```

For the Claude route, put `ANTHROPIC_API_KEY` instead of `UPSTREAM_API_KEY`. If configuring both providers, use separate bindings and keys. Never put either key in client apps or checked-in configuration.

Keep `ADMIN_TOKEN` in a password manager: it is the break-glass credential for the admin API.

## 5. Deploy

Deploy the gateway first, then the control plane:

```bash
pnpm wrangler deploy --config deploy/gateway.jsonc
pnpm wrangler deploy --config deploy/control-plane.jsonc
curl -sS https://tkslopper-gateway.<subdomain>.workers.dev/healthz
curl -sS https://tkslopper-control-plane.<subdomain>.workers.dev/healthz
```

Both health checks must return `"status":"ok"`. A 500 usually means a missing secret, a signing secret shorter than 32 characters, an `http:` issuer, or a fixture route left in production configuration.

## 6. Protect the dashboard with Cloudflare Access

In Cloudflare Zero Trust, create one self-hosted Access application covering **both** `<control-plane host>/dashboard*` and `<control-plane host>/admin/v1/dashboard`, with an allow policy listing your operators' emails. Use a path-scoped application on `workers.dev` too. Do not enable Access from the Worker's settings: that protects every route, including the `/v1/activations` join-code route students use. Copy the application's audience (AUD) tag into `DASHBOARD_ACCESS_AUD` in `deploy/control-plane.jsonc` and deploy the control plane again.

Do not add a bypass policy. Only `/dashboard*` and `/admin/v1/dashboard` are behind Access; the rest of `/admin/v1/*` requires `ADMIN_TOKEN`.

Add a Cloudflare rate-limiting rule for `POST <control-plane host>/v1/activations` (for example 20 requests per minute per IP). A correct join code is never locked out, so this edge limit is what bounds repeated wrong-code attempts and their hashing cost.

## 7. Make yourself an admin

```bash
read -rs TKSLOPPER_ADMIN_TOKEN && export TKSLOPPER_ADMIN_TOKEN
export TKSLOPPER_CONTROL_PLANE_URL=https://tkslopper-control-plane.<subdomain>.workers.dev
pnpm admin -- admins grant you@example.com
```

Open `<control plane>/dashboard`, sign in through Access, and check that Settings and Classes appear.

## 8. First class

In the dashboard:

1. **Settings, Create product**, for example slug `classroom`.
2. **Settings, Create environment** for that product. The defaults (600 RPM, 2,000,000 TPM, concurrency 20) are sized for a class; change them later with **Edit environment**.
3. **Settings, Set model alias**: for a new environment, alias `text.chat.v1`, endpoint `chat`, route `openai-luna` or `anthropic-haiku`, `max_input_tokens` 400000 (a byte budget), `max_output_tokens` 4096, and approved provider prices in microcents per million tokens (US$0.10 per million is 10000000). Optionally approve public display name (for example `Claude Haiku 5.5`), provider (`anthropic`) and tier (`economy`). Blank fields clear old presentation. These are client-visible labels, never private route details. Add a second alias row with endpoint `responses` if students will use the Responses API; use identical presentation on both rows to publish it on `/v1/models`. Enable image/reasoning/structured-JSON permissions only where the product's contract needs them and has passed its canary. Existing installations must apply `0006_alias_presentation.sql` before deploying these Workers; see [catalogue rollout](../configuration.md#client-model-catalogues).
4. **Classes, Create class** with the alias, budgets and today's time window, add one group per student, then issue all keys and download the student cards.

Check one key before class:

```bash
curl -sS https://tkslopper-gateway.<subdomain>.workers.dev/v1/models -H "Authorization: Bearer tkgk_..."
curl -sS https://tkslopper-gateway.<subdomain>.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer tkgk_..." -H "Content-Type: application/json" \
  -d '{"model":"text.chat.v1","messages":[{"role":"user","content":"Say hello"}]}'
```

## Rolling back

`pnpm wrangler rollback --config deploy/<worker>.jsonc` returns a Worker to its previous version. Pause a class or kill-switch the environment from the dashboard to stop traffic immediately. Migrations are additive; do not delete them.
