/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import type { GenerateChatOptions, IProvider } from '../IProvider.js';
import { LoadBalancerCompressionCallbackError } from './contextLimitError.js';
import { cloneForContextLimit } from './contextLimitClone.js';
import type { EstimationResult } from './loadBalancerTokenEstimator.js';
import type {
  CompressionCallback,
  LoadBalancerSubProfile,
  ResolvedSubProfile,
} from './loadBalancerTypes.js';
import { optionsWithPromptProjection } from './preparedPromptOptions.js';

type Member = ResolvedSubProfile | LoadBalancerSubProfile;

export interface ContextLimitCompressionDeps {
  readonly callback: CompressionCallback | null;
  readonly logger: DebugLogger;
  readonly profileName: string;
  /** Re-estimates the compressed prompt for the member it will be sent to. */
  readonly estimate: (
    subProfile: Member,
    options: GenerateChatOptions,
    delegateProvider: IProvider,
    selectedSubProfile: Member,
  ) => Promise<EstimationResult>;
}

/**
 * Compresses the prompt when a member's estimate exceeds its context limit.
 * Resolves undefined when there is no compression callback or the compressed
 * prompt still does not fit.
 */
export async function compressForContextLimit(
  deps: ContextLimitCompressionDeps,
  options: GenerateChatOptions,
  subProfile: Member,
  result: EstimationResult,
  contextLimit: number,
  delegateProvider: IProvider,
  selectedSubProfile: Member,
): Promise<GenerateChatOptions | undefined> {
  if (deps.callback === null) return undefined;
  deps.logger.debug(
    () =>
      `[LB:token-guard] Estimate ${result.tokens} exceeds limit ${contextLimit} for ${subProfile.name}, attempting compression`,
  );
  const clonedContents = cloneForContextLimit(
    options.contents,
    deps.profileName,
    subProfile.name,
    result.tokens,
    contextLimit,
  );
  let compressed: IContent[];
  try {
    compressed = await deps.callback(clonedContents, {
      estimatedTokens: result.tokens,
      contextLimit,
    });
  } catch (error) {
    throw new LoadBalancerCompressionCallbackError({
      profileName: deps.profileName,
      subProfileName: subProfile.name,
      cause: error instanceof Error ? error : new Error(String(error)),
    });
  }
  const compressedOptions = { ...options, contents: compressed };
  const compressedResult = await deps.estimate(
    subProfile,
    compressedOptions,
    delegateProvider,
    selectedSubProfile,
  );
  if (compressedResult.tokens <= contextLimit) {
    return optionsWithPromptProjection(compressedOptions, compressedResult);
  }
  return undefined;
}
