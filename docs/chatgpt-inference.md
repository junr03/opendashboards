# ChatGPT plan inference and Ollama

OpenDashboards supports two explicit deployment backends:

| `LLM_BACKEND` | Inference | Credentials |
| --- | --- | --- |
| `openai-compatible` (default) | Ollama, vLLM, or another Chat Completions endpoint | Optional `LLM_API_KEY` |
| `chatgpt` | OpenAI's public Responses API using your ChatGPT plan | A protected writable `CHATGPT_AUTH_DIR` |

Ollama remains installed and retains its model volume. Selecting ChatGPT does not
change stored dashboards, conversations, data-source credentials, or databases.
Requests never silently fall back to another backend or billing path.

ChatGPT plan usage requires an eligible account, currently Plus or Pro, and the
account's explicit permission. Model availability and limits come from that
account/workspace. This personal self-hosted integration follows OpenAI's
[open-source sign-in flow](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
and [self-hosted VM procedure](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms).
Offering a commercial or hosted service to other people requires the corresponding
OpenAI approval; this setup is for the deployment operator's own server.

## Connect your account

Use a checkout containing this feature with Node 24 and its locked dependencies
(`corepack pnpm install --frozen-lockfile`). On the computer running your browser:

```sh
node scripts/chatgpt-auth.mjs login
```

Open the printed **Continue with ChatGPT** URL. The helper listens only on
`127.0.0.1` on an available port; the callback is `/auth/callback`. It generates
fresh state, nonce and PKCE values, verifies the signed ID token, and checks the
granted plan-usage scope. It never asks you to paste an account password or token.
The success page confirms plan use and links to usage settings.

The default local directory is `~/.config/opendashboards/chatgpt`. Directories
have mode `0700`; files have mode `0600`. For separate accounts/workspaces, pass
`--dir /absolute/protected/account-directory` to every helper command. Each
issued registration is separate, even when accounts have the same email. A later
login reuses that directory's client registration and verifies the same identity.
To grant plan usage after declining it, run `login --consent` for that directory.

For electricpeak, deploy the companion image/Compose changes first; initialization
creates the protected server directory. Then securely transfer only the credential
file, using your own SSH host name if different:

```sh
scp ~/.config/opendashboards/chatgpt/credentials.json electricpeak:/var/lib/opendashboards/state/chatgpt/incoming.json
ssh electricpeak 'docker exec opendashboards node scripts/chatgpt-auth.mjs import --dir /chatgpt --file /chatgpt/incoming.json'
ssh electricpeak 'rm /var/lib/opendashboards/state/chatgpt/incoming.json'
```

The import preserves the server's independent stable host ID. Never copy
`host.json` from your computer over the server's host record. Once imported, let
the server own refreshes: do not use the transferred local credential session
concurrently on your computer. Remove the local `credentials.json` after a
successful transfer (retain `registration.json` and `host.json` for reconnection).
Do not run local logout after transfer: that would revoke the server's session.

Get the models your account can currently use, on the server:

```sh
docker exec opendashboards node scripts/chatgpt-auth.mjs models --dir /chatgpt
```

Set `LLM_MODEL` to an exact listed model slug. `LLM_DASHBOARD_MODEL` can optionally
select another listed model; otherwise it follows `LLM_MODEL`. No model is assumed
to be available to every account.

## Select the backend in Compose

On electricpeak, change the app's Compose environment and deploy normally:

```yaml
environment:
  LLM_BACKEND: chatgpt
  CHATGPT_AUTH_DIR: /chatgpt
  LLM_MODEL: <slug-from-your-account-catalog>
  LLM_PERFORMANCE_METRICS: "true"
volumes:
  - /var/lib/opendashboards/state/chatgpt:/chatgpt
```

Keep the existing Ollama endpoint and service configuration available. The
ChatGPT backend uses the fixed public `https://api.openai.com/v1/responses` route;
it does not use `LLM_BASE_URL` or `LLM_API_KEY`. It skips local-model readiness
checks. Ollama's provisioned model is configured independently, so changing the
ChatGPT model does not ask Ollama to download it. No public inference port is
needed. Container startup and settings remain container configuration, not Nix
application options.

For a development Compose deployment, add a protected writable bind mount with a
Compose override and set `CHATGPT_AUTH_DIR` to its **container** path. Ensure the
container user can read and atomically replace files there. Do not mount your
whole home directory or use the repository as a credential store.

To switch back, set `LLM_BACKEND=openai-compatible`,
`LLM_BASE_URL=http://opendashboards-ollama:11434/v1`, `LLM_MODEL=qwen3:8b`, and
`LLM_WAIT_FOR_MODELS=true` in electricpeak Compose. The alternate backend remains
available; no data migration or model download is required if its cache remains.

## Account state, limits, and sign-out

The account menu's **Inference settings** shows the active backend, model and
connected ChatGPT account. **Using ChatGPT plan** and **Manage usage** appear near
chat when selected. The account does not replace your OpenDashboards login.
Prompts, conversation context and tool results sent to the model leave the server;
source credentials and the application's persistent data stay on your deployment.

```sh
docker exec opendashboards node scripts/chatgpt-auth.mjs status --dir /chatgpt
docker exec opendashboards node scripts/chatgpt-auth.mjs logout --dir /chatgpt
```

Sign-out attempts remote session revocation, then clears local tokens while
retaining the registration and host ID. If revocation cannot be confirmed, the
helper says so and points to [ChatGPT usage settings](https://chatgpt.com/settings/usage).
A temporary infrastructure/refresh failure preserves credentials. An unusable
refresh token clears tokens and requires reconnection using the retained client.
Refreshes are serialized with a filesystem lock and the rotating token set is
replaced atomically. If a process crashes while holding `session.lock`, stop all
processes using that directory before removing that lock directory and restarting.

A usage-limit error stops the request and directs you to **Manage usage**. It does
not establish a reset time or mean your entire plan is exhausted. Permission or
eligibility errors require checking the selected account/workspace, not repeated
automatic sign-ins. Follow the local login/import steps to reconnect.

## Protocol and validation

The ChatGPT adapter sends `store:false`, `stream:true`, full input history and only
the [preview-supported fields](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations).
It converts system instructions to developer messages and supplies local functions
through `additional_tools`. Encrypted reasoning output is replayed within the
current tool loop, then released; existing local conversation storage remains the
source of history. Buffered dashboard generation consumes a Responses stream to a
successful terminal event before returning a document for validation. Failed,
incomplete and truncated responses cannot publish partial dashboards.

The existing performance panel and session reporter cover both backends. Buffered
calls still have no observable first-token time. ChatGPT request wall time includes
any token renewal required before the model request; effective tokens/s is not
server decode-only throughput. Credentials, prompt text and response text do not
enter measurement records.

Automated checks use signed identity fixtures, local HTTP/SSE Responses fixtures,
the actual SDK tool loop and production-browser create/edit/reload flows for both
backends. They verify integration behavior, not your account's live eligibility,
available models, or real hosted-model latency. Those require your interactive
sign-in and a representative prompt after deployment.
