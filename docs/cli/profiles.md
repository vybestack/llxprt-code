# Profiles

Profiles save your LLxprt Code configuration so you can switch between setups instantly. There are two kinds:

- **Model profiles** — save a provider, model, key, and settings
- **Load balancer profiles** — combine multiple model profiles with failover or round-robin

> **Note:** LLxprt Code also has [sandbox profiles](./sandbox-profiles.md) for container configuration. This page covers model and load balancer profiles only.

## Model Profiles

A model profile captures your current session state: provider, model, base URL, key reference, and any ephemeral settings.

### Creating a Profile

Set up your session the way you want, then save it:

```
/provider anthropic
/model claude-opus-5
/key load anthropic
/profile save model work-claude
```

From the command line:

```bash
llxprt --profile-load work-claude
```

### What Gets Saved

- Provider and model
- API base URL (if custom)
- Key name reference (from `/key load`)
- Session settings (context limits, reasoning, etc.)
- OAuth bucket configuration (if specified)

### Profile with OAuth Buckets

If you use OAuth, you can attach one or more bucket names to a profile. Buckets are just names you give to OAuth logins — most people use the email address of the account (see [Authentication](./authentication.md)):

```
/auth anthropic login work@company.com
/profile save model work-profile work@company.com
```

### Multi-Bucket Failover

Save a profile with multiple OAuth buckets. When one account hits rate limits, LLxprt Code automatically moves to the next — this works with all OAuth providers (Anthropic, Codex):

```
/auth anthropic login work1@company.com
/auth anthropic login work2@company.com
/auth anthropic login personal@gmail.com

/profile save model claude-ha work1@company.com work2@company.com personal@gmail.com
```

Failover behavior inside one profile:

- Buckets are tried in the order you saved them, and each bucket is tried at most once per request.
- **429 (rate limit):** retried once on the same bucket, then the next bucket is used. A 429 whose body says the quota is exhausted moves on immediately.
- **402 (payment required):** advance to the next bucket immediately.
- **401/403 (auth failure):** attempt a token refresh once on the same bucket, then advance.
- The bucket that last completed a request is remembered for the rest of the session and is where the next request starts. Nothing is written to disk, so a new session starts at the first bucket again. A failed or cancelled attempt never changes the remembered bucket.
- `/auth <provider> switch <bucket>` sets the starting bucket for later requests. It does not turn failover off. If more than one profile of the provider lists the bucket, the command says so and changes nothing.
- A bucket whose credential is missing or expired is skipped and reported. It never opens a browser login in the middle of a request.
- The request stops when every bucket was tried or the request's retry budget (`retries`) is used up. Buckets the budget never reached are not reported as failed.

### All OAuth Buckets for the Profile Provider

Use the standalone `{all}` token in place of ordered bucket names to save a provider-scoped selector:

```
/profile save model claude-ha {all}
```

The selector is stored as `auth: { type: 'oauth', bucketSelector: 'all' }`. It is distinct from an ordered list containing a bucket literally named `all`, which remains a named bucket. Do not combine `{all}` with bucket names; bucket names cannot contain braces.

How `{all}` behaves at request time:

- Each request lists the credentials stored for the profile's own provider and visits those buckets. A Codex profile never uses Claude Code buckets that happen to share a name, and the reverse.
- Order is `default` first when it exists, then the other names in plain character-code order. `default` is never invented.
- A credential added with `/auth <provider> login <bucket>` joins the next request, not the one already running. A credential removed during a request is reported as a missing bucket of that request.
- With no stored credentials, or when the credential store cannot be listed, the request fails before anything is sent with a message that says which of the two happened. It does not open a browser login and does not fall back to `default`.
- `{all}` works in a standalone profile, in the member profiles of a load balancer, and in subagent profiles.

Multi-bucket failover is the best approach for long conversations — you stay on the same provider, preserving server-side prompt caching, while spreading load across accounts.

## Load Balancer Profiles

Load balancer profiles combine multiple model profiles. There are two policies:

### Failover (Recommended)

