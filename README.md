# nome

nome runs a two-agent OpenSpec workflow on one VPS. **Nomarch** discusses requirements, writes specs, and reviews the result. **scribe** implements changes and writes tests. You approve the spec and the reviewed change. Git carries the handoff and stores the record.

## Install as a Pi plugin

Nome includes a Pi package manifest. Its `pi.extensions` entry registers `./extensions/nome.ts`, so Pi discovers the Nome command, `git` tool, and Nome workflow tool when it loads the package.

Install the checkout into your Pi profile from the directory that contains `nome`:

```sh
npm --prefix nome ci --ignore-scripts
pi install ./nome
```

For a one-off session without installing it into the profile, run `pi -e ./nome`. From inside the Nome checkout, use `pi install .` or `pi -e .`. Pi reads the package manifest and loads the extension automatically; you do not need to pass `-e extensions/nome.ts` separately.

### Runtime dependencies

- Node.js 22.20 or newer and npm (for installation and the OpenSpec CLI).
- Git on `PATH`.
- Rootless Podman with `slirp4netns` for Scribe and project checks.
- Pi with an authenticated model provider. Pi supplies `@earendil-works/pi-coding-agent` and `typebox`, which Nome declares as optional peer dependencies. `typebox` is also a local development dependency for tests and type checking.
- OpenSpec, installed by `npm ci --ignore-scripts` as `@fission-ai/openspec` and invoked from `node_modules/.bin/openspec`.

Build the local images from the checkout. `localhost/nome-pi:1` is the default Scribe image. `localhost/nome-pi:2` is the default for inferred Node checks and `npm-ci` setups; Nome downloads locked dependencies for projects using `npm-ci` setup and runs checks with networking disabled. Projects with other setup requirements can use a prepared image.

```sh
podman build -t localhost/nome-pi:1 -t localhost/nome-pi:2 -f deploy/Containerfile .
```

The Nome extension resolves the engine and integrations from the package root by default. Set `NOME_SOURCE` only to use a different Nome checkout.

### Environment and state

Nome prefers `NOME_*` variables and still accepts the older `ALEXANDRIA_NOME_*` names:

| Variable | Legacy fallback | Purpose |
| --- | --- | --- |
| `NOME_SOURCE` | `ALEXANDRIA_NOME_SOURCE` | Nome engine checkout. Defaults to the package root. |
| `NOME_STATE` | `ALEXANDRIA_NOME_STATE` | Private state directory. Defaults to `${XDG_STATE_HOME:-~/.local/state}/alexandria/nome`. |
| `NOME_SCRIBE_TIMEOUT_MS` | `ALEXANDRIA_NOME_SCRIBE_TIMEOUT_MS` | Scribe timeout in milliseconds, from `0` to one day. |

Nome reuses an existing `~/.local/state/alexandria/nome/` directory when the new default directory is absent. Saved sessions keep the `alexandria:nome` custom session marker, so Pi can reopen chats that were started with the earlier Alexandria bridge. Existing `.pi/nome.json` projects and the older draft, approve, and integrate actions continue to work.

Nome activates in a folder through `/nome`, a trusted `.pi/nome.json`, or a saved Nome session marker. Research-specific folder checks belong to Alexandria; Nome does not require the chat to be outside an Alexandria investigation folder.

## Local demo

Run `npm run demo` from the checkout after `npm ci --ignore-scripts`. Open the loopback URL and use the username and password printed in the terminal. Create a change with a request like “Update the greeting,” then try the spec and integration approvals.

The demo uses scripted agent replies and real Git and OpenSpec operations in a disposable repository. It needs no model credentials or containers. Press Ctrl+C to stop and remove the demo repository. If port 8765 is already in use, run `NOME_DEMO_PORT=8766 npm run demo`.

## VPS setup

Install Node.js 22.20 or newer, Git, and rootless Podman with `slirp4netns`. Use a dedicated unprivileged user with a working rootless Podman setup. The examples below assume the source checkout is at `~/nome`.

From that checkout:

```sh
npm ci --ignore-scripts
podman build -t localhost/nome-pi:1 -t localhost/nome-pi:2 -f deploy/Containerfile .
mkdir -p ~/repositories ~/.config/nome
chmod 700 ~/.config/nome
git clone --bare <repository-url> ~/repositories/example.git
cp nome.config.example.json ~/.config/nome/config.json
install -d -m 700 ~/.config/nome/nomarch
```

