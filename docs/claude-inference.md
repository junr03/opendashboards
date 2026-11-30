# Claude subscription inference

This personal self-hosted backend runs the **unmodified Claude Code runtime**
through Anthropic’s official Agent SDK. Claude Code handles browser login,
credential storage and refresh. OpenDashboards does not implement a Claude OAuth
client, import Claude tokens or call undocumented consumer endpoints.

Anthropic currently documents that [Agent SDK and `claude -p` usage signed in
with a Claude plan draws from subscription limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan).
Availability, model access and usage limits follow your account. Any extra usage
you enable in Claude follows your Claude account settings. This backend rejects
API-key sign-in and clears inherited API keys/provider overrides; there is no
automatic switch to separately billed API inference.

## Configure the container

Use Compose environment variables and a separate persistent writable credential
mount. Keep the ChatGPT directory separate if you retain that alternative.

```yaml
services:
  app:
    environment:
      LLM_BACKEND: claude-code
      LLM_MODEL: sonnet
      LLM_DASHBOARD_MODEL: sonnet
      CLAUDE_CONFIG_DIR: /claude
    volumes:
      - /var/lib/opendashboards/state/claude:/claude:rw
```

The mount must exist with mode `0700`, owned by the app container user
(`1000:100` in the electricpeak image). The packaged container initializes it
when `CLAUDE_CONFIG_DIR` is supplied to its `init` command. Do not place credentials
in Compose, Nix, images, Git, browser local storage or an app API request.

`sonnet` is Claude Code’s [latest Sonnet alias](https://code.claude.com/docs/en/model-config).
Use an explicit model ID to pin a version. Model selection is independent from
`LLM_BASE_URL`, `LLM_API_KEY` and Ollama readiness, which are used only by the
`openai-compatible` backend.

## Sign in on the server

After the image and mount are deployed, SSH to the server and run the native
sign-in helper as the app container user:

```sh
docker exec -it opendashboards node scripts/claude-auth.mjs login
```

Follow Claude Code’s instructions, open its URL in your browser, and choose your
Claude subscription account. If it asks you to paste a browser code back into
the terminal, paste it only into that interactive native CLI. No browser on the
server is required. See [Claude Code authentication](https://code.claude.com/docs/en/authentication).

```sh
docker exec opendashboards node scripts/claude-auth.mjs status
```

Check that `connected` is true, then open **Inference** in OpenDashboards and
submit a prompt. To disconnect:

```sh
docker exec -it opendashboards node scripts/claude-auth.mjs logout
```

A signed-out backend starts normally but inference fails with sign-in
instructions. Restarting/recreating the app container retains the mounted
Claude Code state. Do not print or copy the runtime’s credential files.

## Tools, history and performance

All backends share app tool definitions, the stored conversation format,
streaming events, cancellation handling and numeric performance reports. The
Claude adapter provides an in-process MCP server containing only the existing
authenticated OpenDashboards tools. Claude Code’s shell, file, web and subagent
tools are disabled. User/project settings and external MCP configurations are
excluded. Each request runs in a temporary empty directory with a minimal
environment; only the dedicated Claude configuration directory persists.

App tool names in prompts and stored history (such as `list_connections`) are
aliased to their registered MCP names (`mcp__opendashboards__list_connections`)
in both the native executor and stream adapter. Unregistered tools still fail
with “Claude requested an unavailable tool.”

App PostgreSQL remains the conversation source of truth. A fresh native session
receives prior messages as role-tagged JSON context; reasoning stays inside the
native runtime during that turn. It is not resumed across app turns. Dashboard
generation uses the same backend and only publishes a complete, validated
response through the existing repair loop.

Claude timings measure native model rounds, including process/SDK orchestration
and any internal network retries. The SDK does not expose each raw HTTP request,
so HTTP status is unknown and these are not individual HTTP-attempt timings.
Reported retry events are recorded when the SDK emits them. Tool execution is
outside model rounds as delimited by native message events; nested dashboard
generation retains its separate phase. Use end-to-end turn time to compare
providers; interpret per-round throughput with that overhead in mind. Token
counts include cache reads/creation and come from Claude’s usage events. No
prompts, outputs, tool arguments, reasoning or credentials enter performance
logs.

To switch back, change `LLM_BACKEND` and model variables in Compose to `chatgpt`
(with its existing credential mount) or `openai-compatible` (with your Ollama
URL/model). There is no automatic fallback between providers.
