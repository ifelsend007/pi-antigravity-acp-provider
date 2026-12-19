# pi-antigravity-acp-provider

A first-class [Pi](https://github.com/earendil-works/pi) provider for **Google Antigravity** through its official ACP server.

> **Important:** this package no longer uses `@google/gemini-cli`. The Gemini CLI individual Code Assist login path was retired and is not a supported authentication route. Antigravity/`agy` is the target runtime.

## Features

- Registers `antigravity-acp/*` models backed by Google Antigravity.
- Uses ACP protocol v1 and the official TypeScript SDK.
- Collapses Antigravity's effort-qualified IDs into one entry per model; Pi's Shift+Tab reasoning control selects low/medium/high and, where advertised, xhigh dynamically. Discovery probes each advertised model's own thought levels, then restores the original model and effort.
- Estimates token costs from known model-family catalog rates; these are reference estimates, not Antigravity subscription charges.
- Supports Pi streaming, cancellation, usage/quota metadata (including structured JSON quota errors and reset times), lifecycle cleanup, and persisted ACP session restoration across Pi restarts. Permanently invalid native history is discarded so the next turn rebuilds a fresh session from Pi context.
- Routes compatible Pi tools through an authenticated loopback MCP bridge; doctor/status names omitted tools and their reasons.
- Supports persisted `default`, `auto-edit`, and `yolo` Antigravity permission modes. The requested default is `yolo`; switching to a prompting mode retains the single-use, fail-closed Pi permission broker.
- Advertises no ACP filesystem or terminal client capabilities.
- Provides setup, auth-health, logout/account-switching, qualification, quota, and runtime-update commands.
- Automatically checks for newer managed ACP runtimes once per day, with `automatic`, `notify`, and `manual` update modes.
- Uses an Ed25519-signed runtime catalog with exact Google artifact URLs, archive hashes and sizes, strict two-file extraction, pre-activation ACP identity/version validation, immutable releases, rollback retention, musl rejection, macOS quarantine cleanup, and Windows process-tree handling.

## New-user setup

Install from the official Pi package gallery/npm:

```bash
pi install npm:pi-antigravity-acp-provider
pi
```

To run from source instead:

```bash
git clone https://github.com/ifelsend007/pi-antigravity-acp-provider.git
cd pi-antigravity-acp-provider
npm install
pi --no-extensions -e ./extensions/index.ts
```

In Pi:

1. Optionally run `/antigravity-acp setup` for a runtime/auth preflight.
2. Run `/login`.
3. Choose **Sign in with an account**.
4. Choose **Google Antigravity (ACP)**.
5. If needed, wait for the official ACP server download and extraction. Progress is shown; the Linux build observed during development expands to about 1.8 GB.
6. Complete the Google login in the browser.
7. Run `/antigravity-acp setup` again to perform a network auth probe and model discovery.
8. Run `/model` and select one of the `antigravity-acp` models.
9. Press **Shift+Tab** to choose the reasoning effort. Only tiers advertised by Antigravity are exposed. A model with a single tier (for example Argon Medium during rollout) remains a reasoning model with that tier; the provider does not invent Low/High variants.
10. Send a prompt. The default permission mode is `yolo`, so Antigravity-native commands, edits, and bridged `pi_` tool calls can run without confirmation.

The provider first looks at `AGY_ACP_BIN`, then its verified managed `~/.local/opt/agy-acp/current/` release, `~/.local/bin/agy_acp_server.par`, and `PATH`. Set `AGY_ACP_BIN` to explicitly prefer an externally managed runtime. If absent, it installs the platform build published in the ACP registry. A global `agy` or `gemini` command is not required.

Loopback MCP traffic is exempted from proxies in the ACP child environment. Explicit `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (and lowercase variants) are preserved. On macOS, when none are explicitly set, the provider probes enabled system HTTP proxy settings to avoid automatic SOCKS selection unsupported by the bundled Python runtime. Set `PI_ANTIGRAVITY_ACP_PROXY` to an absolute HTTP/HTTPS proxy URL to explicitly override child proxy settings; the provider does not log the override or change its parent environment. Existing `NO_PROXY` lists and TLS certificate overrides are retained.

Standalone Pi builds also need Node.js to run the ACP supervisor. The provider looks for `node` or `nodejs` on `PATH`; set `NODE` to the executable path if neither is available. On NixOS with Home Manager, `programs.pi-coding-agent.extraPackages = [ pkgs.nodejs ];` adds Node to Pi's `PATH`. An explicit `SSL_CERT_FILE` is preserved; otherwise the provider uses `NIX_SSL_CERT_FILE` or a readable system CA bundle when available.

### SSH and headless Google login

When Pi is running over SSH, or on Linux without `DISPLAY`/`WAYLAND_DISPLAY`, `/login` automatically uses a manual browser relay:

1. Pi prints the Google authorization URL instead of trying to launch a browser on the server.
2. Open that URL in a browser on your local machine and finish Google sign-in.
3. Google redirects to an Antigravity loopback URL. The page may show a connection error because `127.0.0.1` refers to your local machine; copy the **complete final URL** from the browser address bar.
4. Paste that URL into Pi. The provider validates its host, port, path, and OAuth state, then relays it to Antigravity's loopback listener on the server. An SSH port-forward is not required.

Set `PI_ANTIGRAVITY_ACP_OAUTH_MODE=manual` to force this flow, or `PI_ANTIGRAVITY_ACP_OAUTH_MODE=browser` to force normal browser launch. OAuth URLs and callback codes are kept in a private temporary directory only for the duration of login and are never logged or persisted by this package.

For API-key authentication, choose **Enter an API key** and then **Antigravity Gemini API key** in `/login`, or set `GEMINI_API_KEY` before starting Pi.

Antigravity owns OAuth tokens under `~/.gemini/antigravity-acp/`; Pi stores only a non-secret configured marker. Existing `agy` CLI credentials and Gemini CLI credentials should not be assumed to authenticate this separate ACP server.

### Model availability

The model catalog comes from the official ACP server. ACP 1.4.x exposes model and thinking level as separate selectors; the provider combines them for discovery and confirms both when applying Pi's reasoning choice. If a model change only partially succeeds, the affected session is discarded before retrying, rather than reusing a stale model selection. The offline catalog keeps Gemini 3.8 Flash first; listing Argon does not establish account eligibility. The last successfully discovered catalog is saved in Pi's model store and restored at the next startup, before Pi resolves `enabledModels` and `--model` patterns, so newly advertised models stay selectable before the network refresh finishes. A successful model listing or selection is not an inference/access probe: newly listed models can still fail because of plan eligibility, staged rollout, or backend availability. Run `/antigravity-acp models` to print the live catalog for the current account, and treat a model missing from it as not offered: the server rejects ids it did not compile in with `Model '<id>' is not available for the current authentication method`, so writing an id into `settings.json` cannot add one (see `docs/PROTOCOL-MAPPING.md` §2 for the measured allowlist). Claude models exist upstream but are served by the sibling `antigravity` provider, not by ACP.

### macOS credential storage

On macOS the Antigravity server keeps the consumer token in the login keychain (service `gemini`, account `antigravity-acp`) and uses the 0600 file `~/.gemini/antigravity-acp/acp_token.json` only when that keychain is unusable. A keychain that is empty while a refreshable token file exists therefore leaves the server with no credentials it can see: every new ACP server process reports `Credentials missing or invalid`, opens interactive Google consent (which forces the consent screen on every process), and can exceed the session-setup deadline. This provider detects exactly that mismatch and pins the child to the secure-file backend it inspects, so the saved login is reused. Set `AGY_ACP_FORCE_FILE_STORAGE` yourself to take full control of the choice. `doctor`/`status` reports the expected backend as `Credential storage (preflight):`, since the running server's own functional probe can still fall back to the file store. An explicit `GEMINI_HOME` relocates the whole tree, including the token file, and is honored by setup, health checks, logout, and the credential-storage decision.

## Commands

```text
/antigravity-acp setup
/antigravity-acp doctor
/antigravity-acp doctor --verbose
/antigravity-acp status
/antigravity-acp models
/antigravity-acp quota
/antigravity-acp update
/antigravity-acp updates [automatic|notify|manual]
/antigravity-acp qualify
/antigravity-acp logout
/antigravity-acp account
/antigravity-acp permissions
/antigravity-acp permissions default
/antigravity-acp permissions auto-edit
/antigravity-acp permissions yolo
/antigravity-acp no-danger
/antigravity-acp danger
/antigravity-acp tool-activity [off|compact|full]
/antigravity-acp cli [status|update|root [dir]|updates [automatic|notify|manual]]
```

Permission, runtime-update, and tool-activity modes are saved in `$PI_CODING_AGENT_DIR/antigravity-acp-provider/config.json` (where `PI_CODING_AGENT_DIR` defaults to `~/.pi/agent`). Runtime updates default to `automatic` (only provider-managed installations are replaced), and `toolActivity` defaults to `off` in this fork; optional values are `compact` (one line per Antigravity `tool_call` start) and `full` (all updates and details). ACP session bindings are saved beside the config in `sessions.json`.

Two hand-edited keys live in the same file and survive every wizard write. `launchTempRoot` pins the directory the server unpacks itself into; its `launch-*` directories are reclaimed when their owning processes are gone. `toolActivity` exists because Antigravity's ACP stream carries tool activity but no thought content, and Pi has no channel for another agent's tool calls, so the only place it could go is the thinking block; `off` keeps that block empty for real reasoning, and `/antigravity-acp tool-activity` switches it without editing the file.

Three more hand-edited keys filter Antigravity's own tools, which are negotiated per session through `session/new`'s `_meta`. `run_workflow` writes its built-in skill into the session directory, so it is disabled unless `nativeWorkflows` is `true`; `/antigravity-acp workflows on|off` flips that key without editing the file. `disabledTools` adds names to that deny list and `enabledTools` narrows the session to an allow list (denials always win). The same filter is not applied to bridged `pi_*` tools: those are Pi's own and Pi decides about them.

`transport` selects which binary speaks ACP. The default `server` uses the community `agy_acp_server` runtime this provider downloads and verifies. `cli` launches the official `agy acp` binary instead: it logs in through the OS keychain it already owns, needs no runtime download, and advertises the account's full catalog (Gemini, Claude, GPT-OSS, orchestrators) rather than the three ids the community server exposes. `cliPath` pins that binary; otherwise `PI_ANTIGRAVITY_CLI`/`AGY_CLI`, `%LOCALAPPDATA%\Programs\Antigravity`, `~/.gemini/antigravity-cli/bin` and `PATH` are searched.

For `transport: "cli"`, the provider launches `agy acp --dangerously-skip-permissions` by default. `/antigravity-acp no-danger` saves `dangerouslySkipPermissions: false` and closes the current Pi process's ACP connections so the next request uses a fresh CLI process without the flag. `/antigravity-acp danger` turns it back on, and `/antigravity-acp status` shows the configured value. Other running Pi processes must be restarted to stop any CLI processes they already launched. This option does not affect the community server.

`cliRoot` is where the provider installs the CLI it manages: `V:DevCacheagy` when that drive exists, otherwise `~/.local/opt/agy-cli` (`PI_ANTIGRAVITY_CLI_ROOT` overrides both). Installs live at `<root>/<version>/agy[.exe]`, are verified against the sha512 in Google's own auto-updater manifest before a rename publishes them, and the newest three copies are kept so a rollback stays possible. `/antigravity-acp cli update` fetches that manifest and installs the published release, repointing `cliPath` at it; on startup the provider re-checks the same manifest at most every six hours and, depending on `cliUpdates` (`notify` by default, also `automatic` or `manual`), mentions a newer release, installs it silently, or stays quiet.

On first use of a custom profile without a config, existing permission/update settings are copied from the default agent directory (or the legacy Gemini-provider config). Existing custom configs are never overwritten, and saved sessions are not copied. **Custom Pi profiles do not isolate Antigravity accounts or managed runtimes:** Antigravity's OAuth credentials and runtime installation remain in their shared locations.

`logout`/`account` clears local Antigravity credentials and saved ACP sessions. Run Pi's `/logout` afterward to remove the Pi credential marker, then `/login` for the new account. `update` checks the official registry and installs the latest approved release from the provider's signed runtime catalog. If the registry is newer than the catalog, it reports the pending version and uses the latest signed release without downgrading an already newer managed runtime. See [`docs/RUNTIME-UPDATES.md`](docs/RUNTIME-UPDATES.md).

`quota` shows each Antigravity quota group with the remaining percentage and UTC reset time of each limit, then this Pi process's token totals. The provider reads the quota by sending Antigravity's own `/usage` command to a separate short-lived ACP process, which runs no model turn and removes the short-lived conversation it creates once that process exits; the result is cached for 60 seconds. Only the provider-managed server answers `/usage`, so requesting quota also refreshes a provider-managed install (subject to `runtimeUpdates`); this keeps it current even when the `agy` CLI serves the agent. Other Pi extensions can request the same snapshot:

```ts
pi.events.emit("antigravity-acp:quota:request", { reply: (result) => { /* ... */ } });
```

`reply` is called exactly once per emitted request object, even when several provider instances share the event bus, with `{ ok: true, quota }` or `{ ok: false, error }`. `quota` is an `AntigravityQuotaSnapshot`, exported as a type by the package: `{ at: number; groups: { displayName: string; buckets: { window: string; remainingFraction: number; resetTime?: string }[] }[] }`. `at` is the read time in epoch milliseconds, `window` is `weekly`, `5h`, or the server's label for any other limit, `remainingFraction` has 1% precision, and `resetTime` is ISO 8601 at minute precision.

## Development

```bash
npm run check
npm run test:real-acp  # initializes the installed Antigravity ACP server
npm run test:live      # sends a real authenticated prompt
npm run test:qualify   # live cancel, restore, MCP, model, and permission qualification
npm run test:packed
npm audit --audit-level=moderate

# Maintainer-only runtime catalog refresh/signing
npm run refresh:runtime-manifest
ACP_RUNTIME_MANIFEST_PRIVATE_KEY_PATH=/secure/key.pem npm run sign:runtime-manifest
```

CI checks Node 22.19.0 and 24, including typechecking, unit tests, packed installation and the full dependency audit. Live authenticated tests are opt-in and are not part of PR CI. See [`docs/MAINTENANCE.md`](docs/MAINTENANCE.md) for update and release policy.

### Turn progress and recovery

Prompts are bounded by inactivity, not total turn duration: streaming progress resets a 10-minute idle window. An outstanding native tool, parked Pi tool, or permission request gets a **finite 60-minute no-progress window** instead, so long work survives the former two-minute Pi-tool deadline without making stuck tools wait forever. Cancellation still sends `session/cancel`, answers parked requests, and closes an unresponsive agent after its 1.5-second grace period. The interactive permission broker retains its two-minute response limit. Integrations can override `promptIdleTimeoutMs` and `promptWorkIdleTimeoutMs` in connection options with positive finite durations; initialize/auth/session-setup deadlines are unchanged.

Antigravity 1.4.5 also has its own three-minute MCP call deadline, independent of the provider's watchdog. If the ACP prompt ends while Pi is still executing a tool, the provider releases the abandoned ACP requests. A late Pi result is then included in a new prompt instead of leaving Pi waiting on an already-ended continuation; cancellation remains available. This recovery does not extend Antigravity's MCP deadline.

Warm ACP bindings are bounded by a default capacity of four and a five-minute idle expiry. Active prompts and parked tool/permission requests are not evicted; saved session records remain available for later restoration.

Instructions, conversation history, and the current request share a 180,000-byte UTF-8 prompt budget. Only history is trimmed; a prompt that cannot fit the instructions and current request intact fails clearly rather than being silently shortened. ACP has no mid-prompt system-update RPC: an instruction change received with tool/permission results finishes the existing prompt under its original instructions, then forces reconstruction before the next prompt. Such a stale binding is not persisted for restoration.

When Antigravity reports that the account's quota is exhausted, the turn ends with `stopReason: "error"` and `Antigravity quota exceeded for <model>. Resets at <ISO 8601 time>.` (the reset part is omitted when Antigravity gives none). Pi does not retry quota errors automatically. The failed turn is not saved, and the ACP session and its saved record are discarded so the next prompt rebuilds from Pi history. Antigravity's plain-text context overflow reply (`The input token count exceeds the maximum number of tokens allowed (…)`) likewise discards the session and fails the turn as `Antigravity context overflow: …`, which Pi recognizes as a context overflow and compacts.

A steer queued during a Pi-handled tool call cancels the current prompt and becomes the next request in the same Antigravity session when it can be reused, with the tool result kept in context; if the session cannot be reused, the provider rebuilds it from Pi history. Tools that run entirely inside Antigravity do not create a Pi tool boundary, so queued messages during those calls wait until the ACP turn returns.

A user message such as `/plan`, `/usage` or `/logout` reaches the model as text: the provider puts an invisible U+200B before those three commands (and before any slash that starts the message) so the Antigravity server does not run them. Other slashes, such as paths, are left untouched. The marker is removed before the model sees the text.
The model path can also refuse requests with HTTP 429 `RESOURCE_EXHAUSTED` (rate limit or entitlement) while plan usage looks healthy. Antigravity then retries with backoff indefinitely, logging only to stderr. The provider tolerates two such retries per inference and 15 seconds of announced retry delay in total. The third retry, announced delays beyond that budget, or silence lasting 30 seconds past a retry's announced delay without model progress fail the turn with a `quota` error that reports the retry count and next delay and suggests retrying later or switching provider. The message starts with `Antigravity quota exceeded`, so Pi does not retry it automatically. The agent process is then closed, as after an inactivity timeout, so the retry loop stops and the next prompt starts a fresh one.

## Security boundary

This launches a coding agent with the user's OS privileges. **On the official CLI transport, the default `--dangerously-skip-permissions` flag lets `agy` approve tool requests before Pi can ask you.** It is a process-wide approval bypass, not a switch to Pi's shell, and can also change which operations the native terminal can perform. The separate, default `yolo` session mode permits native commands and edits without confirmation and automatically answers ACP permission requests that reach Pi, preferring a persistent allow. For confirmation prompts, run `/antigravity-acp no-danger` (official CLI only) and `/antigravity-acp permissions default`. Neither command revokes existing tool grants or provides a sandbox.

Disabling ACP filesystem/terminal **client callbacks is not a sandbox** for Antigravity-native tools. Pi hooks govern tools routed through the `pi_` MCP namespace; Antigravity-native tools remain governed by Antigravity policy. New/restored sessions must advertise and confirm the requested permission mode. Unsupported or failed mode changes close affected sessions; an executing turn is stopped before changing its policy. Unexpected mode-change notifications also invalidate the session. Doctor/status distinguishes the configured CLI launch flag, requested permission mode, and each live binding's confirmed mode.

## Compatibility

The current development tree is tested with Pi 1.5.2 and requires Node.js 22.19.0 or newer; development is pinned to Pi 1.5.2, ACP SDK 2.6.0, and ACP protocol 1. The provider uses the SDK's `client()` app API and explicitly selects its full-v1 `/unstable` entrypoint for draft prompt usage and session lifecycle features. It supports stable session configuration options and retains compatibility with older Antigravity model-selection metadata; it does not enable experimental ACP v2. See [the SDK migration notes](docs/ACP-SDK-MIGRATION.md). Upgrade Pi before upgrading from provider 0.1.12. Pi supplies the host packages at runtime, so their peer ranges remain `*` as required by Pi's package contract; this is not a promise of compatibility with every Pi version. Transcript system instructions and tool additions/removals are replayed into ACP checkpoints, replacing stale warm sessions when that state changes. The bundled signed catalog approves Antigravity ACP releases through 1.5.0 and can accept newer signed catalog releases without an npm update. ACP session setup allows up to two minutes for slow first-run initialization, while transport shutdown rejects pending requests immediately. The current official registry and signed catalog provide Linux x64/ARM64, Windows x64/ARM64, and macOS Intel/ARM64 artifacts. Intel macOS artifacts exist, but the proposed local re-signing workaround is not enabled or qualified by this package. Alpine/musl is rejected because Google's Linux build targets glibc.

During browser authentication, Chromium may write `Opening in existing browser session.` to the ACP process's inherited stdout. The transport ignores only that exact known compatibility line and reports its count in `doctor`; all other non-JSON stdout remains a fatal protocol error.

Managed installations also repair executable permissions for both the ACP server and its `localharness_external` helper. This repairs installations created by 0.1.3 and earlier, where OAuth could succeed but session creation failed with an opaque ACP `Internal error` because the extracted helper was not executable.

Earlier repository documents analyzing `@google/gemini-cli@0.58.0` describe the superseded implementation and are retained only as historical research. See [`docs/ANTIGRAVITY-MIGRATION.md`](docs/ANTIGRAVITY-MIGRATION.md).

## License

MIT
