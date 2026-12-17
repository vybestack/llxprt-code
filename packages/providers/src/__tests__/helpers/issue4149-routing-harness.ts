/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #4149 routing harness.
 *
 * Assembles the real request path: ProviderManager (with its Logging and Retry
 * wrappers), the real AnthropicProvider bound to the `claudecode` alias and a
 * real OAuthManager, the real OpenAIProvider, and the real
 * LoadBalancingProvider. Only the network (an injected fake fetch) and the
 * credential issuer (an in-memory token store plus a no-browser OAuth provider)
 * are fake. Every wire request is recorded with the credential that actually
 * reached the transport, so tests assert on what was sent, not on wrapper calls.
 */

import { SettingsService } from '@vybestack/llxprt-code-settings';
import { createRuntimeConfigStub } from '@vybestack/llxprt-code-test-utils/core/runtime.js';
import { createProviderCallOptions } from '@vybestack/llxprt-code-test-utils/core/providerCallOptions.js';
import { createProviderRuntimeContext } from '@vybestack/llxprt-code-core/runtime/providerRuntimeContext.js';
import { createRuntimeInvocationContext } from '@vybestack/llxprt-code-core/runtime/RuntimeInvocationContext.js';
import type { Config } from '@vybestack/llxprt-code-core/config/config.js';
import type { NetworkFetch } from '@vybestack/llxprt-code-core/utils/fetch.js';
import type { Profile } from '@vybestack/llxprt-code-settings/profiles/types.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import { ProviderManager } from '../../ProviderManager.js';
import { AnthropicProvider } from '../../anthropic/AnthropicProvider.js';
import { OpenAIProvider } from '../../openai/OpenAIProvider.js';
import { OpenAIResponsesProvider } from '../../openai-responses/OpenAIResponsesProvider.js';
import type { WebSocketTransport } from '../../openai-responses/openAIResponsesWebSocketTransport.js';
import {
  LoadBalancingProvider,
  type LoadBalancingProviderConfig,
  type ResolvedSubProfile,
} from '../../LoadBalancingProvider.js';
import { OAuthManager } from '../../auth/oauth-manager.js';
import type {
  OAuthProvider,
  OAuthToken,
  TokenStore,
} from '../../auth/types.js';
import { MemoryTokenStore } from '../../auth/__tests__/behavioral/test-utils.js';
import { readFixtureSessionAuthPolicy } from '../../auth/__tests__/session-auth-policy-fixture.js';
import { bindProviderAliasIdentity } from '../../composition/aliasProviderFactory.js';
import type { GenerateChatOptions, IProvider } from '../../IProvider.js';
import { installBorrowedConfigSettings } from './session-settings-owner-fixture.js';
import type { SlotCooldownStore } from '../../auth/oauthSlotCooldowns.js';
import {
  harnessSlotCooldowns,
  subscriptionLimitResponse,
} from './issue4162-fixtures.js';

export const OPUS_MODEL = 'claude-opus-4-20250514';
export const GPT_MODEL = 'gpt-4.1';
export const ANTHROPIC_ORIGIN = 'https://api.anthropic.com';
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const GPT_API_KEY = 'sk-fixture-gpt-key';

/** Fixture Claude Code OAuth credentials: distinct strings, one shared account. */
export const SLOT_TOKENS: Readonly<Record<string, string | undefined>> = {
  a: 'sk-ant-oat01-fixture-slot-a',
  b: 'sk-ant-oat01-fixture-slot-b',
  c: 'sk-ant-oat01-fixture-slot-c',
  default: 'sk-ant-oat01-fixture-slot-default',
  all: 'sk-ant-oat01-fixture-slot-literal-all',
  Z: 'sk-ant-oat01-fixture-slot-upper-z',
};

export type WireTarget = 'opus' | 'gpt' | 'codex' | 'unknown';

export const CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex';
export const CODEX_MODEL = 'gpt-5-codex';

/** Fixture Codex credentials: each slot is a different bearer paired with its own account. */
export type CodexSlot = 'x' | 'y' | 'z' | 'a' | 'b';
export const CODEX_SLOT_NAMES: readonly CodexSlot[] = ['x', 'y'];
export const CODEX_SLOTS: Readonly<
  Record<CodexSlot, { token: string; accountId: string }>
