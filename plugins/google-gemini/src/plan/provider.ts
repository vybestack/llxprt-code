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
import { generatePlan } from './interactions.js';
import {
  refresh,
  registration,
  revoke,
  signIn,
  type PlanToken,
} from './oauth.js';

export const PLAN = 'google-ai-plan';
export const NEON = 'gemini-4-neon';

function planToken(token: OAuthToken): PlanToken {
  if (!token.refresh_token || token.token_type !== 'Bearer')
    throw new Error(
      'Invalid Google plan credential. Run /auth google-ai-plan login',
    );
  return {
    ...token,
    token_type: token.token_type,
    refresh_token: token.refresh_token,
  };
}

class PlanOAuth implements OAuthProvider {
  readonly name = PLAN;
  private bucket = 'default';
  constructor(
    private readonly manager: OAuthManager,
    private readonly readSessionAuthPolicy?: () => SessionAuthPolicy,
  ) {}

  setAuthContext(context: { bucket?: string }): void {
    this.bucket = context.bucket ?? 'default';
  }

  async initiateAuth(signal?: AbortSignal): Promise<PlanToken> {
    const bucket = this.bucket;
    return signIn(async (url) => {
      if (this.browserUnavailable())
        throw new Error(
          'Google plan login requires a browser on this machine. Run it from ' +
            'a session that can open one (for example, the desktop session ' +
            'this credential was created in).',
        );
      const profile = await this.manager.getBrowserProfileAssociation(
        PLAN,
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
    return this.manager.readStoredToken(PLAN, this.bucket);
  }

  async refreshToken(
    token: OAuthToken,
    signal?: AbortSignal,
  ): Promise<PlanToken> {
    return refresh(planToken(token), signal);
  }

  async logout(token?: OAuthToken): Promise<void> {
    if (token?.refresh_token) await revoke(planToken(token));
  }
}

export class GooglePlanProvider extends BaseProvider {
  constructor(
    manager: OAuthManager,
    readSessionAuthPolicy?: () => SessionAuthPolicy,
  ) {
    super({
      name: PLAN,
      baseURL: 'https://generativelanguage.googleapis.com',
      oauthManager: manager,
      oauthProvider: PLAN,
      supportsOAuth: true,
      envKeyNames: [],
    });
    if (!manager.getProvider(PLAN))
      manager.registerProvider(new PlanOAuth(manager, readSessionAuthPolicy));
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
      !!(await this.baseProviderConfig.oauthManager?.isAuthenticated(PLAN))
    );
  }
  override getDefaultModel(): string {
    return NEON;
  }
  override getToolFormat(): string {
    return 'gemini';
  }
  override async getModels(): Promise<IModel[]> {
    return [
      {
        id: NEON,
        name: 'Gemini 4 Neon',
        provider: this.name,
        supportedToolFormats: ['gemini'],
      },
    ];
  }

  protected override async *generateChatCompletionWithOptions(
    options: NormalizedGenerateChatOptions,
  ): AsyncIterableIterator<IContent> {
    requireAssembledSystemInstruction(options.systemInstruction);
    if (options.resolved.model !== NEON)
      throw new Error(`Google plan: unsupported model. Select ${NEON}`);
    const manager = this.baseProviderConfig.oauthManager;
    if (!manager || !this.isOAuthEnabled())
      throw new Error(
        'Run /auth google-ai-plan enable and /auth google-ai-plan login',
      );
    registration();
    options.invocation.signal?.throwIfAborted();
    const metadata = {
      providerId: PLAN,
      profileId: this.readActiveProfileId(),
      runtimeAuthScopeId: options.invocation.runtimeId,
    };
    const attempt = options.oauthAttempt;
    const access =
      attempt?.owner === manager && attempt.providerName === PLAN
        ? (await attempt.readToken(metadata))?.access_token
        : await manager.getToken(PLAN, metadata);
    if (!access) throw new Error('Run /auth google-ai-plan login');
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
      yield* generatePlan(effectiveOptions, access);
    } catch (error) {
      outcome = { status: 'failed', error };
    } finally {
      await finishMediaRequest(mediaRequest, outcome);
    }
  }
}