Edit the JSON to set absolute paths, a repository ID and target branch, a local test image, and one or more test commands as argv arrays. If a target is missing, create it in the bare clone before starting nome. Use a test image with dependencies already installed because project checks run with networking disabled. For a dependency-free Node project, pull `docker.io/library/node:22-bookworm-slim` and use that image as `testImage`. nome starts containers from local images.

Sign in to Nomarch's Pi profile on the VPS and list available model IDs:

```sh
podman run --rm -it --userns=keep-id --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -v "$HOME/.config/nome/nomarch:/pi-auth:rw,Z" \
  -e PI_CODING_AGENT_DIR=/pi-auth localhost/nome-pi:1 \
  pi auth login openai-codex

podman run --rm -it --userns=keep-id --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -v "$HOME/.config/nome/nomarch:/pi-auth:rw,Z" \
  -e PI_CODING_AGENT_DIR=/pi-auth localhost/nome-pi:1 \
  pi --list-models openai-codex
```

Open the Pi login link in your browser and follow its instructions for returning the authorization code or URL. Set the selected model ID in the Nomarch configuration. Pi refreshes OAuth credentials in Nomarch's private profile. Put the following variables in `~/.config/nome/environment` with mode 0600. Set a random password of at least 20 characters and the API key for scribe's endpoint. The example uses DeepInfra.

```dotenv
NOME_PASSWORD=replace-with-a-random-password
DEEPINFRA_API_KEY=replace-with-your-key
```

Install the user service, updating the example unit if your Node binary or source path differs.

```sh
install -Dm644 deploy/nome.service ~/.config/systemd/user/nome.service
systemctl --user daemon-reload
systemctl --user enable --now nome.service
journalctl --user -u nome.service
```

To keep a user service running after logout, an administrator can enable lingering for the VPS account with `loginctl enable-linger`.

On your workstation, open an SSH tunnel:

```sh
ssh -N -L 8765:127.0.0.1:8765 nome@your-vps
```

Open `http://127.0.0.1:8765` and sign in as `nome` with `NOME_PASSWORD`.

## Workflow and operation

1. Pick a repository, create a change ID, and describe the request to Nomarch. Continue discussing until the proposal, spec, and tasks are ready.
2. Approve the spec revision. scribe edits a disposable checkout, nome runs the configured checks on a fresh checkout, and Nomarch reviews the result. nome runs up to two correction rounds before pausing for your decision.
3. Approve integration after you read the diff and review. nome archives the OpenSpec change and advances the local target branch in the bare repository. Publish the target branch separately when ready.

A message sent after spec approval reopens discussion and requires fresh spec approval. If the target branch moves, cancel the change and open a fresh change from the updated target. Cancelled branches remain under `refs/heads/nome/`. Restarting after interruption pauses the last committed checkpoint. Use **Resume** to continue. Back up the bare repositories, including the `nome/*` branches, to retain the workflow history.

Nome streams Pi events instead of buffering the whole run. The total event stream has no output cap; individual events that Nome needs to read and retained stderr are bounded. Output limits for ordinary commands and checks still apply.

When a provider limit or an oversized Pi event interrupts Scribe implementation, Nome pauses and saves any partial edits it can safely validate. Resolve the cause, then resume the current handoff in Pi or click **Resume** in the web UI. The approved spec and task status stay in place. If the workspace cannot be saved safely, Resume uses the last saved revision instead.

If verification stops on a confirmed check-environment failure, such as a missing configured runner, a check container that cannot start, or a local npm script tool that is absent because no dependency setup was selected, Nome keeps the candidate and pauses at the check step without consuming a correction or starting Scribe again. Fix the check setup and resume without findings to rerun verification against the saved candidate. In `/nome-config`, editing repository tests lets you choose between a prepared image and `npm-ci`, and preserves an existing `npm-ci` setup unless you change it. `npm-ci` still requires a root `package-lock.json` and unchanged npm dependency inputs from the approved plan. Ordinary failing tests and unrecognized failures still return to Scribe through the normal correction rules.

