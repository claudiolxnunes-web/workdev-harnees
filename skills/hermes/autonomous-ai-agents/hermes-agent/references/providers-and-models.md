# Providers & Model Aliases

Set via `hermes model` (picker) or `hermes setup`. 35+ provider profiles ship as
plugins under `plugins/model-providers/`; user plugins of the same name override.
Full docs: https://hermes-agent.nousresearch.com/docs/integrations/providers

### Providers

| Provider | Auth | Key env var(s) |
|----------|------|----------------|
| openrouter | API key | `OPENROUTER_API_KEY` |
| anthropic | API key | `ANTHROPIC_API_KEY` (also `CLAUDE_CODE_OAUTH_TOKEN`) |
| nous | OAuth device code | `hermes auth add nous` (or `NOUS_API_KEY`) |
| openai-codex | OAuth | `hermes auth add openai-codex` |
| qwen-oauth | OAuth | `hermes auth add qwen-oauth` |
| minimax-oauth | OAuth | `hermes auth add minimax-oauth` |
| gemini | API key | `GOOGLE_API_KEY` or `GEMINI_API_KEY` |
| xai | API key | `XAI_API_KEY` (SuperGrok OAuth also supported) |
| deepseek | API key | `DEEPSEEK_API_KEY` |
| zai (GLM) | API key | `GLM_API_KEY` / `ZAI_API_KEY` |
| minimax / minimax-cn | API key | `MINIMAX_API_KEY` / `MINIMAX_CN_API_KEY` |
| kimi-coding / -cn | API key | `KIMI_API_KEY` / `KIMI_CN_API_KEY` |
| alibaba (+coding-plan) | API key | `DASHSCOPE_API_KEY` / `ALIBABA_CODING_PLAN_API_KEY` |
| xiaomi | API key | `XIAOMI_API_KEY` |
| huggingface | Token | `HF_TOKEN` |
| fireworks / novita / nvidia / deepinfra / gmi / arcee / stepfun / upstage / kilocode / ai-gateway / opencode-zen / opencode-go / ollama-cloud | API key | `<NAME>_API_KEY` |
| bedrock / vertex / azure-foundry | Cloud SDK / key | AWS SDK creds / Vertex ADC / `AZURE_FOUNDRY_API_KEY` |
| custom | Config | `model.base_url` + `model.api_key` in config.yaml |

