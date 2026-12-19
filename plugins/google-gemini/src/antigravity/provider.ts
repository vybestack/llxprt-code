/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import {
  openBrowserSecurely,
  shouldLaunchBrowser,
} from '@vybestack/llxprt-code-core/utils/secure-browser-launcher.js';
import type {
  OAuthManager,
  OAuthProvider,
  OAuthToken,
  SessionAuthPolicy,
} from '@vybestack/llxprt-code-providers/auth.js';
import {
  BaseProvider,
  type NormalizedGenerateChatOptions,
} from '@vybestack/llxprt-code-providers/BaseProvider.js';
import type { IModel } from '@vybestack/llxprt-code-providers/IModel.js';
import {
  captureRequestMediaInput,
  finishMediaRequest,
  type MediaRequestOutcome,
  resolveRequestMedia,
} from '@vybestack/llxprt-code-providers/utils/request-media-resolution.js';
import { requireAssembledSystemInstruction } from '@vybestack/llxprt-code-providers/utils/systemPromptPlacement.js';
import { generateAntigravity } from './inference.js';
import {
  refresh,
  registration,
  revoke,
  signIn,
  type AntigravityToken,
} from './oauth.js';

export const ANTIGRAVITY = 'google-antigravity';
export const NEON_MODELS = [
  'gemini-4-neon',
  'gemini-4-neon-low',
  'gemini-4-neon-medium',
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
] as const;
export const NEON = NEON_MODELS[0];

function antigravityToken(token: OAuthToken): AntigravityToken {
  if (!token.refresh_token || token.token_type !== 'Bearer')
    throw new Error(
      'Invalid Antigravity credential. Run /auth google-antigravity login',
    );
  return {
    ...token,
    token_type: token.token_type,
    refresh_token: token.refresh_token,
  };
}

class AntigravityOAuth implements OAuthProvider {
  readonly name = ANTIGRAVITY;
  private bucket = 'default';
  constructor(
    private readonly manager: OAuthManager,
    private readonly readSessionAuthPolicy?: () => SessionAuthPolicy,
  ) {}

  setAuthContext(context: { bucket?: string }): void {
    this.bucket = context.bucket ?? 'default';
  }

  async initiateAuth(signal?: AbortSignal): Promise<AntigravityToken> {
    const bucket = this.bucket;
    return signIn(async (url) => {
      if (this.browserUnavailable())
        throw new Error(
          'Antigravity login requires a browser on this machine. Run it from ' +
            'a session that can open one (for example, the desktop session ' +
            'this credential was created in), or forward the login callback ' +
            'port over SSH: `ssh -R 51121:localhost:51121 <host>` so the ' +
            'callback can reach the machine LLxprt is running on.',
        );
      const profile = await this.manager.getBrowserProfileAssociation(
        ANTIGRAVITY,
        bucket,
      );
      await openBrowserSecurely(url, profile ?? undefined);
    }, signal);
  }

  private browserUnavailable(): boolean {
    if (this.readSessionAuthPolicy?.().noBrowser === true) return true;
    return this.manager.isBrowserDisabled() || !shouldLaunchBrowser();
  }

  getToken(): Promise<OAuthToken | null> {
    return this.manager.readStoredToken(ANTIGRAVITY, this.bucket);
  }

  async refreshToken(
    token: OAuthToken,
    signal?: AbortSignal,
  ): Promise<AntigravityToken> {
    return refresh(antigravityToken(token), signal);
  }

  async logout(token?: OAuthToken): Promise<void> {
    if (token?.refresh_token) await revoke(antigravityToken(token));
  }
}

export class AntigravityProvider extends BaseProvider {
  constructor(
    manager: OAuthManager,
    readSessionAuthPolicy?: () => SessionAuthPolicy,
  ) {
    super({
      name: ANTIGRAVITY,
      baseURL: 'https://daily-cloudcode-pa.googleapis.com',
      oauthManager: manager,
      oauthProvider: ANTIGRAVITY,
      supportsOAuth: true,
      envKeyNames: [],
    });
    if (!manager.getProvider(ANTIGRAVITY))
      manager.registerProvider(
        new AntigravityOAuth(manager, readSessionAuthPolicy),
      );
  }

  protected override supportsOAuth(): boolean {
    return true;
  }
  override async hasNonOAuthAuthentication(): Promise<boolean> {
    return false;
  }
  override async isOAuthOnlyAvailable(): Promise<boolean> {
    return this.isOAuthEnabled();
  }
  override async isAuthenticated(): Promise<boolean> {
    return (
      this.isOAuthEnabled() &&
      !!(await this.baseProviderConfig.oauthManager?.isAuthenticated(
        ANTIGRAVITY,
      ))
    );
  }
  override getDefaultModel(): string {
    return NEON;
  }
  override getToolFormat(): string {
    return 'gemini';
  }
  override async getModels(): Promise<IModel[]> {
    return NEON_MODELS.map((id) => ({
      id,
      name: id === NEON ? 'Gemini 4 Neon' : `Gemini 4 Neon (${id.slice(-5)})`,
      provider: this.name,
      supportedToolFormats: ['gemini'],
    }));
  }

  protected override async *generateChatCompletionWithOptions(
    options: NormalizedGenerateChatOptions,
  ): AsyncIterableIterator<IContent> {
    requireAssembledSystemInstruction(options.systemInstruction);
    if (
      !NEON_MODELS.includes(
        options.resolved.model as (typeof NEON_MODELS)[number],
      )
    )
      throw new Error(
        `Antigravity: unsupported model. Select one of ${NEON_MODELS.join(', ')}`,
      );
    const manager = this.baseProviderConfig.oauthManager;
    if (!manager || !this.isOAuthEnabled())
      throw new Error(
        'Run /auth google-antigravity enable and /auth google-antigravity login',
      );
    registration();
    options.invocation.signal?.throwIfAborted();
    const metadata = {
      providerId: ANTIGRAVITY,
      profileId: this.readActiveProfileId(),
      runtimeAuthScopeId: options.invocation.runtimeId,
    };
    const attempt = options.oauthAttempt;
    const access =
      attempt?.owner === manager && attempt.providerName === ANTIGRAVITY
        ? (await attempt.readToken(metadata))?.access_token
        : await manager.getToken(ANTIGRAVITY, metadata);
    if (!access) throw new Error('Run /auth google-antigravity login');
    const mediaRequest = await resolveRequestMedia(
      captureRequestMediaInput(
        options.metadata?.['logicalRequestId'],
        options.invocation.runtimeId,
        this.requestMediaBudgetBytes,
        this.requestMediaResolver,
      ),
      options.contents,
      options.invocation.signal,
    );
    const effectiveOptions = {
      ...options,
      contents: mediaRequest.withContents((contents) => contents),
    };
    let outcome: MediaRequestOutcome = { status: 'succeeded' };
    try {
      yield* generateAntigravity(
        effectiveOptions,
        access,
        options.resolved.model,
      );
    } catch (error) {
      outcome = { status: 'failed', error };
    } finally {
      await finishMediaRequest(mediaRequest, outcome);
    }
  }
}