For Pi handoffs, status and review responses are compact structured summaries with the current status/step, revision, review availability, latest implementation summary, latest check evidence, and bounded changed paths. They omit the full diff, cumulative review log, and execution logs. Use `nome inspect` with the current candidate revision and a literal repository-relative path to read a bounded file slice or path-scoped diff from the private candidate Git tree; pass `kind` (`file` or `diff`) and `offset`/`limit`, and follow `nextOffset` for continuation. Inspection is read-only, rejects stale revisions and unsafe paths or symlinks, and leaves the working folder untouched. Review verdicts remain bound to the reviewed candidate revision. The web UI and legacy draft/approve/integrate flow keep their full diff presentation.

When a Pi approval dialog is missed, times out, is dismissed, or is interrupted, the proposal stays pending in Nome's private state for that Pi chat and target checkout; no snapshot is created and no Scribe work starts. A declined dialog reports the saved pending change ID, target, and reopen instructions. `nome status` reports an `awaiting-approval` proposal with its change ID and target even when an earlier handoff exists; unqualified status also lists pending proposals from sibling repositories in the same chat, marks multiple matches as ambiguous, and preserves active handoff status. Reopen the exact saved proposal without regenerating artifacts by calling `nome approve` with the pending change ID, adding `repository` when it targets a sibling workspace repository; Nome shows the same proposal and saved check profile dialog again. Nome revalidates the target checkout and branch, canonical reference repository identity, active handoff guard, and saved check settings after confirmation, rejects stale or duplicate starts, keeps the pending record through provisional setup, and removes only that pending record after approval queues implementation and the handoff pointer is stored. Failed provisional drafts are retired without cancelling a running handoff. Use `nome cancel` with the matching pending change ID (and `repository` for sibling targets) to discard just that pending proposal without touching an active handoff. Each Pi chat has independent pending slots per repository, and a new delegate in the same slot replaces the previous pending proposal without merging old inputs.

The service runs one agent or check job at a time across all configured repositories. Each repository can have one active change. v1 uses OpenSpec's standard spec-driven artifacts and requires at least one spec delta. Project checks run outside agent containers and have no model credentials.

Scribe failure diagnostics retain the model's reported error message and, when needed, process stderr in the private `scribe-logs/*.events.jsonl` files and workflow failure status. Messages are bounded and credentials are redacted; full prompts and model responses are not saved as diagnostic logs. Model errors are logged when received, including errors followed by a successful retry.

## Harness adapter contract

Set a role's `adapter` to `command` and supply a `command` argv array available in that role's image. The process receives one JSON object on stdin. The request includes `role`, `phase`, `change`, `prompt`, `provider`, `model`, an optional `thinking` setting, and `workspace` (`/workspace`). Return one JSON object on stdout and send diagnostics to stderr.

| Phase | Result |
| --- | --- |
| `discuss` | `{ "message": "...", "artifacts": { "proposal.md": "..." } }` with an optional complete artifact set |
| `implement` | `{ "summary": "...", "completed": [1] }` and edits under the workspace |
| `review` | `{ "verdict": "pass", "findings": "..." }` using `pass` or `changes` |

For scribe or another Pi-backed role, set `endpoint.baseUrl` to the base URL for an OpenAI Chat Completions-compatible provider and `endpoint.apiKeyEnv` to the name of its key environment variable. Set `provider` to a custom ID, such as `scribe-api`, and `model` to the provider's exact model ID. Don't append `/chat/completions` to the base URL. Set `endpoint.contextWindow` and `endpoint.maxTokens` if the model needs limits different from the defaults of 128,000 context tokens and up to 8,192 output tokens. Agent containers need a route to the endpoint.

For a Pi provider that needs OAuth, use the role's private `authDir`. Built-in API-key profiles such as `deepseek` can use `env: ["DEEPSEEK_API_KEY"]`. The endpoint setup creates a disposable Pi profile and reads its key from the environment, so configure it without `authDir`.

## Verification

Run `npm test` to exercise the Git workflow against two disposable repositories and the real OpenSpec CLI, plus the moved Nome Pi plugin tests in `test/nome-config.test.mjs`. The plugin tests use disposable Git repositories and scripted Pi and Podman shims; the full handoff and draft cases run when `node_modules/.bin/openspec` is installed. The test runner substitutes deterministic agent and check responses. Smoke-test real model credentials and Podman on the deployment host.