> = {
  x: { token: 'codex-bearer-slot-x', accountId: 'acct-slot-x' },
  y: { token: 'codex-bearer-slot-y', accountId: 'acct-slot-y' },
  z: { token: 'codex-bearer-slot-z', accountId: 'acct-slot-z' },
  // `a` and `b` reuse the names of Claude Code slots under another provider.
  a: { token: 'codex-bearer-slot-a', accountId: 'acct-slot-a' },
  b: { token: 'codex-bearer-slot-b', accountId: 'acct-slot-b' },
};

export interface WireSend {
  readonly target: WireTarget;
  /** The bearer or API key the transport actually received. */
  readonly credential: string;
  /** The account header the transport received, when the target carries one. */
  readonly accountId?: string;
  readonly sessionId?: string;
}

export type WireReply =
  | 'ok'
  | 'codex-usage-limit'
  | 'stream-ok'
  | 'server-error'
  | 'quota'
  | 'throttle'
  | 'payment'
  | 'unauthorized'
  | 'bad-request'
  | 'stream-then-drop'
  | 'subscription-limit'
  | 'opus-limit'
  | 'connection-error';

export type WireScript = (
  send: WireSend,
  sequence: number,
) => WireReply | Promise<WireReply>;

/** Suffix the fixture issuer appends to a slot credential it has renewed. */
export const RENEWED_SUFFIX = '-renewed';

/** Maps a credential seen on the wire back to a readable label. */
export function labelCredential(credential: string): string {
  if (credential.endsWith(RENEWED_SUFFIX)) {
    const base = labelCredential(credential.slice(0, -RENEWED_SUFFIX.length));
    return `${base}+renewed`;
  }
  const slot = Object.entries(SLOT_TOKENS).find(
    ([, token]) => token === credential,
  );
  if (slot !== undefined) return `opus/${slot[0]}`;
  if (credential === GPT_API_KEY) return 'gpt';
  const codex = Object.entries(CODEX_SLOTS).find(
    ([, slot]) => slot.token === credential,
  );
  if (codex !== undefined) return `codex/${codex[0]}`;
  return `unknown(${credential.slice(0, 12)})`;
}

function bearerOrKey(headers: Headers): string {
  const authorization = headers.get('authorization');
  if (authorization !== null) return authorization.replace(/^Bearer\s+/i, '');
  return headers.get('x-api-key') ?? '';
}

function requestUrl(input: Parameters<NetworkFetch>[0]): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function classifyTarget(url: string): WireTarget {
  const origin = URL.parse(url)?.origin;
  if (origin === ANTHROPIC_ORIGIN) return 'opus';
  if (origin === new URL(CODEX_BASE_URL).origin) return 'codex';
  if (origin === new URL(OPENAI_BASE_URL).origin) return 'gpt';
  return 'unknown';
}

