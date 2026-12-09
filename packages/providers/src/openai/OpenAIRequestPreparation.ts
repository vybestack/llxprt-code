/**
 * Copyright 2025 Vybestack LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type OpenAI from 'openai';
import type { ToolFormat } from '@vybestack/llxprt-code-tools/IToolFormatter.js';
import { type NormalizedGenerateChatOptions } from '../BaseProvider.js';
import { type DebugLogger } from '@vybestack/llxprt-code-core/debug/index.js';
import { convertToolsToOpenAI, type OpenAITool } from './schemaConverter.js';
import {
  getToolFormatOverride,
  resolveToolFormat,
} from '../utils/toolFormatDetection.js';
import { buildMessagesWithReasoning } from './OpenAIRequestBuilder.js';
import { extractModelParamsFromOptions } from './OpenAIClientFactory.js';
import { sanitizePromptCacheKey } from '../openai-responses/sanitizePromptCacheKey.js';
import { applyOpenAIChatReasoning } from './openai-chat-reasoning.js';
import type { DroppedReasoningNotice } from '../reasoning/droppedReasoningNotice.js';
import {
  parseOutputLimits,
  type OutputLimitConfig,
} from '@vybestack/llxprt-code-core/utils/toolOutputLimiter.js';
import { applyKimiCacheAffinity } from './kimiCacheAffinity.js';
import {
  conservativeMediaTransportCapabilities,
  type ProviderMediaTransportCapabilities,
} from '../providerMediaTransportCapabilities.js';

export interface RequestContext {
  model: string;
  detectedFormat: ToolFormat;
  explicitOpenAIToolFormat: boolean;
  formattedTools: OpenAITool[] | undefined;
  streamingEnabled: boolean;
  requestBody: OpenAI.Chat.ChatCompletionCreateParams;
  messagesWithSystem: OpenAI.Chat.ChatCompletionMessageParam[];
  /** Configured reasoning settings left out of requestBody (issue #4136). */
  droppedReasoningNotices: readonly DroppedReasoningNotice[];
}

/**
 * Convert tools to OpenAI format and handle empty-array guard.
 */
function convertAndGuardTools(
  tools: NormalizedGenerateChatOptions['tools'],
  model: string,
  detectedFormat: string,
  logger: DebugLogger,
): OpenAITool[] | undefined {
  let formattedTools: OpenAITool[] | undefined = convertToolsToOpenAI(tools);

  // CRITICAL FIX: Ensure we never pass an empty tools array
  if (Array.isArray(formattedTools) && formattedTools.length === 0) {
    logger.warn(
      () =>
        `[OpenAIProvider] CRITICAL: Formatted tools is empty array! Setting to undefined to prevent API errors.`,
      {
        model,
        inputTools: tools,
        inputToolsLength: tools?.length,
        inputFirstGroup: tools?.[0],
        stackTrace: new Error().stack,
      },
    );
    formattedTools = undefined;
  }

  // Debug log the conversion result
  if (logger.enabled && formattedTools !== undefined) {
    logger.debug(() => `[OpenAIProvider] Tool conversion summary:`, {
      detectedFormat,
      inputHadTools: !!tools,
      inputToolsLength: tools?.length,
      inputFirstGroup: tools?.[0],
      inputFunctionDeclarationsLength: tools?.length,
      outputHasTools: formattedTools.length > 0,
      outputToolsLength: formattedTools.length,
      outputToolNames: formattedTools.map((t) => t.function.name),
    });
  }

  return formattedTools;
}

type OpenAIChatRequestBody = OpenAI.Chat.ChatCompletionCreateParams &
  Record<string, unknown>;

/**
 * The invocation context is required; only a legacy subrecord (modelBehavior,
 * ephemerals) can be explicitly undefined in fixtures built before the
 * invocation contract hardened, and a missing subrecord reads as empty at the
 * transport boundary.
 */
function readInvocationRecord(
  record: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  return record ?? {};
}

function resolveReasoningConfig(
  requestBody: OpenAIChatRequestBody,
  options: NormalizedGenerateChatOptions,
  ephemeralSettings: Readonly<Record<string, unknown>>,
  model: string,
  providerName: string,
  logger: DebugLogger,
): readonly DroppedReasoningNotice[] {
  const baseUrl =
    options.resolved.baseURL ??
    (typeof ephemeralSettings['base-url'] === 'string'
      ? ephemeralSettings['base-url']
      : undefined);

  return applyOpenAIChatReasoning({
    body: requestBody,
    modelBehavior: readInvocationRecord(options.invocation.modelBehavior),
    baseUrl,
    model,
    providerName,
    logger,
    sessionKey: options.invocation.sessionId ?? options.invocation.runtimeId,
  });
}

/**
 * Apply model-param overrides, reasoning config, and stream-options to the
 * request body. Returns the reasoning settings that were left out.
 */