GitHub Copilot (`copilot`, `copilot-acp`) is a labs plugin, not core: `hermes plugins install github-copilot`, then `hermes auth add copilot` (https://github.com/NousResearch/hermes-labs-plugins/tree/main/github-copilot).

Multiple credentials per provider pool and rotate automatically (`hermes auth`).
Fallback chain when the primary fails: `hermes fallback add|remove|list`.

### User-defined model aliases

Work with `/model <name>` in CLI and every gateway platform. Resolved by
`hermes_cli/model_switch.py::resolve_alias()`; user aliases are checked BEFORE
the built-in table, so a user `sonnet`/`grok` shadows the built-in.

```yaml
# Full form
model_aliases:
  fav:
    model: claude-sonnet-4.6
    provider: anthropic
  local-qwen:
    model: qwen3.5:397b
    provider: custom
    base_url: "https://ollama.com/v1"
  theta:
    model: theta-1
    provider: custom
    base_url: "https://theta.example.com/v1"
    key_env: THETA_API_KEY        # or: api_key: "${THETA_API_KEY}"

# Short form ("provider/model"), also via CLI:
#   hermes config set model.aliases.fav openrouter/anthropic/claude-sonnet-4.6
model:
  aliases:
    fav: openrouter/anthropic/claude-sonnet-4.6
```

`/model fav` — session-scoped; add `--global` to persist as default.

An alias with its own `base_url` authenticates with its own credential
(`api_key`, which also accepts a `"${VAR}"` reference, or `key_env`). With
neither set the key is resolved from the alias HOST, never carried over from
the provider that was active before the switch.

Built-in aliases (catalog-resolved against the active provider): `sonnet`,
`opus`, `haiku`, `claude`, `gpt5`, `gpt`, `codex`, `o3`, `o4`, `gemini`,
`deepseek`, `grok`, `llama`, `qwen`, `minimax`, `nemotron`, `kimi`, `glm`,
`step`, `mimo`, `trinity`.

### Default model, fallback chain, and expired free models

- **Cron jobs and auxiliary tasks inherit the DEFAULT model** when they pin none. A model whose free period ended returns HTTP 404 and silently kills every scheduled job while interactive chat (running on whatever `/model` set for the session) keeps working. When jobs report `last_error`, check `model.default` before debugging anything else.
- Set it with `hermes config set model.default <provider/model>`; verify with `hermes config get model.default`. `patch`/`write_file` refuse config.yaml by design — `hermes config set` is the only path (and it round-trips the file without dropping comments).
- The fallback chain lives in config.yaml only, and `hermes fallback add` is interactive-only. Set it non-interactively (inline JSON list is accepted):
  `hermes config set fallback_providers '[{"provider":"nous","model":"deepseek/deepseek-v4.1-flash-1017"}]'`
  then confirm with `hermes fallback list` (prints primary + chain). The gateway adopts the chain at the next turn start — no restart needed.
- **Verify the chain link by link before reporting it done.** A plausible-looking chain fails silently on the dead link — usually the first hop — at the worst moment. Two checks cost no generation tokens:
  1. `hermes auth list` — every provider named in the chain must show a credential; the `←` marks the active one and tells you which account would actually answer. Entries backed by `.env` show `source: env:VAR` and no visible key.
  2. The exact model ID exists on that provider: `GET <base_url>/models` with `credential_pool.<provider>[i].access_token` from `$HERMES_HOME/auth.json` (openrouter `https://openrouter.ai/api/v1`, openai-api `https://api.openai.com/v1`, nous `https://inference-api.nousresearch.com/v1`). This catches a renamed or retired ID that the chat probe would only surface as a wasted failover hop. A pool entry with no `access_token` is `.env`-backed — read the var from `.env` instead.
- **Ordering semantics worth stating to the user:** the same model under two providers is legitimate, not a duplicate — the first hop covers "this provider's route (OAuth expiry, quota, outage) is broken, the model is fine". When the user pays by choice, keep the paid hops ahead of the free tier and say so in the confirmation.
- Back up before rewriting a chain: `cp $HERMES_HOME/config.yaml $HERMES_HOME/config.yaml.bak-$(date +%Y%m%d-%H%M%S)`. `hermes config set` round-trips comments, but the backup is free.
- Re-read the result with `hermes config get fallback_providers`; do not verify by importing a YAML library from the ambient python — that module is not guaranteed installed, and the CLI already parses the file authoritatively.
- **Free tiers are fair-share throttled, not just free**: an available free model can answer for hours and then return HTTP 429 `rate_limited` on the one cron that matters. The setup that survives is free primary + one cheap paid fallback; paid tokens are spent only when the free route throttles or 5xx's.
- Probe a model before committing to it WITHOUT booting the agent: `hermes -z "..." -m <model>` constructs the whole agent (tools, skills, context) and can hang for minutes. Instead read `providers.nous.access_token` and `providers.nous.inference_base_url` from `$HERMES_HOME/auth.json` and POST a ~20-token `/chat/completions` (repeat once with a `tools` array to confirm tool-calling) — result in ~2 s.

### Aggregators and local OpenAI-compatible endpoints (`provider: custom`)

A custom `base_url` (local router, proxy, free-model aggregator) exposes hundreds of model ids, most of them dead. Four rules before you persist any of them as default:

- **Read the catalog's availability fields, not just the ids.** `GET <base_url>/models` lists models with no credential behind them; check `available`, `unavailable_reason` (`no_key`) and `execution_status` (`needsKey`). A plausible id in that list can be 100% dead — the chat call answers `no_providers_configured` / "No provider key is set up for any provider that has this model".
- **A session label is not proof of routing.** When the header says the model was switched to X, an `auto:*` / router primary may still be serving with whatever upstream it chooses — the probe response's `choices[0].model` (or `model`) names what really answered. Users read that label; correct them with the probe result rather than repeating it.
- **Always probe WITH a `tools` array before `--global` / `model.default`.** Agent work needs tool calling: a model that answers plain chat can reject tools outright ("this request needs tool calling, but none of your available models support tools") or answer without emitting `tool_calls`, which breaks every tool-using turn and every cron job. No `tool_calls` on a prompt that asked for one = do not make it default.
- **Copy the id literally.** Aggregators concatenate provider slugs into ids (`qwen` + `qwen3.8-max-previewfree`); a "cleaned up" or normalized id resolves to nothing. Paste exactly what the catalog returned.

Also worth reading on a failed call before retrying: `X-RateLimit-Limit` / `-Remaining` / `-Reset` headers give the real ceiling (aggregators usually cap requests per minute, e.g. 120), and `GET <base_url>/usage` reports the month's requests/tokens with per-key `requestCap` / `tokenCap`. Upstream free keys self-pause ("key is paused by provider free limits and comes back in about 24 hours") — switch model id instead of retrying the same one.

When a provider looks unconfigured because its env var is missing from `.env`, run `hermes auth list` before concluding anything: keys stored in the credential pool (`auth.json`) are not env-backed and work fine — an `OPENROUTER_API_KEY` absent from `.env` can still sit in the pool as `openrouter/api-key-1`.