Tries the members in the order you listed them. Every new request starts at the first member that is eligible, so a model that failed earlier gets another chance as soon as it can serve again; a success on the second member does not move later requests there. A member with several OAuth buckets tries each bucket (see [Multi-Bucket Failover](#multi-bucket-failover)) before the request falls back to the next member, and the next request again starts at the first member. The bucket that last served inside a member is still preferred within that member. Best for most use cases: it favors your primary model and only switches when something actually breaks:

```
/profile save loadbalancer resilient failover primary-claude backup-openai
```

Because the first member is retried on every request, a primary that is out of quota costs extra attempts on each request until it recovers. The shared `retries` budget bounds that cost, and the circuit breaker and `tpm_threshold` settings can still pass a member over before it is tried.

### Round-Robin

Distributes requests evenly across backends, cycling through them one member per request. A member that has several OAuth buckets recovers inside itself; if none of its buckets can serve, the request fails with that member's error instead of silently using another model. This is useful for providers with low per-minute rate limits (e.g., Cerebras) or when you intentionally want to spread load. **Not recommended for long conversations** — each backend switch loses server-side prompt caching:

```
/profile save loadbalancer spread roundrobin worker1 worker2 worker3
```

### What Triggers Failover

By default, failover occurs on:

- HTTP 429 (rate limit)
- HTTP 500, 502, 503, 504 (server errors)
- Network/TCP errors

### Conversation Context Is Preserved

LLxprt Code maintains conversation history at the application layer, not the provider side. When a load balancer switches backends, the full conversation history is sent to the new backend — **you don't lose context**. What you do lose is provider-side prompt caching (the new backend has to re-process the conversation from scratch), which may add latency.

## Managing Profiles

```
/profile list                  # List all profiles
/profile load <name>           # Load a profile
/profile load                  # Interactive profile picker
/profile delete <name>         # Delete a profile
/profile set-default <name>    # Auto-load on startup
```

From the command line:

```bash
llxprt --profile-load my-profile
```

## Common Setups

### Simple Key-Based Profile

```
/provider xai
/model grok-4
/key load xai
/profile save model grok-daily
/profile set-default grok-daily
```

### High-Availability Across Providers

```
/provider anthropic
/model claude-opus-5
/key load anthropic
/profile save model primary-claude

/provider openai
/model gpt-5.5
/key load openai
/profile save model backup-openai

/profile save loadbalancer ha-setup failover primary-claude backup-openai
/profile set-default ha-setup
```

### Multi-Account Rate Limit Handling

```
/auth anthropic login team1@company.com
/auth anthropic login team2@company.com
/auth anthropic login personal@gmail.com

/provider anthropic
/model claude-opus-5
/profile save model claude-multi team1@company.com team2@company.com personal@gmail.com
```

## Manual Profile Files

Profiles are stored as JSON in your [profiles directory](../reference/application-directories.md) (`<config>/profiles/`, overridable via `LLXPRT_CONFIG_HOME`). You can edit them directly.

Profiles work with any OpenAI-compatible or Anthropic-compatible endpoint. Here's an example targeting Synthetic:

```json
{
  "version": 1,
  "provider": "openai",
  "model": "hf:moonshotai/Kimi-K3",
  "modelParams": {
    "temperature": 1
  },
  "ephemeralSettings": {
    "auth-key-name": "synthetic",
    "context-limit": 190000,
    "base-url": "https://api.synthetic.new/openai/v1",
    "streaming": "enabled",
    "reasoning.enabled": true,
    "reasoning.includeInContext": true,
    "reasoning.includeInResponse": true,
    "reasoning.stripFromContext": "all"
  }
}
```

Load balancer profile:

```json
{
  "version": 1,
  "type": "loadbalancer",
  "policy": "failover",
  "backends": ["claude-ha", "openai-ha"],
  "ephemeralSettings": {
    "failover_retry_count": 2,
    "failover_retry_delay_ms": 1000,
    "failover_status_codes": [429, 500, 502, 503, 504],
    "failover_on_network_errors": true
  }
}
```

## Advanced Load Balancer Settings

Configure before saving a load balancer profile with `/set`:

| Setting                      | Default               | Description                               |
| ---------------------------- | --------------------- | ----------------------------------------- |
| `failover_retry_count`       | 2                     | Retries per backend before moving to next |
| `failover_retry_delay_ms`    | 0                     | Delay between retries (ms)                |
| `failover_on_network_errors` | true                  | Failover on TCP/network errors            |
| `failover_status_codes`      | [429,500,502,503,504] | HTTP codes that trigger failover          |
| `tpm_threshold`              | —                     | Min TPM before triggering failover        |

## Viewing Stats

```
/stats lb          # Load balancer request counts per backend
/stats buckets     # OAuth bucket usage
/diagnostics       # Full system status including active profile
```

## Troubleshooting

**Profile not loading** — Check it exists with `/profile list`. Profile names can't contain `/` or `\`.

**OAuth bucket errors** — Check status with `/auth <provider> status`. Re-authenticate with `/auth <provider> login <bucket>`.

**Load balancer not failing over** — Verify `failover_status_codes` includes the error code you're seeing, and that all referenced profiles exist. To see which member and bucket each recent request reached, and where it stopped, read the Routing Diagnostics block of `/diagnostics` (see [Troubleshooting](../troubleshooting.md#routing-diagnostics)).

## Related

- [Authentication](./authentication.md) — OAuth, keyring, and API key setup
- [Providers](./providers.md) — Provider setup and custom aliases
- [Configuration](./configuration.md) — Full settings reference
