/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { createGoogle } from '@ai-sdk/google';
import type {
  LanguageModelV4Usage,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import type {
  IContent,
  UsageStats,
} from '@vybestack/llxprt-code-core/services/history/IContent.js';
import { parseOutputLimits } from '@vybestack/llxprt-code-core/utils/toolOutputLimiter.js';
import type { NormalizedGenerateChatOptions } from '@vybestack/llxprt-code-providers/BaseProvider.js';
import { buildToolResponsePayload } from '@vybestack/llxprt-code-providers/utils/toolResponsePayload.js';
import { toPrompt, toTools } from '../gemini/geminiAiSdkConverters.js';
import {
  buildGeminiTools,
  convertToGeminiContents,
} from '../gemini/geminiRequestBuilding.js';
import {
  extractReasoningConfig,
  mapReasoningEffortToThinkingLevel,
  type StripPolicy,
} from '../gemini/geminiReasoningConfig.js';

const ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota';

function usageStats(usage: LanguageModelV4Usage): UsageStats {
  const promptTokens = usage.inputTokens.total ?? 0;
  const completionTokens = usage.outputTokens.total ?? 0;
  const total = usage.raw?.total_tokens;
  return {
    promptTokens,
    completionTokens,
    totalTokens:
      typeof total === 'number' ? total : promptTokens + completionTokens,
    cachedTokens: usage.inputTokens.cacheRead,
    reasoningTokens: usage.outputTokens.reasoning,
  };
}

function signatureOf(metadata?: Record<string, unknown>): string | undefined {
  const google = metadata?.google;
  return google &&
    typeof google === 'object' &&
    'signature' in google &&
    typeof google.signature === 'string'
    ? google.signature
    : undefined;
}

type Assistant = Extract<LanguageModelV4Prompt[number], { role: 'assistant' }>;
function assistantParts(
  turn: IContent,
  includeSummary: boolean,
): Assistant['content'] {
  return turn.blocks.flatMap<Assistant['content'][number]>((block) => {
    if (block.type === 'text') return [{ type: 'text', text: block.text }];
    if (block.type === 'thinking') {
      const signature = block.signature ?? signatureOf(block.providerMetadata);
      if (!includeSummary && !signature) return [];
      return [
        {
          type: 'reasoning',
          text: includeSummary ? block.thought : '',
          providerOptions: { google: { signature } },
        },
      ];
    }
    if (block.type === 'tool_call')
      return [
        {
          type: 'tool-call',
          toolName: block.name,
          toolCallId: block.id,
          input: block.parameters,
          providerOptions: {
            google: { signature: signatureOf(block.providerMetadata) },
          },
        },
      ];
    return [];
  });
}

function planPrompt(
  options: NormalizedGenerateChatOptions,
  strip: StripPolicy,
): LanguageModelV4Prompt {
  const limits = parseOutputLimits(options.invocation.ephemerals);
  const lastAssistant = options.contents
    .map((turn) => turn.speaker)
    .lastIndexOf('ai');
  const prompt = toPrompt([], options.systemInstruction);
  for (const [index, turn] of options.contents.entries()) {
    if (turn.speaker === 'ai') {
      const content = assistantParts(
        turn,
        strip === 'none' || (strip === 'allButLast' && index === lastAssistant),
      );
      if (content.length) prompt.push({ role: 'assistant', content });
    } else if (turn.speaker === 'tool') {
      const results = turn.blocks.filter(
        (block) => block.type === 'tool_response',
      );
      prompt.push({
        role: 'tool',
        content: results.map((block) => {
          const payload = buildToolResponsePayload(block, limits);
          return {
            type: 'tool-result',
            toolCallId: block.callId,
            toolName: block.toolName,
            output: {
              type: payload.status === 'error' ? 'error-text' : 'text',
              value: JSON.stringify(payload),
            },
          };
        }),
      });
    }
    if (turn.speaker !== 'ai') {
      const blocks =
        turn.speaker === 'tool'
          ? turn.blocks.filter((block) => block.type === 'media')
          : turn.blocks;
      const human: IContent = { speaker: 'human', blocks };
      prompt.push(
        ...toPrompt(
          convertToGeminiContents([human], options.resolved.model, limits),
          undefined,
        ),
      );
    }
  }
  return prompt;
}

function toolChunk(
  part: Extract<LanguageModelV4StreamPart, { type: 'tool-call' }>,
): IContent {
  let parameters: unknown;
  try {
    parameters = JSON.parse(part.input);
  } catch {
    throw new Error('Invalid tool arguments');
  }
  if (
    !parameters ||
    typeof parameters !== 'object' ||
    Array.isArray(parameters)
  )
    throw new Error('Expected an object for tool arguments');
  return {
    speaker: 'ai',
    blocks: [
      {
        type: 'tool_call',
        id: part.toolCallId,
        name: part.toolName,
        parameters,
        providerMetadata: part.providerMetadata,
      },
    ],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function quotaReset(body: unknown): string {
  const details =
    isRecord(body) && isRecord(body.error) ? body.error.details : undefined;
  if (Array.isArray(details))
    for (const entry of details) {
      if (!isRecord(entry)) continue;
      const metadata = isRecord(entry.metadata) ? entry.metadata : {};
      const reset =
        metadata.quotaResetTimeStamp ??
        metadata.quotaResetDelay ??
        entry.retryDelay;
      if (typeof reset === 'string') return reset;
    }
  return 'unknown';
}
async function checkResponse(
  response: Response,
  model: string,
): Promise<Response> {
  const { status } = response;
  if (response.redirected || (status >= 300 && status < 400))
    throw new Error('Google plan redirect refused');
  if (response.ok) return response;
  const retry =
    response.headers.get('retry-after') ??
    response.headers.get('x-ratelimit-reset');
  const reset =
    status === 429
      ? (retry ?? quotaReset(await response.json().catch(() => null)))
      : undefined;
  if (!response.bodyUsed) await response.body?.cancel();
  throw planError(status, model, reset);
}

function planError(status: number, model: string, reset?: string): Error {
  let message = `Google plan HTTP ${status}`;
  if (status === 402 || status === 403)
    message +=
      ': subscription entitlement required for this account and application';
  if (status === 400)
    message += `: unsupported model ${model} or invalid request`;
  if (status === 429)
    message += `: quota exhausted; reset/retry after ${reset}`;
  return Object.assign(new Error(message), { status, statusCode: status });
}

function streamError(error: unknown, model: string): Error {
  if (isRecord(error)) {
    const status = Number(error.code);
    if ([400, 402, 403, 429].includes(status))
      return planError(status, model, quotaReset(error.data));
    if (typeof error.message === 'string') return new Error(error.message);
  }
  return new Error('Google plan stream error');
}

async function* readStream(
  stream: ReadableStream<LanguageModelV4StreamPart>,
  signal?: AbortSignal,
): AsyncIterableIterator<LanguageModelV4StreamPart> {
  const reader = stream.getReader();
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const result = await reader.read();
      signal?.throwIfAborted();
      if (result.done) return;
      yield result.value;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function terminal(
  part: Extract<LanguageModelV4StreamPart, { type: 'finish' }>,
): IContent {
  const { unified, raw } = part.finishReason;
  if (unified !== 'stop' && unified !== 'tool-calls' && unified !== 'length')
    throw new Error(`Google plan stream ${raw ?? 'ended prematurely'}`);
  const finishReason =
    unified === 'tool-calls'
      ? 'tool_calls'
      : unified === 'length'
        ? 'max_tokens'
        : 'stop';
  return {
    speaker: 'ai',
    blocks: [],
    metadata: {
      finishReason,
      rawStopReason: raw,
      usage: usageStats(part.usage),
    },
  };
}
export async function* generatePlan(
  options: NormalizedGenerateChatOptions,
  token: string,
): AsyncIterableIterator<IContent> {
  if (!token.trim())
    throw new Error('Google plan requires a user access token');
  const { invocation, resolved } = options;
  invocation.signal?.throwIfAborted();
  const google = createGoogle({
    apiKey: '',
    fetch: async (_url, init) =>
      checkResponse(
        await invocation.fetch(ENDPOINT, {
          method: 'POST',
          body: init?.body,
          signal: invocation.signal,
          redirect: 'error',
          headers: {
            authorization: `Bearer ${token}`,
            'user-agent': 'llxprt-code/0.12.0',
            'content-type': 'application/json',
            accept: 'text/event-stream',
          },
        }),
        resolved.model,
      ),
  });
  const reasoning = extractReasoningConfig(options);
  const summaries = reasoning.enabled !== false && reasoning.includeInResponse;
  const { temperature, maxOutputTokens } = invocation.modelParams;
  const { stream } = await google.interactions(resolved.model).doStream({
    abortSignal: invocation.signal,
    temperature:
      typeof temperature === 'number' ? temperature : resolved.temperature,
    maxOutputTokens:
      typeof maxOutputTokens === 'number'
        ? maxOutputTokens
        : resolved.maxTokens,
    prompt: planPrompt(options, reasoning.stripFromContext),
    tools: toTools({ tools: buildGeminiTools(options.tools).geminiTools }),
    providerOptions: {
      google: {
        store: false,
        thinkingSummaries: summaries ? 'auto' : 'none',
        thinkingLevel: mapReasoningEffortToThinkingLevel(
          reasoning.effort,
        )?.toLowerCase(),
      },
    },
  });
  const thoughts = new Map<string, string>();
  for await (const part of readStream(stream, invocation.signal)) {
    if (part.type === 'error') throw streamError(part.error, resolved.model);
    if (part.type === 'text-delta')
      yield { speaker: 'ai', blocks: [{ type: 'text', text: part.delta }] };
    if (part.type === 'reasoning-delta' && summaries)
      thoughts.set(part.id, (thoughts.get(part.id) ?? '') + part.delta);
    if (part.type === 'reasoning-end') {
      const thought = thoughts.get(part.id) ?? '';
      thoughts.delete(part.id);
      const signature = signatureOf(part.providerMetadata);
      if (thought || signature)
        yield {
          speaker: 'ai',
          blocks: [
            { type: 'thinking', thought, signature, sourceField: 'thought' },
          ],
        };
    }
    if (part.type === 'tool-call' && !part.providerExecuted)
      yield toolChunk(part);
    if (part.type === 'finish') yield terminal(part);
  }
}
