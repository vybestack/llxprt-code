/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @plan:PLAN-20250214-CREDPROXY.P33
 * @requirement R17.4
 */

import type {
  SlashCommand,
  SlashCommandActionReturn,
  MessageActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import type { OAuthControl } from '../contexts/OAuthControlContext.js';

/**
 * The OAuth operations /auth uses. The host binds one session's control at
 * registration; the command never selects an owner from the invocation.
 */
export type AuthCommandControl = Pick<
  OAuthControl,
  | 'getInteractiveAuthSessions'
  | 'cancelInteractiveAuth'
  | 'getSupportedProviders'
  | 'listBuckets'
  | 'isOAuthEnabled'
  | 'isAuthenticated'
  | 'peekStoredToken'
  | 'getHigherPriorityAuth'
  | 'toggleOAuthEnabled'
  | 'authenticate'
  | 'activateNamedLoginBucket'
  | 'logoutAllBuckets'
  | 'logout'
  | 'clearSessionBucket'
  | 'getAuthStatusWithBuckets'
  | 'setSessionBucket'
  | 'selectStartingSlot'
  | 'getAuthStatus'
  | 'clearBrowserProfileAssociation'
  | 'setBrowserProfileAssociation'
  | 'inspectAuthLock'
  | 'forceRecoverAuthLock'
  | 'recoverAuthLock'
>;

export type AuthCommandOperations = AuthCommandControl &
  Pick<OAuthControl, 'clearProviderClientCache'>;
import { DebugLogger } from '@vybestack/llxprt-code-telemetry';
import {
  handleLockCommand as handleLockCommandFn,
  handleUnlockCommand as handleUnlockCommandFn,
  buildLockUnlockSchemaEntries,
} from './authLockHelpers.js';
import {
  handleDiscoverBrowserProfiles,
  handleManageBrowserProfile,
} from './authBrowserProfileHelpers.js';
import {
  type CommandArgumentSchema,
  type CompleterFn,
} from './schema/types.js';
import { withFuzzyFilter } from '../utils/fuzzyFilter.js';

const logger = new DebugLogger('llxprt:ui:auth-command');

function isCancelSubcommand(args: string | undefined): boolean {
  return args?.trim().toLowerCase() === 'cancel';
}

/**
 * @plan PLAN-20260827-ISSUE2562.P05
 * @requirement REQ-2562-4
 */
function cancelInteractiveAuthentication(
  control: Pick<
    OAuthControl,
    'getInteractiveAuthSessions' | 'cancelInteractiveAuth'
  >,
): MessageActionReturn {
  const activeSessions = control.getInteractiveAuthSessions();
  const cancelledCount = control.cancelInteractiveAuth();
  if (cancelledCount === 0) {
    return {
      type: 'message',
      messageType: 'info',
      content: 'No active authentication sessions.',
    };
  }
  const retryProviders = [
    ...new Set(activeSessions.map((session) => session.provider)),
  ];
  // The snapshot is taken before cancelling, so a session opened in between is
  // cancelled without appearing here. Drop the retry clause rather than
  // rendering an empty one.
  const retrySuffix =
    retryProviders.length === 0
      ? ''
      : ` Retry with ${retryProviders
          .map((provider) => `/auth ${provider}`)
          .join(' or ')}.`;
  return {
    type: 'message',
    messageType: 'info',
    content: `Cancelled ${cancelledCount} active authentication session(s).${retrySuffix}`,
  };
}

/**
 * @plan:PLAN-20250214-CREDPROXY.P33
 */
function requireOAuthRuntime<
  T extends Pick<OAuthControl, 'getSupportedProviders'>,
>(control: T): T {
  try {
    control.getSupportedProviders();
    return control;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Auth command requires registered OAuth runtime infrastructure: ${message}`,
    );
  }
}

function createCompleters(
  control: AuthCommandOperations,
  readFuzzyFiltering: () => boolean,
): {
  readonly providerCompleter: CompleterFn;
  readonly bucketCompleter: CompleterFn;
  readonly logoutCompleter: CompleterFn;
} {
  /** Completer for provider names */
  const providerCompleter: CompleterFn = withFuzzyFilter(async () => {
    try {
      const providers = requireOAuthRuntime(control).getSupportedProviders();
      return providers.map((provider) => ({
        value: provider,
        description: `Configure ${provider} OAuth`,
      }));
    } catch {
      return [];
    }
  }, readFuzzyFiltering);

  /** Completer for bucket names for a given provider */
  const bucketCompleter: CompleterFn = withFuzzyFilter(
    async (_ctx, _partial, tokens) => {
      try {
        const provider = tokens.tokens[0];
        if (!provider) return [];

        const buckets =
          await requireOAuthRuntime(control).listBuckets(provider);
        return buckets.map((bucket) => ({
          value: bucket,
          description: `OAuth bucket: ${bucket}`,
        }));
      } catch {
        return [];
      }
    },
    readFuzzyFiltering,
  );

  /** Completer for logout command (buckets + --all flag) */
  const logoutCompleter: CompleterFn = withFuzzyFilter(
    async (_ctx, _partial, tokens) => {
      try {
        const provider = tokens.tokens[0];
        if (!provider) return [];

        const buckets =
          await requireOAuthRuntime(control).listBuckets(provider);
        return [
          { value: '--all', description: 'Logout from all buckets' },
          ...buckets.map((bucket) => ({
            value: bucket,
            description: `Logout from bucket: ${bucket}`,
          })),
        ];
      } catch {
        return [];
      }
    },
    readFuzzyFiltering,
  );

  return { providerCompleter, bucketCompleter, logoutCompleter };
}

type SchemaNode = CommandArgumentSchema[number];

function buildBucketSchemaEntries(
  bucketCompleter: CompleterFn,
  logoutCompleter: CompleterFn,
): SchemaNode[] {
  return [
    {
      kind: 'literal',
      value: 'login',
      description: 'Login to provider with optional bucket',
      next: [
        {
          kind: 'value',
          name: 'bucket',
          description: 'Bucket name (optional)',
          completer: bucketCompleter,
        },
      ],
    },
    {
      kind: 'literal',
      value: 'logout',
      description: 'Logout from provider',
      next: [
        {
          kind: 'value',
          name: 'bucket-or-flag',
          description: 'Bucket name or --all',
          completer: logoutCompleter,
        },
      ],
    },
    {
      kind: 'literal',
      value: 'status',
      description: 'Show authentication status and buckets',
    },
    {
      kind: 'literal',
      value: 'switch',
      description: 'Switch to a different bucket',
      next: [
        {
          kind: 'value',
          name: 'bucket',
          description: 'Bucket name to switch to',
          completer: bucketCompleter,
        },
      ],
    },
  ];
}

function buildProfileSchemaEntries(bucketCompleter: CompleterFn): SchemaNode[] {
  return [
    {
      kind: 'literal',
      value: 'create',
      description: 'Discover browser profiles for bucket association setup',
      next: [
        {
          kind: 'value',
          name: 'bucket',
          description: 'Bucket name (defaults to default)',
        },
      ],
    },
    {
      kind: 'literal',
      value: 'profile',
      description: 'Associate or clear a browser profile for a bucket',
      next: [
        {
          kind: 'value',
          name: 'bucket',
          description: 'Bucket name',
          completer: bucketCompleter,
          next: [
            {
              kind: 'value',
              name: 'selector',
              description: 'Profile number, directory name, or --clear',
            },
          ],
        },
      ],
    },
  ];
}

/**
 * Command schema for auth command autocomplete
 */
function buildAuthCommandSchema(
  control: AuthCommandOperations,
  readFuzzyFiltering: () => boolean,
): CommandArgumentSchema {
  const { providerCompleter, bucketCompleter, logoutCompleter } =
    createCompleters(control, readFuzzyFiltering);
  return [
    {
      kind: 'value',
      name: 'provider',
      description: 'Select OAuth provider',
      completer: providerCompleter,
      next: [
        ...buildBucketSchemaEntries(bucketCompleter, logoutCompleter),
        ...buildProfileSchemaEntries(bucketCompleter),
        {
          kind: 'literal',
          value: 'enable',
          description: 'Enable OAuth for provider',
        },
        {
          kind: 'literal',
          value: 'disable',
          description: 'Disable OAuth for provider',
        },
        ...buildLockUnlockSchemaEntries(bucketCompleter),
      ],
    },
    {
      kind: 'literal',
      value: 'cancel',
      description: 'Cancel active interactive authentication sessions',
    },
  ];
}

interface BucketStatus {
  bucket: string;
  authenticated: boolean;
  expiry?: number;
  isSessionBucket: boolean;
}

function formatAuthInfo(
  authenticated: boolean,
  expiresIn: number | undefined,
): string {
  if (!authenticated) {
    return 'not authenticated';
  }
  if (expiresIn != null) {
    return `authenticated (expires in ${Math.floor(expiresIn / 60)}m)`;
  }
  return 'authenticated';
}

function formatOAuthStatus(oauthEnabled: boolean | undefined): string {
  if (oauthEnabled === undefined) {
    return '';
  }
  return ` [OAuth ${oauthEnabled ? 'enabled' : 'disabled'}]`;
}

function formatBucketStatusLine(bucket: BucketStatus): string {
  const marker = bucket.isSessionBucket ? '* ' : '  ';

  if (!bucket.authenticated || bucket.expiry == null) {
    const statusStr = bucket.authenticated
      ? 'authenticated'
      : 'not authenticated';
    return `${marker}- ${bucket.bucket} (${statusStr})`;
  }

  const now = Date.now() / 1000;
  if (bucket.expiry <= now) {
    return `${marker}- ${bucket.bucket} (expired)`;
  }

  const expiryDate = new Date(bucket.expiry * 1000);
  const activeStr = bucket.isSessionBucket ? 'active, ' : '';
  return `${marker}- ${bucket.bucket} (${activeStr}expires: ${expiryDate.toLocaleString()})`;
}

function anthropicRedirectMessage(): SlashCommandActionReturn {
  return {
    type: 'message',
    messageType: 'info',
    content:
      'Anthropic API keys and Claude Code subscription OAuth are now separate.\n' +
      'For Claude.ai subscription OAuth, run: /auth claudecode\n' +
      'For Anthropic API-key access, run: /provider anthropic, then /key or /keyfile',
  };
}

export class AuthCommandExecutor {
  constructor(
    private oauthManager: AuthCommandControl,
    private clearProviderClientCache: OAuthControl['clearProviderClientCache'],
  ) {}

  async execute(args?: string): Promise<SlashCommandActionReturn> {
    // Parse args while preserving original parts for error messages
    const trimmedArgs = args?.trim() ?? '';
    if (isCancelSubcommand(trimmedArgs)) {
      return cancelInteractiveAuthentication(this.oauthManager);
    }
    const parts = trimmedArgs.split(/\s+/).filter((p) => p.length > 0);
    const rawProvider = parts[0];
    const rawAction = parts[1];
    const param = parts[2];

    // If no provider specified, show the auth dialog
    if (!rawProvider) {
      return {
        type: 'dialog',
        dialog: 'auth',
      };
    }

    const action = parts.length > 1 ? rawAction.toLowerCase() : undefined;
    const provider = rawProvider.toLowerCase();

    // `/auth anthropic` is not an OAuth identity (issue #2274): the Claude.ai
    // subscription OAuth flow lives under `claudecode`, and Anthropic API keys
    // are configured via `/provider anthropic` + `/key`/`/keyfile`. Redirect
    // users instead of touching OAuth manager state.
    if (provider === 'anthropic') {
      return anthropicRedirectMessage();
    }

    // Check if provider is supported before processing actions
    const supportedProviders = this.oauthManager.getSupportedProviders();
    if (!supportedProviders.includes(provider)) {
      return {
        type: 'message',
        messageType: 'error',
        content: `Unknown provider: ${rawProvider}. Supported providers: ${supportedProviders.join(', ')}`,
      };
    }

    // If no action specified, show status for the provider
    if (!action) {
      return this.showProviderStatus(provider);
    }

    // Handle enable/disable actions
    if (action === 'enable' || action === 'disable') {
      return this.setProviderOAuth(provider, action === 'enable');
    }

    // Handle login action with optional bucket
    if (action === 'login') {
      return this.loginWithBucket(provider, param);
    }

    // Handle status action to show all buckets
    if (action === 'status') {
      return this.showBucketStatus(provider);
    }

    // Handle switch action to set session bucket
    if (action === 'switch') {
      return this.switchBucket(provider, param);
    }

    // Handle create action: discover browser profiles for a new bucket
    if (action === 'create') {
      const bucket = param && param.length > 0 ? param : 'default';
      return handleDiscoverBrowserProfiles(provider, bucket);
    }

    // Handle profile action: associate/clear a browser profile for a bucket
    if (action === 'profile') {
      const selector = parts[3];
      return handleManageBrowserProfile(
        this.oauthManager,
        provider,
        param,
        selector,
      );
    }

    if (action === 'logout' || action === 'signout') {
      return this.logoutWithBucket(provider, param);
    }

    if (action === 'lock') {
      return handleLockCommandFn(this.oauthManager, provider, parts.slice(2));
    }

    if (action === 'unlock') {
      return handleUnlockCommandFn(this.oauthManager, provider, parts.slice(2));
    }

    return {
      type: 'message',
      messageType: 'error',
      content: `Invalid action: ${action}. Use create, disable, enable, lock, login, logout, profile, status, switch, or unlock`,
    };
  }

  private async showProviderStatus(
    provider: string,
  ): Promise<MessageActionReturn> {
    try {
      // Provider validation is now done in execute(), so we can proceed directly

      // Get current OAuth status
      const isEnabled = this.oauthManager.isOAuthEnabled(provider);
      const isAuthenticated = await this.oauthManager.isAuthenticated(provider);

      let status = `OAuth for ${provider}: ${isEnabled ? 'ENABLED' : 'DISABLED'}`;
      if (isEnabled && isAuthenticated) {
        let token = null;
        try {
          token = await this.oauthManager.peekStoredToken(provider);
        } catch (error) {
          logger.debug(
            `Failed to read stored OAuth token for ${provider}:`,
            error,
          );
        }

        if (token && typeof token.expiry === 'number') {
          // Lines 72-76: Calculate time until expiry
          const expiryDate = new Date(token.expiry * 1000);
          const timeUntilExpiry = Math.max(0, token.expiry - Date.now() / 1000);
          const hours = Math.floor(timeUntilExpiry / 3600);
          const minutes = Math.floor((timeUntilExpiry % 3600) / 60);

          // Lines 78-85: Return detailed status with logout instruction
          status =
            `${provider} OAuth: Enabled and authenticated\n` +
            `Token expires: ${expiryDate.toISOString()}\n` +
            `Time remaining: ${hours}h ${minutes}m\n` +
            `Use /auth ${provider} logout to sign out`;
          return {
            type: 'message',
            messageType: 'info',
            content: status,
          };
        }
        status += ' (authenticated)';
      } else if (isEnabled && !isAuthenticated) {
        status += ' (not authenticated)';
      }

      // Check for higher priority auth
      const higherPriorityAuth =
        await this.oauthManager.getHigherPriorityAuth(provider);
      if (higherPriorityAuth) {
        status += `\nNote: ${higherPriorityAuth} will take precedence`;
      }

      return {
        type: 'message',
        messageType: 'info',
        content: status,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        type: 'message',
        messageType: 'error',
        content: `Failed to get status for ${provider}: ${errorMessage}`,
      };
    }
  }

  private async setProviderOAuth(
    provider: string,
    enable: boolean,
  ): Promise<MessageActionReturn> {
    try {
      // Provider validation is now done in execute(), so we can proceed directly

      // Check current state
      const currentlyEnabled = this.oauthManager.isOAuthEnabled(provider);

      // If already in desired state, just report it
      if (currentlyEnabled === enable) {
        return {
          type: 'message',
          messageType: 'info',
          content: `OAuth for ${provider} is already ${enable ? 'enabled' : 'disabled'}`,
        };
      }

      // Toggle to achieve desired state using the settings service
      await this.oauthManager.toggleOAuthEnabled(provider);

      // Check for higher priority auth warning
      const higherPriorityAuth =
        await this.oauthManager.getHigherPriorityAuth(provider);
      const baseMessage = `OAuth ${enable ? 'enabled' : 'disabled'} for ${provider}`;

      if (enable && higherPriorityAuth) {
        return {
          type: 'message',
          messageType: 'info',
          content: `${baseMessage} (Note: ${higherPriorityAuth} will take precedence)`,
        };
      }

      return {
        type: 'message',
        messageType: 'info',
        content: baseMessage,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        type: 'message',
        messageType: 'error',
        content: `Failed to ${enable ? 'enable' : 'disable'} OAuth for ${provider}: ${errorMessage}`,
      };
    }
  }

  /**
   * Clear the cached client for a provider after logout
   * This ensures the provider doesn't use stale credentials
   */
  private clearProviderCache(provider: string): void {
    try {
      this.clearProviderClientCache(provider);
    } catch (error) {
      // Failing to clear cache is not critical, just log it
      logger.debug(`Failed to clear provider cache for ${provider}:`, error);
    }
  }

  /**
   * Login to a provider with optional bucket parameter
   */
  private async loginWithBucket(
    provider: string,
    bucket?: string,
  ): Promise<SlashCommandActionReturn> {
    try {
      // Authenticate with bucket (default if not specified)
      await this.oauthManager.authenticate(provider, bucket, {
        signalAuthCompletion: true,
      });
      try {
        await this.oauthManager.activateNamedLoginBucket(
          provider,
          bucket ?? 'default',
        );
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        return {
          type: 'message',
          messageType: 'error',
          content: `Authenticated ${provider}, but failed to activate bucket ${bucket ?? 'default'}: ${errorMessage}. Run /auth ${provider} switch ${bucket ?? 'default'}.`,
        };
      }

      // Drop any cached provider client so the next request uses the new credential.
      this.clearProviderCache(provider);

      const bucketInfo = bucket ? ` (bucket: ${bucket})` : '';
      return {
        type: 'message',
        messageType: 'info',
        content: `Successfully authenticated ${provider}${bucketInfo}`,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        type: 'message',
        messageType: 'error',
        content: `Authentication failed for ${provider}: ${errorMessage}`,
      };
    }
  }

  /**
   * Logout from provider with optional bucket parameter or --all flag
   */
  private async logoutWithBucket(
    provider: string,
    bucketOrFlag?: string,
  ): Promise<MessageActionReturn> {
    try {
      // Check if --all flag specified
      if (bucketOrFlag === '--all') {
        await this.oauthManager.logoutAllBuckets(provider);
        this.clearProviderCache(provider);
        return {
          type: 'message',
          messageType: 'info',
          content: `Successfully logged out of all buckets for ${provider}`,
        };
      }

      // Check if authenticated before logout
      const isAuthenticated = await this.oauthManager.isAuthenticated(
        provider,
        bucketOrFlag,
      );

      if (!isAuthenticated && bucketOrFlag) {
        // Still attempt logout to clean up stale tokens
        try {
          await this.oauthManager.logout(provider, bucketOrFlag);
          // Clear session bucket after successful logout
          this.oauthManager.clearSessionBucket(provider);
          // Clear provider cache
          this.clearProviderCache(provider);
          return {
            type: 'message',
            messageType: 'info',
            content: `Successfully logged out of ${provider} (bucket: ${bucketOrFlag})`,
          };
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : String(error);
          return {
            type: 'message',
            messageType: 'error',
            content: `Bucket not found: ${errorMessage}`,
          };
        }
      }

      // Perform logout for authenticated session or default bucket
      await this.oauthManager.logout(provider, bucketOrFlag);

      // Clear session bucket
      this.oauthManager.clearSessionBucket(provider);

      // Clear provider cache
      this.clearProviderCache(provider);

      const bucketInfo = bucketOrFlag ? ` (bucket: ${bucketOrFlag})` : '';
      return {
        type: 'message',
        messageType: 'info',
        content: `Successfully logged out of ${provider}${bucketInfo}`,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        type: 'message',
        messageType: 'error',
        content: `Failed to logout from ${provider}: ${errorMessage}`,
      };
    }
  }

  /**
   * Show status for all buckets of a provider
   */
  private async showBucketStatus(
    provider: string,
  ): Promise<MessageActionReturn> {
    try {
      const buckets =
        await this.oauthManager.getAuthStatusWithBuckets(provider);

      if (buckets.length === 0) {
        return {
          type: 'message',
          messageType: 'info',
          content: `${provider} has no buckets authenticated`,
        };
      }

      const lines: string[] = [`Authentication Status (${provider}):`];
      lines.push('  OAuth Buckets:');

      for (const bucket of buckets) {
        lines.push(formatBucketStatusLine(bucket));
      }

      return {
        type: 'message',
        messageType: 'info',
        content: lines.join('\n'),
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        type: 'message',
        messageType: 'error',
        content: `Failed to get bucket status for ${provider}: ${errorMessage}`,
      };
    }
  }

  /**
   * Switch session bucket for a provider
   */
  private async switchBucket(
    provider: string,
    bucket?: string,
  ): Promise<MessageActionReturn> {
    try {
      // Bucket name is required
      if (!bucket) {
        return {
          type: 'message',
          messageType: 'error',
          content: 'Bucket name required for switch command',
        };
      }

      // Validate bucket exists
      const buckets = await this.oauthManager.listBuckets(provider);

      if (buckets.length === 0) {
        return {
          type: 'message',
          messageType: 'error',
          content: `No buckets available for ${provider}. Please authenticate first.`,
        };
      }

      if (!buckets.includes(bucket)) {
        const availableStr = buckets.join(', ');
        return {
          type: 'message',
          messageType: 'error',
          content: `Bucket not found: ${bucket}. Available buckets: ${availableStr}`,
        };
      }

      const selection = await this.oauthManager.selectStartingSlot(
        provider,
        bucket,
      );
      if (selection.status === 'ambiguous') {
        return {
          type: 'message',
          messageType: 'error',
          content: `Bucket ${bucket} is listed by ${selection.candidates} profiles or load-balancer members that use ${provider}, so the switch could apply to more than one. Nothing was changed. Switch from a profile that uses only one of them.`,
        };
      }
      if (selection.status === 'ineligible') {
        return {
          type: 'message',
          messageType: 'error',
          content: `Bucket ${bucket} is not in the bucket list of any active ${provider} profile, so it was not selected. Nothing was changed.`,
        };
      }
      if (selection.status === 'unscoped') {
        this.oauthManager.setSessionBucket(provider, bucket);
      }

      return {
        type: 'message',
        messageType: 'info',
        content: `Session bucket for ${provider} set to: ${bucket} (temporary override). New requests start there; failover to the other buckets still applies.`,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        type: 'message',
        messageType: 'error',
        content: `Failed to switch bucket for ${provider}: ${errorMessage}`,
      };
    }
  }

  async getAuthStatus(): Promise<string[]> {
    try {
      const statuses = await this.oauthManager.getAuthStatus();
      return statuses.map((status) => {
        const indicator = status.authenticated ? '[✓]' : '[]';
        const authInfo = formatAuthInfo(status.authenticated, status.expiresIn);
        const oauthStatus = formatOAuthStatus(status.oauthEnabled);
        return `${indicator} ${status.provider}: ${authInfo}${oauthStatus}`;
      });
    } catch (error) {
      return [
        `Error getting auth status: ${error instanceof Error ? error.message : String(error)}`,
      ];
    }
  }
}

export function createAuthCommand(
  control: AuthCommandOperations,
  readFuzzyFiltering: () => boolean,
): SlashCommand {
  return {
    name: 'auth',
    description: 'Manage OAuth authentication for providers',
    kind: CommandKind.BUILT_IN,
    autoExecute: true,
    schema: buildAuthCommandSchema(control, readFuzzyFiltering),
    action: async (_context, args) => {
      if (isCancelSubcommand(args)) {
        return cancelInteractiveAuthentication(control);
      }
      const oauthManager = requireOAuthRuntime(control);
      const executor = new AuthCommandExecutor(
        oauthManager,
        control.clearProviderClientCache,
      );
      return executor.execute(args);
    },
  };
}
