# @vybestack/llxprt-plugin-google-gemini

Optional LLxprt Code runtime plugin supplying the Google Gemini provider.
The provider implementation and its behavioral suites live in this package
following the extraction in #2763.

## Status

The manifest contributes `gemini` for API key or Vertex authentication,
`google-ai-plan` for subscription OAuth, and `google-antigravity` for
Google Antigravity consumer OAuth. The base CLI does not include Gemini.
In a source checkout, install this package's dependencies before selecting
`gemini` or running CLI integration tests that use it. Root installs and
builds do not install optional plugin dependencies. Checkout discovery
loads this package from `src/index.ts` when its own `node_modules` exists;
a plugin build is not required for source execution.

## Install

```
npm i -g @vybestack/llxprt-plugin-google-gemini   # or: bun add -g
```

Installing the package next to the CLI is what makes discovery pick it up
(marker `{ "llxprt": { "runtimePlugin": true } }`). See `plugins/README.md`
for the topology, naming, and host-contract rules.

## Google AI subscription (experimental)

Select `google-ai-plan` explicitly. Selecting `gemini-4-neon` on the ordinary
`gemini` provider does **not** select subscription billing. The plan provider
only lists Neon and sends requests to `interactions:createPerUserQuota`.
It ignores API keys, Vertex credentials, custom headers and base URL overrides.
An authorization or quota failure stops the request without switching providers.

Google must approve LLxprt's desktop OAuth client and grant the account
third-party plan access. The [pilot described in the reference PR](https://github.com/anomalyco/opencode/pull/67447)
targets Ultra. Access in Google's own products does not establish Pro eligibility.
Local tests use fixtures. They cannot confirm Google's acceptance of the
`generative-language.peruserquota` scope, registration or account entitlement.

The plugin carries the shared OpenCode Google desktop client, used with
Google's permission while LLxprt's own application registration is pending.
The desktop client secret is not confidential (RFC 8252 section 8.5); PKCE, the
loopback redirect and DPoP protect the sign-in. When LLxprt's own client is
approved, replace the constant in `src/plan/oauth.ts`. In an interactive
session with a local browser, run:

```text
/auth google-ai-plan enable
/auth google-ai-plan login
/provider google-ai-plan
/model gemini-4-neon
```

The browser returns to an ephemeral port on `127.0.0.1`. LLxprt's OAuth
manager stores and refreshes the credential in its token store. The refresh
credential includes the device signing key and must stay private. Use
`/auth google-ai-plan status` to inspect sign-in and `/auth google-ai-plan logout`
to remove the local credential and request revocation.

## Google Antigravity (experimental)

Select `google-antigravity` explicitly to use the Antigravity consumer OAuth
client and inference path. This provider authenticates against Antigravity's
OAuth client (client ID `1071006060591-…`), discovers the user's Cloud Code
Assist project via `loadCodeAssist`/`onboardUser`, and streams requests to
`daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent`.

In an interactive session with a local browser, run:

```text
/auth google-antigravity enable
/auth google-antigravity login
/provider google-antigravity
/model gemini-4-neon
```

The provider lists the `gemini-4-neon` effort variants (`gemini-4-neon`,
`gemini-4-neon-low`, `gemini-4-neon-medium`, `gemini-4-neon-high`,
`gemini-4-neon-xhigh`). The bare `gemini-4-neon` id is sent on the wire as
`gemini-4-neon-high` because the catalog only serves effort-suffixed ids.
Transient upstream 404s are retried with a fresh request id, then fall back
to `cloudcode-pa.googleapis.com`. Availability depends on your Google plan
(Ultra, paid AI Pro, or Enterprise; not Free, Plus, or trial). Use
`/auth google-antigravity status` to inspect sign-in and
`/auth google-antigravity logout` to remove the local credential and request
revocation.

**Terms of service:** This integration mimics Antigravity's client identity
(OAuth client ID, User-Agent, inference envelope) to access subscription models.
Google may restrict or disable accounts observed using third-party clients.
Review the [Antigravity Additional Terms of Service](https://antigravity.google/terms)
before use. The authors of this plugin assume no responsibility for account
suspension or enforcement action.

## Development

Run from inside this directory (requires Bun >= 1.4.4):

```
bun install --omit=peer
bun run typecheck
bun test
bun run build
bun run pack:smoke
```

The install omits peers (the host provides them at runtime) and records only
toolchain devDependencies; typecheck compiles against the real host source in
`packages/` via tsconfig paths.
