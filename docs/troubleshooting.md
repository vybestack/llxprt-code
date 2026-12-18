# Troubleshooting Guide

## Debugging Tools

LLxprt Code has built-in debugging tools. Start here before digging into logs.

### LLXPRT_DEBUG Environment Variable

Enable debug logging with namespace filtering:

```bash
# All debug output
LLXPRT_DEBUG='*' llxprt

# Specific namespaces
LLXPRT_DEBUG='llxprt:shell' llxprt
LLXPRT_DEBUG='llxprt:core:*' llxprt
LLXPRT_DEBUG='llxprt:tools:*,llxprt:shell' llxprt
```

Available namespaces:

| Namespace                      | What it logs                            |
| ------------------------------ | --------------------------------------- |
| `llxprt:shell`                 | Shell command execution                 |
| `llxprt:scheduler`             | Tool scheduling and dispatch            |
| `llxprt:core:hooks:*`          | Hook system (planner, registry, runner) |
| `llxprt:core:hook-triggers:*`  | Model and tool hook triggers            |
| `llxprt:core:tools:mcp-client` | MCP server communication                |
| `llxprt:tools:modifiable-tool` | Tool modification/interception          |
| `*`                            | Everything                              |

You can also use `DEBUG=llxprt:*` (the legacy form still works if the value contains `llxprt` namespaces), but `LLXPRT_DEBUG` is preferred and doesn't conflict with other tools.

Additional environment variables:

| Variable        | Description                               |
| --------------- | ----------------------------------------- |
| `DEBUG_LEVEL`   | Log level (e.g., `debug`, `info`, `warn`) |
| `DEBUG_OUTPUT`  | Output target (e.g., file path)           |
| `DEBUG_ENABLED` | `true`/`false` to force on/off            |

### /dumpcontext

Dumps the full model context (system prompt, conversation history, tool definitions, context files) to a JSON file so you can inspect exactly what's being sent to the provider:

```
/dumpcontext          # Show status and dump directory
/dumpcontext now      # Dump on next request only
/dumpcontext on       # Dump before every request
/dumpcontext error    # Dump only when errors occur
/dumpcontext off      # Stop dumping
```

Dumps are saved to `<cache>/dumps/` (see [Application Directories](./reference/application-directories.md)) as timestamped JSON files.

### /debug

Control the debug logger at runtime — same namespaces as `LLXPRT_DEBUG` but toggled without restarting. In interactive mode, press **F12** to open the debug console.

```
/debug status                    # Show current debug state
/debug enable                    # Enable all llxprt:* namespaces
/debug enable llxprt:shell       # Enable a specific namespace
/debug disable                   # Disable debug logging
/debug level debug               # Set log level
/debug output /tmp/llxprt.log    # Send debug output to a file
/debug persist                   # Toggle saving debug config across sessions
```

### /logging

Manages **conversation logging** (recording request/response pairs for later review), not debug logging:

```
/logging status                     # Show if conversation logging is on
/logging enable                     # Enable conversation logging
/logging disable                    # Disable conversation logging
/logging show [N]                   # Show last N log entries (default 50)
/logging redaction                  # View redaction settings
/logging redaction --api-keys=true  # Configure what gets redacted
```

### /diagnostics

Run system diagnostics to check your environment:

```
/diagnostics
```

Reports on Node.js version, installed providers, keyring availability, sandbox readiness, and other environment checks.

#### Routing Diagnostics

After a load-balancer or standalone OAuth bucket request, `/diagnostics` includes a **Routing Diagnostics** block. It lists up to five recent logical requests for the current agent, oldest first, and shows where each one stopped. Use it to tell apart the reasons a request reached the second model without trying the first, or never left the machine.

