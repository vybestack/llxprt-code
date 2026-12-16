/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { OAuthSelectionScope } from '../auth/OAuthBucketManager.js';
import type { GenerateChatOptions } from '../IProvider.js';
import {
  ADMITTED_OAUTH_BINDING_KEY,
  issueAdmittedOAuthBinding,
  type AdmittedOAuthBinding,
  type BucketSelector,
} from '../auth/admittedOAuthBinding.js';
import {
  isResolvedSubProfile,
  type FailoverSettings,
  type LoadBalancerSubProfile,
  type ResolvedSubProfile,
} from './loadBalancerTypes.js';

type Member = ResolvedSubProfile | LoadBalancerSubProfile;

/**
 * The explicit slot selection a member's OAuth declaration admits, or
 * undefined when the member has none (implicit auth, API key, or a plain
 * `oauth` intent with an empty slot list).
 */
export function readMemberOAuthSelector(
  member: Member,
): BucketSelector | undefined {
  if (!isResolvedSubProfile(member) || member.auth?.type !== 'oauth') {
    return undefined;
  }
  if (member.auth.bucketSelector === 'all') return { kind: 'all' };
  const slots = member.auth.buckets;
  return slots !== undefined && slots.length > 0
    ? { kind: 'ordered', slots }
    : undefined;
}

export function routeOAuthSelectionScopes(
  members: readonly Member[],
  providerName: string,
): OAuthSelectionScope[] {
  return members.flatMap((member) => {
    const selector = readMemberOAuthSelector(member);
    return member.providerName === providerName && selector !== undefined
      ? [
          {
            metadata: { profileId: member.name },
            slots: selector.kind === 'ordered' ? selector.slots : [],
            enumerated: selector.kind === 'all',
          },
        ]
      : [];
  });
}

/**
 * Stamps the member's admitted OAuth selection into the delegate options. The
 * delegate's retry owner reads it to recover inside the member; nothing the
 * saved profile says afterwards can change it for this request.
 */
export function withMemberOAuthBinding(
  built: GenerateChatOptions,
  member: Member,
  settings: FailoverSettings,
  assertCurrent: () => void,
): GenerateChatOptions {
  const selector = readMemberOAuthSelector(member);
  if (selector === undefined) return built;
  const binding: AdmittedOAuthBinding = issueAdmittedOAuthBinding({
    providerName: member.providerName,
    memberName: member.name,
    selector,
    sameSlotAttempts: Math.max(1, settings.retryCount),
    retryDelayMs: Math.max(0, settings.retryDelayMs),
    assertCurrent,
  });
  return {
    ...built,
    metadata: { ...built.metadata, [ADMITTED_OAUTH_BINDING_KEY]: binding },
  };
}