function opusBody(): Record<string, unknown> {
  return {
    id: 'msg_fixture',
    type: 'message',
    role: 'assistant',
    model: OPUS_MODEL,
    content: [{ type: 'text', text: 'opus-served' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function gptBody(): Record<string, unknown> {
  return {
    id: 'chatcmpl-fixture',
    object: 'chat.completion',
    created: 0,
    model: GPT_MODEL,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'gpt-served' },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

/** Anthropic-style response headers for an account that reports 4% left. */
export const FOUR_PERCENT_LEFT_HEADERS: Readonly<Record<string, string>> = {
  'anthropic-ratelimit-requests-limit': '100',
  'anthropic-ratelimit-requests-remaining': '4',
  'anthropic-ratelimit-tokens-limit': '1000000',
  'anthropic-ratelimit-tokens-remaining': '40000',
};

type RejectionReply = Exclude<
  WireReply,
  | 'ok'
  | 'stream-ok'
  | 'stream-then-drop'
  | 'codex-usage-limit'
  | 'subscription-limit'
  | 'opus-limit'
  | 'connection-error'
>;

const REJECTION_STATUS: Readonly<Record<RejectionReply, number>> = {
  'server-error': 500,
  quota: 429,
  throttle: 429,
  payment: 402,
  unauthorized: 401,
  'bad-request': 400,
};
const REJECTION_MESSAGE: Readonly<Record<RejectionReply, string>> = {
  'server-error': 'Internal server error',
  quota: 'Claude usage limit reached for this account',
  throttle:
    'This request would exceed your account’s rate limit. Please try again later.',
  payment: 'Payment required',
  unauthorized: 'Invalid bearer token',
  'bad-request': 'messages: invalid request',
};
const REJECTION_TYPE: Readonly<Record<RejectionReply, string>> = {
  'server-error': 'api_error',
  quota: 'rate_limit_error',
  throttle: 'rate_limit_error',
  payment: 'billing_error',
  unauthorized: 'authentication_error',
  'bad-request': 'invalid_request_error',
};

/**
 * Anthropic SSE that exposes partial text, then either drops the connection
 * or, for a served stream, finishes the message.
 */
function opusStream(outcome: 'drop' | 'complete'): Response {
  const encoder = new TextEncoder();
  const events = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_s',
          type: 'message',
          role: 'assistant',
          model: OPUS_MODEL,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
    ],
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'text_delta',
          text: outcome === 'drop' ? 'partial-opus' : 'opus-served',
        },
      },
    ],
    ...(outcome === 'complete'
      ? ([
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          [
            'message_delta',
            {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn', stop_sequence: null },
              usage: { output_tokens: 1 },
            },
          ],
          ['message_stop', { type: 'message_stop' }],
        ] as const)
      : []),
  ] as const;
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      if (sent < events.length) {
        const [name, data] = events[sent];
        sent += 1;
        controller.enqueue(
          encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`),
        );
        return;
      }
      if (outcome === 'complete') {
        controller.close();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      controller.error(new Error('fixture connection dropped'));
    },
  });
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream' },
  });
}

export const CODEX_USAGE_LIMIT = {
  type: 'usage_limit_reached',
  message: 'The usage limit has been reached',
};

function codexResponse(usageLimit = false): Response {
  const encoder = new TextEncoder();
  const events = usageLimit
    ? [
        {
          type: 'response.failed',
          response: {
            status: 'failed',
            error: {
              code: CODEX_USAGE_LIMIT.type,
              message: CODEX_USAGE_LIMIT.message,
            },
          },
        },
      ]
    : [
        { type: 'response.output_text.delta', delta: 'codex-served' },
        {
          type: 'response.completed',
          response: { id: 'resp_fixture', status: 'completed' },
        },
      ];
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
          );
        }
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function errorResponse(target: WireTarget, reply: RejectionReply): Response {
  const status = REJECTION_STATUS[reply];
  const message = REJECTION_MESSAGE[reply];
  const type = REJECTION_TYPE[reply];
  const body =
    target === 'opus'
      ? { type: 'error', error: { type, message } }
      : { error: { type, message, code: type } };
  return Response.json(body, { status });
}

/**
 * The only network the harness has. Records each wire send in order together
 * with the credential it carried; there is no fall-through to a real socket.
 */
export class FakeNetwork {
  readonly sends: WireSend[] = [];
  readonly opusBodies: unknown[] = [];
  /** Requests aimed at a URL the fixture does not serve, with the credential they carried. */
  readonly refused: Array<{
    readonly url: string;
    readonly credential: string;
  }> = [];
  private script: WireScript = () => 'ok';
  private okHeaders: Readonly<Record<string, string>> = {};

  /** Replace how the fake upstream answers each wire send. */
  respondWith(script: WireScript): void {
    this.script = script;
  }

  /** Headers attached to every accepted Opus response. */
  setAcceptedOpusHeaders(headers: Readonly<Record<string, string>>): void {
    this.okHeaders = headers;
  }

  readonly fetch: NetworkFetch = async (input, init) => {
    const url = requestUrl(input);
    const target = classifyTarget(url);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (target === 'unknown') {
      this.refused.push({ url, credential: bearerOrKey(headers) });
      throw new Error(`Fixture network refuses non-fixture URL: ${url}`);
    }
    const accountId = headers.get('chatgpt-account-id');
    const sessionId = headers.get('session_id');
    const send: WireSend = {
      target,
      credential: bearerOrKey(headers),
      ...(accountId === null ? {} : { accountId }),
      ...(sessionId === null ? {} : { sessionId }),
    };
    this.sends.push(send);
    if (target === 'opus') {
      const body = init?.body;
      if (body != null) this.opusBodies.push(await new Response(body).json());
      else if (input instanceof Request)
        this.opusBodies.push(await input.clone().json());
    }
    const reply = await this.script(send, this.sends.length);
    if (reply === 'connection-error')
      throw new TypeError('fixture: connect ECONNRESET');
    if (reply === 'subscription-limit') return subscriptionLimitResponse();
    if (reply === 'opus-limit')
      return subscriptionLimitResponse('seven_day_opus');
    if (reply === 'stream-then-drop') return opusStream('drop');
    if (reply === 'stream-ok') return opusStream('complete');
    if (reply === 'codex-usage-limit') return codexResponse(true);
    if (reply !== 'ok') return errorResponse(target, reply);
    if (target === 'codex') return codexResponse();
    return target === 'opus'
      ? Response.json(opusBody(), { headers: this.okHeaders })
      : Response.json(gptBody());
  };

  /** Readable per-send trace, e.g. `['opus/a', 'opus/b']`. */
  trace(): string[] {
    return this.sends.map((send) => labelCredential(send.credential));
  }

  /** Per-send bearer and account pairing, e.g. `['codex/x@acct-slot-x']`. */
  accountTrace(): string[] {
    return this.sends.map(
      (send) => `${labelCredential(send.credential)}@${send.accountId ?? '-'}`,
    );
  }
}

/** Collapses consecutive duplicates so same-slot retries do not hide visit order. */
export function visitOrder(trace: readonly string[]): string[] {
  return trace.filter(
    (entry, index) => index === 0 || trace[index - 1] !== entry,
  );
}

/**
 * An OAuth provider whose issuer never opens a browser and never mints a new
 * login. It renews a credential only when the fixture says refresh works.
 */
class NoBrowserOAuthProvider implements OAuthProvider {
  initiateAuthCalls = 0;
  refreshCalls = 0;
  constructor(
    readonly name: string,
    private readonly renews: boolean,
  ) {}
  async initiateAuth(): Promise<OAuthToken> {
    this.initiateAuthCalls += 1;
    throw new Error('fixture issuer: interactive login is not available');
  }
  async getToken(): Promise<OAuthToken | null> {
    return null;
  }
  async refreshToken(current: OAuthToken): Promise<OAuthToken | null> {
    this.refreshCalls += 1;
    if (!this.renews) return null;
    return fixtureToken(`${current.access_token}${RENEWED_SUFFIX}`);
  }
}

function fixtureToken(accessToken: string): OAuthToken {
  return {
    access_token: accessToken,
    refresh_token: `refresh-${accessToken}`,
    expiry: Math.floor(Date.now() / 1000) + 3600,
    token_type: 'Bearer',
    scope: '',
  };
}

async function* refusedStream(): AsyncGenerator<IContent> {
  yield* [];
  throw new TypeError('connect ECONNREFUSED');
}

/** Keeps the Codex provider on HTTP so the request headers are observable. */
class HttpOnlyCodexProvider extends OpenAIResponsesProvider {
  constructor(
    oauthManager: OAuthManager,
    private readonly socketTransport?: WebSocketTransport,
  ) {
    super(
      undefined,
      CODEX_BASE_URL,
      undefined,
      oauthManager,
      undefined,
      'codex',
    );
  }

  protected override createWebSocketTransport(): WebSocketTransport {
    return (
      this.socketTransport ?? {
        streamResponse(): AsyncIterableIterator<IContent> {
          return refusedStream();
        },
        close(): void {},
      }
    );
  }
}

export type Strategy = 'failover' | 'round-robin';

export interface MemberSpec {
  /** Profile identity; the OAuth bucket list is read under this name. */
  readonly name: string;
  readonly buckets: readonly string[];
  /** `all` declares every stored slot of the provider instead of a list. */
  readonly bucketSelector?: 'all';
}

/** A member that opts into every stored slot of its provider. */
export function allSlotsMember(name: string): MemberSpec {
  return { name, buckets: [], bucketSelector: 'all' };
}

type MemberAuth =
  | { type: 'oauth'; buckets: string[] }
  | { type: 'oauth'; bucketSelector: 'all' };

function memberAuth(member: MemberSpec): MemberAuth {
  return member.bucketSelector === 'all'
    ? { type: 'oauth', bucketSelector: 'all' }
    : { type: 'oauth', buckets: [...member.buckets] };
}

/** A token store whose slot listing the fixture can corrupt, fail or count. */
class FixtureTokenStore extends MemoryTokenStore {
  readonly listCalls: string[] = [];
  private failures = new Map<string, Error>();
  private overrides = new Map<string, readonly string[]>();

  failListing(provider: string, error: Error): void {
    this.failures.set(provider, error);
  }

  /** Report exactly this listing, including duplicates and any order. */
  overrideListing(provider: string, listing: readonly string[]): void {
    this.overrides.set(provider, listing);
  }

  private refreshBlocked = false;

  blockRefresh(): void {
    this.refreshBlocked = true;
  }

  override async acquireRefreshLock(): Promise<boolean> {
    return !this.refreshBlocked;
  }

  override async listBuckets(provider: string): Promise<string[]> {
    this.listCalls.push(provider);
    const failure = this.failures.get(provider);
    if (failure !== undefined) throw failure;
    return [
      ...(this.overrides.get(provider) ?? (await super.listBuckets(provider))),
    ];
  }
}

export interface HarnessOptions {
  readonly opus?: MemberSpec;
  readonly credentialStore?: TokenStore;
  /** Ask providers for streamed responses (needed to expose partial output). */
  readonly streaming?: boolean;
  /** Slots that hold a stored credential. Defaults to every slot of the member. */
  readonly storedSlots?: readonly string[];
  /** The issuer renews a rejected credential on refresh. Defaults to false. */
  readonly renewOnRefresh?: boolean;
  /** Shared quota cooldowns. Defaults to a store private to this harness. */
  readonly slotCooldowns?: SlotCooldownStore;
}

const DEFAULT_OPUS: MemberSpec = { name: 'opus', buckets: ['a', 'b'] };

const fixtureOwnsSettings = installBorrowedConfigSettings();

/** Owns one isolated runtime: fixture credentials, fake network, real providers. */
export class RoutingHarness {
  readonly network = new FakeNetwork();
  readonly settings = new SettingsService();
  readonly config: Config;
  readonly manager: ProviderManager;
  readonly oauth: OAuthManager;
  readonly tokenStore = new FixtureTokenStore();
  readonly issuer: NoBrowserOAuthProvider;
  readonly opusMember: MemberSpec;
  readonly slotCooldowns: SlotCooldownStore;
  private readonly streaming: boolean;
  private readonly credentialStore: TokenStore;
  private readonly profiles = new Map<string, Profile>();
  private loadBalancer: LoadBalancingProvider | undefined;

  private constructor(options: HarnessOptions) {
    this.opusMember = options.opus ?? DEFAULT_OPUS;
    this.issuer = new NoBrowserOAuthProvider(
      'claudecode',
      options.renewOnRefresh ?? false,
    );
    this.streaming = options.streaming ?? false;
    this.config = createRuntimeConfigStub(this.settings);
    this.manager = new ProviderManager(
      undefined,
      undefined,
      undefined,
      undefined,
      this.settings,
      this.config,
      undefined,
      undefined,
      fixtureOwnsSettings(this.config, this.settings),
    );
    this.credentialStore = options.credentialStore ?? this.tokenStore;
    this.slotCooldowns = options.slotCooldowns ?? harnessSlotCooldowns();
    this.oauth = new OAuthManager(this.credentialStore, undefined, {
      slotCooldowns: this.slotCooldowns,
      readSessionAuthPolicy: readFixtureSessionAuthPolicy(this.settings),
      profileReads: {
        loadProfile: async (name: string): Promise<Profile> => {
          const profile = this.profiles.get(name);
          if (profile === undefined)
            throw new Error(`No fixture profile ${name}`);
          return profile;
        },
      },
    });
    this.oauth.registerProvider(this.issuer);
    this.manager.bindOAuthRetryOperations(this.oauth);
  }

  static async create(options: HarnessOptions = {}): Promise<RoutingHarness> {
    const harness = new RoutingHarness(options);
    await harness.oauth.toggleOAuthEnabled('claudecode');
    await harness.seedCredentials(
      options.storedSlots ?? harness.opusMember.buckets,
    );
    harness.registerMemberProfile(harness.opusMember);
    harness.registerProviders();
    return harness;
  }

  private async seedCredentials(slots: readonly string[]): Promise<void> {
    for (const slot of slots) {
      const token = SLOT_TOKENS[slot];
      if (token === undefined) throw new Error(`No fixture token for ${slot}`);
      await this.credentialStore.saveToken(
        'claudecode',
        fixtureToken(token),
        slot,
      );
    }
  }

  /** The saved profile the OAuth owner consults for a member's bucket list. */
  registerMemberProfile(member: MemberSpec): void {
    this.registerSavedProfile(member, 'claudecode', OPUS_MODEL);
  }

  /** A saved Codex profile, as a standalone Codex profile would be stored. */
  registerCodexProfile(member: MemberSpec, model: string = CODEX_MODEL): void {
    this.registerSavedProfile(member, 'codex', model);
  }

  private registerSavedProfile(
    member: MemberSpec,
    provider: string,
    model: string,
  ): void {
    this.profiles.set(member.name, {
      version: 1,
      provider,
      model,
      modelParams: {},
      ephemeralSettings: {},
      auth: memberAuth(member),
    } as unknown as Profile);
  }

  private registerProviders(): void {
    const claude = new AnthropicProvider(
      undefined,
      ANTHROPIC_ORIGIN,
      {},
      this.oauth,
    );
    bindProviderAliasIdentity(claude, 'claudecode');
    this.manager.registerProvider(claude);
    this.manager.registerProvider(
      new OpenAIProvider(GPT_API_KEY, OPENAI_BASE_URL),
    );
  }

  /** Saved-profile member declarations, as profile application produces them. */
  opusSubProfile(
    member: MemberSpec = this.opusMember,
    overrides: { readonly baseURL?: string } = {},
  ): ResolvedSubProfile {
    return {
      name: member.name,
      providerName: 'claudecode',
      model: OPUS_MODEL,
      ...(overrides.baseURL === undefined
        ? {}
        : { baseURL: overrides.baseURL }),
      auth: memberAuth(member),
      ephemeralSettings: { streaming: this.streamingSetting(), retrywait: 0 },
      modelParams: {},
    };
  }

  private streamingSetting(): 'enabled' | 'disabled' {
    return this.streaming ? 'enabled' : 'disabled';
  }

  /**
   * Edit the saved profile document without applying it to the running
   * session: the next read of the saved document sees the edit.
   */
  editSavedProfile(member: MemberSpec): void {
    this.registerMemberProfile(member);
  }

  gptSubProfile(): ResolvedSubProfile {
    return {
      name: 'gpt',
      providerName: 'openai',
      model: GPT_MODEL,
      baseURL: OPENAI_BASE_URL,
      authToken: GPT_API_KEY,
      ephemeralSettings: { streaming: this.streamingSetting(), retrywait: 0 },
      modelParams: {},
    };
  }

  /**
   * Adds a Codex provider whose OAuth slots each hold a different bearer paired
   * with its own account id. The wire records both headers.
   */
  async addCodexMember(
    slots: readonly CodexSlot[] = CODEX_SLOT_NAMES,
    socketTransport?: WebSocketTransport,
  ): Promise<NoBrowserOAuthProvider> {
    const issuer = new NoBrowserOAuthProvider('codex', false);
    this.oauth.registerProvider(issuer);
    await this.oauth.toggleOAuthEnabled('codex');
    for (const slot of slots) await this.storeCodexSlot(slot);
    this.manager.registerProvider(
      new HttpOnlyCodexProvider(this.oauth, socketTransport),
    );
    return issuer;
  }

  /** Logs a Codex slot in: a bearer paired with that slot's account id. */
  async storeCodexSlot(slot: CodexSlot, expiry?: number): Promise<void> {
    const fixture = CODEX_SLOTS[slot];
    const token: OAuthToken & { account_id: string } = {
      ...fixtureToken(fixture.token),
      ...(expiry === undefined ? {} : { expiry }),
      account_id: fixture.accountId,
    };
    await this.credentialStore.saveToken('codex', token, slot);
  }

  /** Logs a Claude Code slot in, as `/auth claudecode login <slot>` would store it. */
  async storeOpusSlot(slot: string): Promise<void> {
    await this.seedCredentials([slot]);
  }

  /** Logs a slot out of the credential store. */
  async removeStoredSlot(provider: string, slot: string): Promise<void> {
    await this.credentialStore.removeToken(provider, slot);
  }

  /** The standalone Codex provider through the same wrapper chain. */
  standaloneCodex(): IProvider {
    return this.requireProvider('codex');
  }

  codexSubProfile(
    name: string,
    buckets: readonly CodexSlot[] = CODEX_SLOT_NAMES,
    overrides: {
      readonly bucketSelector?: 'all';
      /** A model name that does not name its provider. */
      readonly model?: string;
    } = {},
  ): ResolvedSubProfile {
    return {
      name,
      providerName: 'codex',
      model: overrides.model ?? CODEX_MODEL,
      baseURL: CODEX_BASE_URL,
      auth: memberAuth({
        name,
        buckets,
        bucketSelector: overrides.bucketSelector,
      }),
      ephemeralSettings: { streaming: this.streamingSetting(), retrywait: 0 },
      modelParams: {},
    };
  }

  /** Registers an ordered Opus-then-GPT (or round-robin) profile; returns its wrapped provider. */
  registerLoadBalancer(
    strategy: Strategy,
    members: readonly ResolvedSubProfile[] = [
      this.opusSubProfile(),
      this.gptSubProfile(),
    ],
  ): IProvider {
    const config: LoadBalancingProviderConfig = {
      profileName: 'fixture-failover',
      strategy,
      subProfiles: [...members],
    };
    this.loadBalancer = new LoadBalancingProvider(config, this.manager);
    this.manager.registerProvider(this.loadBalancer);
    this.manager.setActiveProvider('load-balancer');
    return this.requireProvider('load-balancer');
  }

  /**
   * Options for a logical request that was admitted the way a session admits
   * one: the load balancer's selection revision rides with the request, so a
   * later swap of the active route is detected before another send.
   */
  admittedLoadBalancerOptions(): GenerateChatOptions {
    if (this.loadBalancer === undefined) {
      throw new Error('registerLoadBalancer must run before admission');
    }
    this.manager.setActiveProvider('load-balancer');
    return {
      ...this.requestOptions('load-balancer'),
      modelParameters: this.loadBalancer.admitModelParameters(this.settings),
    };
  }

  /** The standalone Opus provider through the same wrapper chain. */
  standaloneOpus(): IProvider {
    return this.requireProvider('claudecode');
  }

  private requireProvider(name: string): IProvider {
    const provider = this.manager.getProviderByName(name);
    if (provider === undefined) throw new Error(`${name} not registered`);
    return provider;
  }

  /** Options for one logical request through a registered provider. */
  requestOptions(
    providerName: string,
    overrides: {
      readonly retries?: number;
      readonly signal?: AbortSignal;
      readonly sessionId?: string;
      readonly promptCaching?: 'off' | '24h';
      readonly metadata?: Record<string, unknown>;
      readonly resolved?: { readonly model: string; readonly baseURL: string };
      /**
       * The model chosen by the session's invocation policy alone, with no
       * resolved model on the request, so the provider picks it at send time.
       */
      readonly sendModel?: string;
    } = {},
  ): GenerateChatOptions {
    const runtime = createProviderRuntimeContext({
      runtimeId: 'issue4149-runtime',
      metadata: { source: 'issue4149-harness' },
    });
    const invocation = createRuntimeInvocationContext({
      fetch: this.network.fetch,
      runtimeId: runtime.runtimeId,
      runtimeMetadata: runtime.metadata,
      providerName,
      signal: overrides.signal,
      sessionId: overrides.sessionId,
      ephemeralsSnapshot: {
        streaming: this.streamingSetting(),
        'prompt-caching': overrides.promptCaching ?? 'off',
        retries: overrides.retries ?? 6,
        retrywait: 0,
        ...(overrides.sendModel === undefined
          ? {}
          : { model: overrides.sendModel }),
      },
    });
    const options = createProviderCallOptions({
      providerName,
      contents: [
        { speaker: 'human', blocks: [{ type: 'text', text: 'hello' }] },
      ],
      settings: this.settings,
      config: this.config,
      runtime,
      invocation,
      metadata: overrides.metadata,
      resolved: overrides.resolved ?? {
        model: OPUS_MODEL,
        baseURL: ANTHROPIC_ORIGIN,
      },
    });
    if (overrides.sendModel === undefined) return options;
    const { model: _model, ...resolved } = options.resolved ?? {};
    return { ...options, resolved };
  }
}

/** Drains a logical request; returns the text the caller received. */
export async function runRequest(
  provider: IProvider,
  options: GenerateChatOptions,
): Promise<{ readonly text: string; readonly error?: unknown }> {
  let text = '';
  try {
    for await (const chunk of provider.generateChatCompletion(options)) {
      text += chunkText(chunk);
    }
  } catch (error) {
    return { text, error };
  }
  return { text };
}

function chunkText(chunk: IContent): string {
  return chunk.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('');
}