```
## Routing Diagnostics

### Request revision: rev-1
- Policy: failover
- Start reason: fresh-request
- Outcome: served
- Attempts:
  - member 1, bucket 1 [phase: dispatch, result: provider-rejected (payment), sent: true, committed: false]
  - member 1, bucket 2 [phase: committed, result: served, sent: true, committed: true]
- Counts: actual sends: 2, budget limit: 6, rotation visits: 2
```

How to read it:

- **Request revision** is an opaque label for the loaded routing profile. Reloading a profile gives later requests a new label, so you can see whether a request ran under the profile you expected.
- **Member** and **bucket** are positions in the profile's configured order (member 1 is the first model, bucket 1 the first OAuth bucket of that member). The block never prints profile, model, account or bucket names.
- **sent** is true only when a request reached the network transport. An absent credential shows `no-token` with `sent: false`. An OAuth refresh that did not produce a usable credential shows `refresh-failed`; an unsuccessful lock wait shows `lock-wait-failed`. A refresh after a provider rejection can appear on a separate unsent line, without changing the actual send count.
- **committed** is true when output had already reached the caller, so the request could no longer be retried elsewhere.
- **Never selected** marks a member that was passed over before any send. The result says why: `health-skip` (circuit breaker open), `tpm-skip` (below the `tpm_threshold`) or `context-skip` (the prompt did not fit its context window).
- **rejection kinds** such as `payment`, `auth` or `rate_limit` come from the provider's own response. A plain throttle stays `rate_limit`; `quota` appears only when the provider reports an exhausted quota.
- A `budget` phase with `result: unvisited` means the shared send budget (`retries`) ran out before that bucket or member was reached. Those targets were not tried and are not reported as failed.
- **Outcome** values are `served`, `provider-rejected`, `credential-missing`, `no-member-eligible`, `budget-stop`, `aborted`, `failed` and `in-flight`.

The block contains no error text, tokens, headers, file paths or prompts, and `/diagnostics` makes no network call to build it. The history is kept in memory for the current session only. The `Active Sub-Profile` and `Profile Distribution` lines in the Load Balancer Stats section above it describe which member was selected, not what was sent, so read dispatch from this block.

Limits: standalone requests without a bucket session are not recorded, and child agents keep their own history. The trace does not show current quota, live lock ownership or lock wait duration. Each request keeps up to 64 entries and counts additional entries as `omitted attempts`.

## Authentication

### Key Storage and the OS Keyring

LLxprt Code stores named keys in the **OS keyring** (macOS Keychain, GNOME Keyring, Windows Credential Manager) via `@napi-rs/keyring`. If the keyring is unavailable, it falls back to encrypted file storage in the OS-standard data directory (via `env-paths`):

- **macOS:** `~/Library/Application Support/llxprt-code/secure-store/`
- **Linux:** `~/.local/share/llxprt-code/secure-store/`
- **Windows:** `%LOCALAPPDATA%\llxprt-code\Data\secure-store` (see [Application Directories](./reference/application-directories.md))

To check which backend is active:

```bash
LLXPRT_DEBUG='*' llxprt 2>&1 | grep -i keyring
```

Look for `@napi-rs/keyring not loaded — unavailable` in the output — that means it's using the encrypted file fallback.

**Named keys (recommended):**

Save a key from inside a session:

```
/key save xai-prod your-api-key-value
```

Then use it at startup:

```bash
llxprt --provider xai --key-name xai-prod
```

**Common keyring issues:**

- **Linux headless/SSH:** No D-Bus session → keyring unavailable → falls back to encrypted files. This is fine — the fallback is secure.
- **Linux containers:** Same situation. Use `--keyfile` or `--key` if the encrypted fallback doesn't work.
- **macOS:** Keychain should work out of the box. If not, check `security list-keychains` in Terminal.
- **macOS over SSH:** The login keychain is locked to the desktop session, so an SSH session (or a tmux server first started over SSH, even if you attach to it later from the desktop) cannot read credentials stored there. They look missing. A request that finds no credential in any bucket now reports "The OS keychain is locked to this session" instead of asking you to log in, and a profile that selects every bucket (`{all}`) reports the same instead of "No OAuth credentials are stored". `/provider claudecode` still offers a new login; a login done there is saved to the encrypted file fallback, as a second copy of that account's credential. To use the credentials you already have, run `security unlock-keychain ~/Library/Keychains/login.keychain-db` in that session and restart LLxprt Code, or start it from the desktop session.