function applyRequestBodyOverrides(
  requestBody: OpenAIChatRequestBody,
  options: NormalizedGenerateChatOptions,
  ephemeralSettings: Readonly<Record<string, unknown>>,
  model: string,
  streamingEnabled: boolean,
  providerName: string,
  logger: DebugLogger,
): readonly DroppedReasoningNotice[] {
  // Apply request overrides, sanitizing prompt_cache_key at the transport
  // boundary so an overlong value (e.g. a subagent runtimeId) never reaches
  // the API (issue #2853). Non-string or empty cache keys are dropped.
  // All other model params are forwarded unchanged.
  const requestOverrides = extractModelParamsFromOptions(options);
  if (requestOverrides) {
    const sanitizedOverrides = sanitizeOverridesCacheKey(
      requestOverrides,
      logger,
    );
    if (logger.enabled && sanitizedOverrides) {
      logger.debug(() => `[OpenAIProvider] Applying request overrides`, {
        overrideKeys: Object.keys(sanitizedOverrides),
      });
    }
    if (sanitizedOverrides) {
      Object.assign(requestBody, sanitizedOverrides);
    }
  }

  const droppedReasoningNotices = resolveReasoningConfig(
    requestBody,
    options,
    ephemeralSettings,
    model,
    providerName,
    logger,
  );

  // Add stream options if streaming is enabled
  const streamOptions = (ephemeralSettings['stream-options'] as
    | { include_usage?: boolean }
    | undefined) ?? { include_usage: true };

  if (streamingEnabled) {
    Object.assign(requestBody, { stream_options: streamOptions });
  }
  return droppedReasoningNotices;
}

/**
 * Sanitize a single extracted model-params record, clamping/dropping only
 * the `prompt_cache_key` field (issue #2853). All other keys are preserved
 * verbatim so that provider-specific extensions and canonical Chat
 * Completions fields (service_tier, store, verbosity, etc.) continue to
 * pass through. Returns undefined when the cache key was the only entry
 * and it was dropped.
 */
function sanitizeOverridesCacheKey(
  overrides: Record<string, unknown>,
  logger: DebugLogger,
): Record<string, unknown> | undefined {
  const value = overrides['prompt_cache_key'];
  if (value === undefined) {
    return overrides;
  }
  const result: Record<string, unknown> = { ...overrides };
  if (typeof value === 'string' && value.trim() !== '') {
    result['prompt_cache_key'] = sanitizePromptCacheKey(value);
  } else {
    delete result['prompt_cache_key'];
    logger.debug(
      () =>
        `Dropping invalid prompt_cache_key from modelParams (type=${typeof value})`,
    );
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

interface OpenAIMessagePayload {
  readonly detectedFormat: ToolFormat;
  readonly explicitOpenAIToolFormat: boolean;
  readonly formattedTools: OpenAITool[] | undefined;
  readonly messagesWithSystem: OpenAI.Chat.ChatCompletionMessageParam[];
}

function prepareMessagePayload(
  options: NormalizedGenerateChatOptions,
  model: string,
  config: OutputLimitConfig | undefined,
  logger: DebugLogger,
  providerName: string,
): OpenAIMessagePayload {
  const toolFormatOverride =
    options.invocation.getProviderOverrides<Record<string, unknown>>(
      providerName,
    )?.toolFormat;
  const normalizedToolFormatOverride = getToolFormatOverride(
    providerName,
    toolFormatOverride,
    logger,
  );
  const detectedFormat = resolveToolFormat(
    model,
    providerName,
    normalizedToolFormatOverride,
    logger,
  );
  const explicitOpenAIToolFormat = normalizedToolFormatOverride === 'openai';
  logger.debug(
    () =>
      `[OpenAIProvider] Using tool format '${detectedFormat}' for model '${model}'`,
    { model, detectedFormat, provider: providerName },
  );
  const messages = buildMessagesWithReasoning(
    options.contents,
    options,
    detectedFormat,
    config,
  );
  return {
    detectedFormat,
    explicitOpenAIToolFormat,
    formattedTools: convertAndGuardTools(
      options.tools,
      model,
      detectedFormat,
      logger,
    ),
    messagesWithSystem: [
      { role: 'system', content: options.systemInstruction ?? '' },
      ...messages,
    ],
  };
}

/**
 * Prepare OpenAI API request from normalized options
 * Extracts all the request preparation logic from generateChatCompletionImpl
 */
export async function prepareRequest(
  options: NormalizedGenerateChatOptions,
  defaultModel: string,
  _config: OutputLimitConfig | undefined,
  logger: DebugLogger,
  providerName?: string,
  mediaTransportCapabilities: ProviderMediaTransportCapabilities = conservativeMediaTransportCapabilities(),
): Promise<RequestContext> {
  const model = options.resolved.model || defaultModel;
  const ephemeralSettings = readInvocationRecord(options.invocation.ephemerals);
  const resolvedProviderName = providerName ?? 'openai';
  const {
    detectedFormat,
    explicitOpenAIToolFormat,
    formattedTools,
    messagesWithSystem,
  } = prepareMessagePayload(
    options,
    model,
    parseOutputLimits(options.invocation.ephemerals),
    logger,
    resolvedProviderName,
  );
  const streamingEnabled = ephemeralSettings['streaming'] !== 'disabled';

  // Build request
  const requestBody: OpenAIChatRequestBody = {
    model,
    messages: messagesWithSystem,
    stream: streamingEnabled,
  };

  if (formattedTools && formattedTools.length > 0) {
    requestBody.tools = formattedTools;
    requestBody.tool_choice = 'auto';
  }

  // Apply model params, reasoning, and stream-options overrides
  const droppedReasoningNotices = applyRequestBodyOverrides(
    requestBody,
    options,
    ephemeralSettings,
    model,
    streamingEnabled,
    resolvedProviderName,
    logger,
  );
  applyKimiCacheAffinity(requestBody, {
    providerName: resolvedProviderName,
    runtimeId: options.invocation.runtimeId,
    cacheAffinityKey: mediaTransportCapabilities.cacheAffinityKey,
  });

  return {
    model,
    detectedFormat,
    explicitOpenAIToolFormat,
    formattedTools,
    streamingEnabled,
    requestBody,
    messagesWithSystem,
    droppedReasoningNotices,
  };
}
