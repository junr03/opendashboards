# Model picker

The Build panel offers the deployment default (`LLM_BACKEND`, `LLM_MODEL`,
`LLM_DASHBOARD_MODEL`) plus entries in the `LLM_MODELS` JSON environment variable.
Configure this in Docker Compose, for example:

```yaml
environment:
  LLM_BACKEND: claude-code
  LLM_MODEL: sonnet
  CLAUDE_CONFIG_DIR: /claude
  LLM_BASE_URL: http://opendashboards-ollama:11434/v1
  LLM_MODELS: >-
    [{"id":"opus","label":"Claude Opus","backend":"claude-code","model":"opus"},
     {"id":"qwen","label":"Local Qwen 8B","backend":"openai-compatible","model":"qwen3:8b"}]
```

Each entry needs a unique stable `id`, `label`, `backend`, and `model`.
`default` is reserved. Optional `dashboardModel` selects a different generation
model within that entry's backend; otherwise generation uses its `model`.
There can be up to 50 extra choices. Invalid catalog configuration fails startup.

Supported backends are `claude-code`, `chatgpt`, and `openai-compatible`.
Use model IDs supported by your server or subscription. Claude aliases such as
`sonnet`, `opus`, and `haiku` follow [Claude Code model configuration](https://code.claude.com/docs/en/model-config). This is an operator
allowlist, not a promise of account entitlement or server capacity. Install local
models in Ollama separately. Hosted entries share the backend's existing protected
login, and all OpenAI-compatible entries share `LLM_BASE_URL` and `LLM_API_KEY`.
Every configured hosted backend needs its protected auth directory configured and
mounted. The picker reports its sign-in state and links to usage/settings.

Selection is remembered per app in this browser. Each new turn captures the
choice, including its tools' dashboard generation. Switching during a turn only
changes subsequent turns. Reloads retain the choice; removed choices fall back to
the deployment default once the catalog loads. If a removed choice is sent before
the catalog loads, the server rejects it without inference. Existing clients omitting `modelId` keep default behavior.
Requests may only select catalog IDs; they cannot override endpoints or secrets.
Concurrent users' selections are isolated. Stored conversation history stays in
the app database and is reused when switching models. No database migration is
required.