#### macOS: Repeated Keychain Password Prompts (Ad-hoc / Unsigned Bun)

On macOS, the launcher prefers a Bun already on `PATH` when it meets the pinned version floor (so npm re-installs do not unlink a running session — see [#2962](https://github.com/vybestack/llxprt-code/issues/2962)). But on macOS the **code signature** of that binary decides whether it can hold a durable Keychain grant, and a Bun that is ad-hoc signed or otherwise lacks a stable team identity (for example the Homebrew `homebrew/core` formula, which compiles from source and discards Oven's Developer ID) cannot.

The launcher inspects the selected Bun's designated code-signing requirement on startup and prints a single advisory warning to stderr when codesign inspection fails OR when a successful inspection lacks Oven's required team identity (`certificate leaf[subject.OU] = "7FRXF46ZSN"`), for example:

```text
LLxprt Code: the Bun on your PATH is ad-hoc signed or otherwise
lacks a stable team identity, so it cannot hold a persistent macOS
Keychain grant. You will be prompted for your login password on every
credential read, and "Always Allow" will not persist (#3020).
Install the official Bun release signed by Oven:
    brew uninstall bun && brew install oven-sh/bun/bun
    curl -fsSL https://bun.com/install | bash
```

**Why "Always Allow" does not work:** the Keychain ACL stored on each item is identity-based, so it matches any Oven-signed Bun anywhere on disk. A binary that is ad-hoc signed or has no team ID can never satisfy that requirement. The structural fact, confirmed in source: every LLxprt credential item is created through macOS `SecKeychainAddGenericPassword`, which takes no access-control parameter, so the item's ACL is the macOS default `SecAccess`. That default carries the required **owner** entry authorizing `change_acl` with an **empty** trusted-application list. Per Apple's documentation an empty list means no application is trusted to amend the ACL **without user confirmation** (unlike a null list, which means any application may). No layer of the dependency chain (`@napi-rs/keyring` 1.3.0 → `keyring-core` → `apple-native-keyring-store` 1.0.1 → `security-framework` 3.7.0) exposes any way to supply a different `SecAccess`, so LLxprt cannot construct or repair the ACL of these items from TypeScript. The exact `securityd` mechanism by which the observed "Always Allow" grant fails to persist is not established by this work — confirming it would require a native ACL inspection of the item immediately before and after a grant — but the symptom (the prompt recurs on every credential read) is consistent with it. Installing an Oven-signed Bun with a stable team identity clears the symptom in practice.

**Why it is a warning, not a hard failure:** a Bun that is ad-hoc signed or has no team identity runs LLxprt Code correctly in every respect except Keychain access, and some users keep no credentials in the Keychain at all. Failing closed would break those working setups. Skipping it and falling through to the bundled Bun would silently re-enable the npm-unlink failure mode that #2962 exists to prevent, so the launcher warns and continues to use the selected Bun.

To install an Oven-signed Bun (either remedy clears the warning):

```bash
# Homebrew: use the official oven-sh tap instead of homebrew/core
brew uninstall bun && brew install oven-sh/bun/bun

# Or the official installer
curl -fsSL https://bun.com/install | bash
```

Verify the team identity afterward (it should report `7FRXF46ZSN`):

```bash
codesign -dv --requirements - "$(command -v bun)" 2>&1
```

This check is macOS-only; Linux and Windows never key credential access on code identity.

##### Runtime diagnostic: "the grant is not being persisted"

If the launcher warning was not present at startup (for example, you started LLxprt Code from an Oven-signed Bun but the grant is still not sticking), LLxprt Code watches for the symptom itself: when the **same** credential has to be authorized interactively a second time in a session — after an earlier authorization for it had already completed — it prints a one-time notice to stderr explaining that the grant is not being persisted and that the prompt will keep recurring. This is a heuristic based on how long a successful credential read blocked, so a pathologically slow keychain can also trigger it. Credential access is **not** interrupted by this notice — the value is still read and returned, so your session keeps working. The notice fires at most once per process.

##### Recovery: disable the OS keyring

If you cannot install an Oven-signed Bun right now, you can route LLxprt's own SecureStore credentials through the encrypted file fallback and leave the Keychain alone:

```bash
export LLXPRT_DISABLE_OS_KEYRING=1
```

Add this to your shell profile so it persists; do not toggle it per-invocation (see the caveats below). Only the exact value `1` opts out. With it set:

- **SecureStore credentials** (named API keys and similar) are stored in the encrypted file store under your OS data directory (`~/Library/Application Support/llxprt-code/secure-store/` on macOS), using the same AES-256-GCM envelope as the automatic fallback.
- Existing Keychain items are **left in place** — nothing is deleted and nothing is migrated. You will re-authenticate once so the credential is written to the file store.

**Limitations of this escape hatch (read before relying on it):**

- **MCP server OAuth tokens are not covered.** MCP server OAuth uses `KeychainTokenStorage`, which requires the OS keyring and throws when it is unavailable. While this variable is set, MCP server OAuth is unavailable. This is the same pre-existing limitation that already applies on hosts with no keyring at all (headless Linux, containers); it is not specific to this variable.
- **Stores with `fallbackPolicy: 'deny'` still fail.** A store constructed with a deny policy raises `UNAVAILABLE` rather than writing a file. The opt-out deliberately does not defeat a deny policy.
- **The machine secret can change, and v:2 fallback files are tied to it.** When the machine secret lives only in the OS keyring, disabling the keyring makes machine-secret resolution fall through to the file path and generate a _different_ secret. Existing v:2 fallback files then fail to decrypt with a `CORRUPT` error, and files written while opted out likewise fail to decrypt after the variable is removed. This is a loud, visible failure (not silent), which is why the variable should be set persistently rather than toggled per-invocation.
- **Re-enabling reads the Keychain first.** After the variable is removed, `SecureStore.get()` consults the keyring before the fallback file, so a credential you re-authenticated while opted out is silently shadowed by the older Keychain value, and a delete performed while opted out leaves the Keychain item in place. This silent behavior is the other reason to treat the variable as persistent.

This is the interim escape hatch for [#3020](https://github.com/vybestack/llxprt-code/issues/3020). The full, settings-driven keyring opt-out is tracked in [#2928](https://github.com/vybestack/llxprt-code/issues/2928).

### Common Authentication Errors

**`Failed to login. Message: Request contains an invalid argument`**

Google Workspace or Google Cloud accounts may not qualify for the free Gemini API tier. Workarounds:

- Set `GOOGLE_CLOUD_PROJECT` to your project ID
- Get an API key from [AI Studio](https://aistudio.google.com/app/apikey)

**`API key not found` / `Invalid API key`**

Your key is missing or revoked. Check:

1. The key is set: `llxprt --provider xai --key-name xai-prod` (does it prompt?)
2. The key works: test it with curl against the provider API
3. The provider dashboard shows the key as active

**`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`**

You may be on a corporate network with a firewall that intercepts and inspects SSL/TLS traffic. This often requires a custom root CA certificate to be trusted by Node.js.

First try setting `NODE_USE_SYSTEM_CA`; if that does not resolve the issue, set `NODE_EXTRA_CA_CERTS`:

```bash
# Try this first - use OS native certificate store
export NODE_USE_SYSTEM_CA=1

# If that doesn't work, point to your corporate CA cert
export NODE_EXTRA_CA_CERTS=/path/to/your/corporate-ca.crt
```

**Bun runtime.** LLxprt Code runs on Bun, and Bun trusts its own bundled list of root CAs by default. Changing the operating system trust store does not change that list unless you ask Bun to read it. Bun 1.4.4 supports both options shown above:

- `NODE_EXTRA_CA_CERTS=/path/to/ca.crt` adds the CA in that file to Bun's bundled roots. This is the most predictable choice because it does not depend on how your OS store is configured.
- `NODE_USE_SYSTEM_CA=1` also adds the OS trust store. The value must be exactly `1`. Bun reads the same setting from its `--use-system-ca` flag, but the `llxprt` command does not forward Bun flags, so use the environment variable.

What `NODE_USE_SYSTEM_CA=1` loads depends on the OS. On macOS, Bun reads certificates that your user or administrator trust settings mark as trusted, which is where a corporate CA installed by your IT team normally lives. It does not load Apple's built-in roots. A certificate that is only imported into a keychain, with no trust setting, is not loaded. On Windows, Bun reads the `ROOT`, `CA`, and `TrustedPeople` certificate stores. On Linux, it reads `SSL_CERT_FILE` or `SSL_CERT_DIR` if set, otherwise the standard system bundle locations. If `NODE_USE_SYSTEM_CA=1` does not fix the error, switch to `NODE_EXTRA_CA_CERTS`.

**Minimum runtime versions.** In October 2026 several eMudhra intermediate CAs were found to have trivially weak private keys. They chain to `emSign ECC Root CA - G3` and, through a cross-signature, to Sectigo `AAA Certificate Services`. Runtimes that embed their own root store keep trusting those intermediates until they are updated. The fix is in these releases:

| Runtime | Minimum version                         |
| ------- | --------------------------------------- |
| Bun     | 1.4.4                                   |
| Node.js | 22.23.4, 24.22.1, or 26.12.1 (per line) |

LLxprt Code pins Bun 1.4.4 and requires Node.js 24.22.1 or newer for the checkout, the `engines` fields, and the sandbox image.

**Which Bun does the CLI run?** The answer depends on how you start it. A global npm install links `llxprt` to `bin/llxprt.mjs`, which only uses the Bun that ships inside the package (`node_modules/bun/bin/bun.exe`, or the matching `@oven/bun-<platform>` package) and never looks at your `PATH`. That bundled Bun can be older than the pinned version if you installed an older release, so `bun --version` in your shell tells you nothing about it. The POSIX launcher `packages/cli/bin/llxprt`, which a source checkout uses, makes one exception: on macOS it runs the Bun on your `PATH` when that Bun is at least the pinned version, and otherwise uses the bundled one. The CLI has no command that prints its Bun version, so check the running process. Start `llxprt`, then in another terminal run:

```bash
ps -axo command | grep '[l]lxprt.js'
```

The first word of the matching line is the Bun executable in use. Run that path with `--version` to see its version. Upgrade Node.js separately if you use it for npm or the tooling around the CLI.

### OAuth Troubleshooting

OAuth tokens are stored in the OS keyring (same as named keys). If authentication fails:

1. Try logging out and re-authenticating: `/auth anthropic logout` then `/auth anthropic enable`
2. If on a headless machine, use `--nobrowser` for manual code entry
3. Check `LLXPRT_DEBUG='*'` output for token refresh errors

#### A Claude Code bucket is out of quota

When a Claude subscription bucket is past its 5-hour or weekly window, Anthropic answers with a 429 whose rate-limit headers mark the request as rejected and give the reset time. LLxprt Code moves the request to the next bucket at once, without waiting out the Retry-After. It also records the bucket and its reset time in `oauth/slot-cooldowns.json` in the log/state directory (`~/Library/Logs/llxprt-code` on macOS, `~/.local/state/llxprt-code` on Linux, `%LOCALAPPDATA%\llxprt-code\Log` on Windows; see [Application Directories](./reference/application-directories.md)). Every LLxprt Code process on the machine then starts on another bucket until the window resets. A per-model window, such as the weekly Opus limit, only moves Opus requests.

A request the bucket serves removes the records that applied to its model, so a Sonnet success leaves an Opus-only record in place. Choosing the bucket with `/auth claudecode switch <bucket>` removes all of its records. Deleting the file clears every record.

If the live bucket fails with a connection error or a server error while the other bucket is out of quota, the request goes back to the live bucket once before it is reported as exhausted.

See [OAuth Setup](./oauth-setup.md) for detailed OAuth configuration.

## Streaming and Retry Issues

**`stream interrupted, retrying` (attempt 2/6)**

LLxprt detected a transient network issue and is retrying automatically with exponential backoff. Usually no action needed. If persistent:

- Check your network connection
- Look for local proxy/firewall interference
- Increase retry settings: `/set retrywait 5000`

**`Request would exceed the <limit> token context window even after compression`**

The conversation plus system prompt exceeds the model's context limit. Solutions:

- Run `/compress` to compress history
- Shorten your LLXPRT.md files
- Lower max output tokens: `/set modelparam max_tokens 4096`
- Start fresh: `/clear`

## PowerShell @ Symbol Issues

PowerShell's IntelliSense treats `@` as a hashtable literal start, causing lag. LLxprt automatically detects PowerShell and enables `+` as an alternative prefix:

```powershell
# Use + instead of @ in PowerShell
+path/to/file.txt
```

## Common Error Messages

**Image generation is unavailable**

Image generation runs on your Codex account and is independent of the provider
you are chatting with. If it reports that it is unavailable, Codex OAuth is
almost always not set up. Run `/auth codex enable`, then retry — the browser
login opens on that first request. See
[Image Generation](./tools/image-generation.md) for the full guide.

**`EADDRINUSE` (MCP server)**

Another process is using that port. Stop it or configure a different port in your MCP server settings.

**`Command not found`**

LLxprt isn't in your PATH. If installed globally: check `npm root -g`. If from source: use `bun scripts/start.ts` (the dev launcher) or run `bun install` then `bun run start`.

**`MODULE_NOT_FOUND`**

Run `bun install` to restore dependencies. If the error references a `dist/` file, run `bun run build` (or `npm run build`) to recompile the TypeScript sources.

**`Operation not permitted`**

Sandbox is blocking the operation. See [Sandboxing](./sandbox.md) for how to adjust sandbox profiles.

**CLI not interactive in CI environments**

The `is-in-ci` package detects `CI`, `CONTINUOUS_INTEGRATION`, or any `CI_*` env var and forces non-interactive mode. Workaround: `env -u CI_TOKEN llxprt`

## Exit Codes

| Exit Code | Error Type                 | Description                                                                                                                                         |
| --------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 41        | `FatalAuthenticationError` | Authentication failed                                                                                                                               |
| 42        | `FatalInputError`          | Invalid input (non-interactive mode)                                                                                                                |
| 43        | Launcher runtime failure   | Bundled Bun runtime missing, corrupt, wrong platform, or an unrecognized native format — reinstall `@vybestack/llxprt-code` or visit https://bun.sh |
| 44        | `FatalSandboxError`        | Sandbox setup failed                                                                                                                                |
| 52        | `FatalConfigError`         | Invalid settings.json                                                                                                                               |
| 53        | `FatalTurnLimitedError`    | Max turns reached (non-interactive mode)                                                                                                            |

## Sandbox Issues

See [Sandboxing](./sandbox.md) for full sandbox documentation including Docker/Podman setup, credential proxying, SSH agent passthrough, and sandbox profiles.

Quick troubleshooting:

**Docker daemon not running:** Start Docker Desktop (macOS) or `sudo systemctl start docker` (Linux).

**Podman machine not running (macOS):** `podman machine start`. If stuck: `podman machine stop && podman machine rm && podman machine init && podman machine start`.

**Credential proxy not starting:** The proxy needs a working OS keyring. On headless Linux, use `--key` or `--keyfile` instead.

**SSH agent issues in Podman macOS:** Launchd-managed sockets don't work in the VM. Create a dedicated socket:

```bash
ssh-agent -a ~/.llxprt/ssh-agent.sock
export SSH_AUTH_SOCK=~/.llxprt/ssh-agent.sock
ssh-add ~/.ssh/id_ed25519
llxprt --sandbox-engine podman
```

**Podman macOS: exit code 137 / OOM with high memory settings:** The Podman VM memory is lower than the container `--memory` limit. On macOS, Podman containers run inside a VM, and the VM memory is the hard ceiling — LLxprt container flags do not resize the VM. Check with `podman machine inspect --format '{{.Resources.Memory}}'` and resize with `podman machine set --memory <MB>`. See [Sandbox troubleshooting](./sandbox.md#podman-macos-oom-killed-with-exit-code-137) for full details.

**Enable sandbox debug output:**

```bash
LLXPRT_DEBUG='*' llxprt --sandbox "your prompt"
```

## FAQs

**How do I update LLxprt Code?**

- **npm (global install):** `npm install -g @vybestack/llxprt-code@latest`
- **Homebrew:** `brew upgrade llxprt-code`
- **From source:** Pull the latest source, run `bun install`, then `bun run start` (or `bun scripts/start.ts` for the dev launcher).

**Where are config files stored?**

User settings live in LLxprt's [config directory](./reference/application-directories.md) (e.g. `~/.config/llxprt-code/settings.json` on Linux); project settings live at `.llxprt/settings.json` in your project root. See [Configuration](./cli/configuration.md).

**Why don't I see cached token counts in /stats?**

Cache metrics only appear when the provider supports and reports them. OAuth users may not see cache stats if the backend doesn't support cached content creation.

## Building from Source

The CLI's installed command uses platform-native launchers (`packages/cli/bin/llxprt`) that resolve the package-bundled [Bun](https://bun.sh) and execute the TypeScript entrypoint (`packages/cli/index.ts`) directly — no Node process is started on the installed path. No pre-compiled CLI `dist/` artifact or retired `bundle/llxprt.js` artifact is required for the CLI to run.

To build from source:

```bash
git clone https://github.com/vybestack/llxprt-code.git
cd llxprt-code
bun install
bun run start
```

For development, use the dev launcher:

```bash
bun scripts/start.ts
```

Type checking uses `tsc --noEmit` (no JavaScript output is produced):

```bash
bun run typecheck
```

## Platform Caveats

### Windows pty Behavior

On Windows, the `node-pty` module has a known terminal resize race condition (`Cannot resize a pty that has already exited`). The CLI silences this specific error at the process level and uses `@lydell/node-pty` (with `node-pty` as fallback) — **not** the Bun adapter. The `bun-pty` adapter (`packages/core/src/utils/bunPtyAdapter.ts`) is POSIX-only and is not used on Windows. If you encounter terminal sizing or resize issues on Windows, use a compatible terminal emulator; the resize race is in `node-pty` itself, not the Bun runtime.

The `@lydell/node-pty` ConPTY path is verified under Bun on Windows by the nightly native-module smoke. A hosted Windows Server 2025 run passed with Bun 1.3.14, including streamed PTY data and a real zero exit callback, so Bun on Windows continues to use this path. See the [hosted smoke result](https://github.com/vybestack/llxprt-code/actions/runs/29534151672/job/87741315456).

## See Also

- [Authentication](./cli/authentication.md) — key management, keyring, OAuth
- [Sandboxing](./sandbox.md) — container setup, credential proxy, SSH agent
- [Configuration](./cli/configuration.md) — settings.json reference
- [Settings and Profiles](./settings-and-profiles.md) — ephemeral settings, profiles
