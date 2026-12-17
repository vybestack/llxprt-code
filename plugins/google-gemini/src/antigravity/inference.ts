/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import type { CanonicalFinishReason } from '@vybestack/llxprt-code-core/llm-types/finishReasons.js';
import { parseOutputLimits } from '@vybestack/llxprt-code-core/utils/toolOutputLimiter.js';
import type { NormalizedGenerateChatOptions } from '@vybestack/llxprt-code-providers/BaseProvider.js';
import {
  buildGeminiTools,
  convertToGeminiContents,
  prepareContentsWithSignatures,
} from '../gemini/geminiRequestBuilding.js';
import {
  bestEffortDump,
  dumpSDKRequestContext,
  dumpSDKResponseContext,
  shouldDumpSDKContext,
} from '@vybestack/llxprt-code-providers/utils/dumpSDKContext.js';
import {
  extractReasoningConfig,
  mapReasoningEffortToThinkingLevel,
} from '../gemini/geminiReasoningConfig.js';

const ENDPOINTS = [
  'https://daily-cloudcode-pa.googleapis.com',
  'https://cloudcode-pa.googleapis.com',
] as const;
const USER_AGENT =
  'antigravity/cli/1.5.8 (aidev_client; os_type=darwin; arch=arm64; cl=1020628950; auth_method=consumer)';

// The daily host intermittently answers 404 for valid requests (upstream bug);
// retrying with a fresh request id succeeds. Bounded so genuine misses fail fast.
const STREAM_ATTEMPTS = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function ensureProject(
  token: string,
  invocationFetch: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const response = await invocationFetch(
    `${ENDPOINTS[0]}/v1internal:loadCodeAssist`,
    {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
        accept: 'application/json',
      },
      body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
    },
  );
  if (!response.ok) {
    throw new Error(
      `Antigravity: project discovery failed (${response.status})`,
    );
  }
  const data: unknown = await response.json();
  if (!isRecord(data)) {
    throw new Error('Antigravity: invalid project discovery response');
  }
  const existing = data.cloudaicompanionProject;
  if (typeof existing === 'string' && existing !== '') {
    return existing;
  }
  const tiers = data.allowedTiers;
  if (!Array.isArray(tiers) || tiers.length === 0) {
    throw new Error('Antigravity: no eligible onboarding tier returned');
  }
  const defaultTier = tiers.find(
    (tier): tier is Record<string, unknown> =>
      isRecord(tier) && tier.isDefault === true && typeof tier.id === 'string',
  );
  const tierId =
    defaultTier?.id ??
    (isRecord(tiers[0]) && typeof tiers[0].id === 'string'
      ? tiers[0].id
      : undefined);
  if (!tierId) {
    throw new Error('Antigravity: no eligible onboarding tier returned');
  }
  const onboardResponse = await invocationFetch(
    `${ENDPOINTS[0]}/v1internal:onboardUser`,
    {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
      },
      body: JSON.stringify({
        tierId,
        metadata: {
          ideType: 'ANTIGRAVITY',
          platform: 'PLATFORM_UNSPECIFIED',
          pluginType: 'GEMINI',
        },
      }),
    },
  );
  if (!onboardResponse.ok) {
    throw new Error(
      `Antigravity: onboarding failed (${onboardResponse.status})`,
    );
  }
  const onboardData: unknown = await onboardResponse.json();
  if (!isRecord(onboardData) || onboardData.done !== true) {
    throw new Error('Antigravity: onboarding did not complete');
  }
  const onboardResp = onboardData.response;
  if (!isRecord(onboardResp)) {
    throw new Error('Antigravity: onboarding response missing project');
  }
  const project = onboardResp.cloudaicompanionProject;
  if (typeof project !== 'string' || project === '') {
    throw new Error('Antigravity: onboarding returned empty project');
  }
  return project;
}

function extractText(part: unknown): string | undefined {
  if (!isRecord(part)) return undefined;
  const text = part.text;
  return typeof text === 'string' && text !== '' ? text : undefined;
}

function extractFunctionCall(part: unknown): {
  id: string;
  name: string;
  args: unknown;
} | undefined {
  if (!isRecord(part)) return undefined;
  const call = part.functionCall;
  if (!isRecord(call)) return undefined;
  const name = call.name;
  if (typeof name !== 'string' || name === '') return undefined;
  const id =
    typeof call.id === 'string' && call.id !== ''
      ? call.id
      : `call_${name}_${Date.now()}`;
  return { id, name, args: call.args };
}

function extractThoughtSignature(part: unknown): string | undefined {
  if (!isRecord(part)) return undefined;
  const camel = part.thoughtSignature;
  if (typeof camel === 'string' && camel !== '') return camel;
  const snake = part.thought_signature;
  return typeof snake === 'string' && snake !== '' ? snake : undefined;
}

function isThought(part: unknown): boolean {
  return isRecord(part) && part.thought === true;
}

/**
 * A part that carries no payload at all is not part of any lifecycle: some
 * responses end thought streams with bare `{}` parts and those must not
 * close an open thought.
 */
function isEmptyPart(part: unknown): boolean {
  if (!isRecord(part)) return true;
  return (
    typeof part.text !== 'string' &&
    typeof part.thoughtSignature !== 'string' &&
    typeof part.thought_signature !== 'string' &&
    !isRecord(part.functionCall)
  );
}

/**
 * Accumulates streamed thinking deltas into one block lifecycle.
 *
 * Antigravity streams thought parts as `part.thought === true` deltas with a
 * `thoughtSignature` that may arrive on any (or the final) delta of a block.
 * Each lifecycle is stamped with a stable `streamId` so the core
 * consolidation boundary and the CLI thought state can merge incremental
 * updates in place instead of appending duplicates. A thought lifecycle ends
 * when a non-thought part (text or function call) arrives; the next thought
 * part opens a new lifecycle.
 */
interface ThoughtAccumulator {
  thoughts: string[];
  streamId: string | undefined;
  streamIdCounter: number;
  signature: string | undefined;
  open: boolean;
  openLifecycle(): void;
  /** Snapshot of the open lifecycle, `delta` or `complete` per `status`. */
  snapshot(status: 'delta' | 'complete'): IContent | undefined;
  close(): void;
}

function createThoughtAccumulator(): ThoughtAccumulator {
  return {
    thoughts: [],
    streamId: undefined,
    streamIdCounter: 0,
    signature: undefined,
    open: false,
    openLifecycle() {
      if (this.open) return;
      this.open = true;
      this.streamIdCounter += 1;
      this.streamId = `antigravity-thought-${this.streamIdCounter}`;
    },
    snapshot(status) {
      if (!this.open || this.thoughts.length === 0) return undefined;
      return {
        speaker: 'ai' as const,
        blocks: [
          {
            type: 'thinking' as const,
            thought: this.thoughts.join(''),
            ...(this.streamId !== undefined ? { streamId: this.streamId } : {}),
            ...(this.signature !== undefined ? { signature: this.signature } : {}),
            sourceField: 'thought',
            streamStatus: status,
            isHidden: false,
          },
        ],
      };
    },
    close() {
      this.thoughts = [];
      this.streamId = undefined;
      this.signature = undefined;
      this.open = false;
    },
  };
}

interface UsageInfo {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

function extractUsage(candidate: unknown): UsageInfo | undefined {
  if (!isRecord(candidate)) return undefined;
  const usage = candidate.usageMetadata;
  if (!isRecord(usage)) return undefined;
  const promptTokens =
    typeof usage.promptTokenCount === 'number' ? usage.promptTokenCount : 0;
  const completionTokens =
    typeof usage.candidatesTokenCount === 'number'
      ? usage.candidatesTokenCount
      : 0;
  const reasoningTokens =
    typeof usage.thoughtsTokenCount === 'number'
      ? usage.thoughtsTokenCount
      : 0;
  const cachedTokens =
    typeof usage.cachedContentTokenCount === 'number'
      ? usage.cachedContentTokenCount
      : 0;
  const totalTokens =
    typeof usage.totalTokenCount === 'number'
      ? usage.totalTokenCount
      : promptTokens + completionTokens + reasoningTokens;
  return {
    promptTokens,
    completionTokens,
    reasoningTokens,
    cachedTokens,
    totalTokens,
  };
}

function mapFinishReason(
  reason: unknown,
  hasToolCalls: boolean,
): CanonicalFinishReason {
  if (reason === 'MAX_TOKENS') return 'max_tokens';
  if (reason === 'SAFETY') return 'safety';
  if (reason === 'RECITATION') return 'refusal';
  if (hasToolCalls) return 'tool_calls';
  return 'stop';
}

export async function* generateAntigravity(
  options: NormalizedGenerateChatOptions,
  token: string,
  model: string,
): AsyncIterableIterator<IContent> {
  if (!token.trim())
    throw new Error('Antigravity requires a user access token');
  const { invocation } = options;
  invocation.signal?.throwIfAborted();
  const invocationFetch = invocation.fetch;
  const dumpMode = invocation.ephemerals.dumpcontext as
    | 'now'
    | 'status'
    | 'on'
    | 'error'
    | 'off'
    | undefined;
  const shouldDumpSuccess = shouldDumpSDKContext(dumpMode, false);
  const shouldDumpError = shouldDumpSDKContext(dumpMode, true);
  const project = await ensureProject(
    token,
    invocationFetch,
    invocation.signal,
  );
  const reasoning = extractReasoningConfig(options);
  // The model id carries the served thinking level; a bare id gets the
  // default high effort. An explicit reasoning effort still wins.
  const thinkingLevel =
    mapReasoningEffortToThinkingLevel(reasoning.effort) ??
    (model === 'gemini-4-neon-high' ? 'HIGH' : undefined);
  const tools = buildGeminiTools(options.tools);
  const limits = parseOutputLimits(invocation.ephemerals);
  // The catalog only serves effort-suffixed ids; the bare default maps to high.
  const wireModel =
    model === 'gemini-4-neon' ? 'gemini-4-neon-high' : model;
  const contents = prepareContentsWithSignatures(
    convertToGeminiContents(options.contents, wireModel, limits),
    reasoning.stripFromContext,
  );
  const generationConfig: Record<string, unknown> = {};
  if (typeof invocation.modelParams.temperature === 'number') {
    generationConfig.temperature = invocation.modelParams.temperature;
  }
  if (typeof invocation.modelParams.maxOutputTokens === 'number') {
    generationConfig.maxOutputTokens = invocation.modelParams.maxOutputTokens;
  }
  if (thinkingLevel) {
    // includeThoughts is what makes the endpoint stream thought parts at all;
    // without it every reply is signature-only and no thinking ever renders.
    generationConfig.thinkingConfig = { thinkingLevel, includeThoughts: true };
  }
  const request: Record<string, unknown> = {
    contents,
    generationConfig,
    ...(tools.geminiTools ? { tools: tools.geminiTools } : {}),
  };
  if (options.systemInstruction) {
    request.systemInstruction = {
      parts: [{ text: options.systemInstruction }],
    };
  }
  const baseEnvelope: Record<string, unknown> = {
    model: wireModel,
    userAgent: 'antigravity',
    requestType: 'agent',
    project,
    request,
  };
  const dumpEndpoint = '/v1internal:streamGenerateContent?alt=sse';
  const dumpRequestHeaders: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': USER_AGENT,
  };
  let requestDumpBaseId: string | undefined;
  if (shouldDumpSuccess) {
    const requestDump = await bestEffortDump(
      'request',
      'google-antigravity',
      () =>
        dumpSDKRequestContext(
          'google-antigravity',
          dumpEndpoint,
          JSON.parse(JSON.stringify(baseEnvelope)),
          ENDPOINTS[0],
          { headers: dumpRequestHeaders, transport: { type: 'http' } },
        ),
    );
    requestDumpBaseId = requestDump?.baseId;
  }

  let response: Response | undefined;
  let lastStatus = 0;
  for (let endpointIndex = 0; endpointIndex < ENDPOINTS.length; endpointIndex++) {
    const endpoint = ENDPOINTS[endpointIndex];
    lastStatus = 0;
    for (let attempt = 1; attempt <= STREAM_ATTEMPTS; attempt++) {
      invocation.signal?.throwIfAborted();
      const candidate = await invocationFetch(
        `${endpoint}/v1internal:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          redirect: 'error',
          signal: invocation.signal,
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'user-agent': USER_AGENT,
          },
          body: JSON.stringify({
            ...baseEnvelope,
            requestId: `agent-${crypto.randomUUID()}`,
          }),
        },
      );
      if (candidate.ok) {
        response = candidate;
        break;
      }
      lastStatus = candidate.status;
      await candidate.body?.cancel().catch(() => undefined);
      // Only 404 is a known transient upstream failure: retry on this host,
      // then fall through to the next host. Every other failure (401, 403,
      // quota, validation) fails immediately without further attempts.
      if (lastStatus !== 404) break;
      if (attempt === STREAM_ATTEMPTS) break;
      await sleep(500 * attempt, invocation.signal);
    }
    if (response || lastStatus !== 404) break;
  }
  if (!response) {
    if (shouldDumpError) {
      await bestEffortDump(
        'error',
        'google-antigravity',
        () =>
          dumpSDKRequestContext(
            'google-antigravity',
            dumpEndpoint,
            JSON.parse(JSON.stringify(baseEnvelope)),
            ENDPOINTS[0],
            { headers: dumpRequestHeaders, transport: { type: 'http' } },
          ).then(async (requestDump) =>
            dumpSDKResponseContext(
              requestDump.baseId,
              'google-antigravity',
              { error: `Antigravity: inference failed (${lastStatus})` },
              true,
            ),
          ),
      );
    }
    throw new Error(`Antigravity: inference failed (${lastStatus})`);
  }
  if (!response.body) {
    if (shouldDumpError) {
      await bestEffortDump(
        'error',
        'google-antigravity',
        () =>
          dumpSDKRequestContext(
            'google-antigravity',
            dumpEndpoint,
            JSON.parse(JSON.stringify(baseEnvelope)),
            ENDPOINTS[0],
            { headers: dumpRequestHeaders, transport: { type: 'http' } },
          ).then(async (requestDump) =>
            dumpSDKResponseContext(
              requestDump.baseId,
              'google-antigravity',
              { error: 'Antigravity: empty response body' },
              true,
            ),
          ),
      );
    }
    throw new Error('Antigravity: empty response body');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const thought = createThoughtAccumulator();
  const toolCalls: Array<{ id: string; name: string; parameters: unknown }> =
    [];
  const dumpedChunks: unknown[] = [];
  const dumpChunks = shouldDumpSuccess && requestDumpBaseId !== undefined;
  let finishReason: CanonicalFinishReason | undefined;
  let usage: UsageInfo | undefined;
  try {
    while (true) {
      invocation.signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === '' || trimmed === '[DONE]') continue;
        if (!trimmed.startsWith('data:')) continue;
        const json = trimmed.slice(5).trim();
        if (!json.startsWith('{')) continue;
        let chunk: unknown;
        try {
          chunk = JSON.parse(json);
        } catch {
          continue;
        }
        if (dumpChunks) {
          dumpedChunks.push(chunk);
        }
        if (!isRecord(chunk)) continue;
        const inlineError = chunk.error;
        if (isRecord(inlineError)) {
          const message =
            typeof inlineError.message === 'string' &&
            inlineError.message !== ''
              ? inlineError.message
              : 'stream error';
          throw new Error(`Antigravity: ${message}`);
        }
        const resp = chunk.response;
        if (!isRecord(resp)) continue;
        const candidates = resp.candidates;
        if (Array.isArray(candidates)) {
          for (const candidate of candidates) {
            if (!isRecord(candidate)) continue;
            const content = candidate.content;
            if (isRecord(content) && Array.isArray(content.parts)) {
              for (const part of content.parts) {
                if (isEmptyPart(part)) continue;
                const signature = extractThoughtSignature(part);
                const text = extractText(part);
                if (isThought(part)) {
                  // A thought cannot interleave with visible text inside one
                  // block; any prior lifecycle was closed by its non-thought
                  // part. Extend (or open) the current thought stream.
                  thought.openLifecycle();
                  if (text) thought.thoughts.push(text);
                  if (signature !== undefined) thought.signature = signature;
                  const delta = thought.snapshot('delta');
                  if (delta) yield delta;
                } else {
                  // Any non-thought part completes the open thought lifecycle.
                  const complete = thought.snapshot('complete');
                  if (complete) yield complete;
                  thought.close();
                  if (text) {
                    yield { speaker: 'ai', blocks: [{ type: 'text', text }] };
                  }
                }
                const call = extractFunctionCall(part);
                if (call) {
                  toolCalls.push({
                    id: call.id,
                    name: call.name,
                    parameters: call.args,
                  });
                }
              }
            }
            const reason = candidate.finishReason;
            if (typeof reason === 'string' && reason !== '') {
              finishReason = mapFinishReason(reason, toolCalls.length > 0);
            }
          }
        }
        const chunkUsage = extractUsage(resp);
        if (chunkUsage) usage = chunkUsage;
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (dumpChunks) {
    await bestEffortDump(
      'response',
      'google-antigravity',
      () =>
        dumpSDKResponseContext(
          requestDumpBaseId,
          'google-antigravity',
          { streaming: true, chunks: dumpedChunks, completed: true },
          false,
        ),
    );
  }
  if (toolCalls.length > 0) {
    yield {
      speaker: 'ai',
      blocks: toolCalls.map((call) => ({
        type: 'tool_call' as const,
        id: call.id,
        name: call.name,
        parameters: call.parameters,
      })),
    };
    if (!finishReason) finishReason = 'tool_calls';
  }
  // A stream that ends mid-thought closes its final lifecycle as complete.
  const trailing = thought.snapshot('complete');
  if (trailing) yield trailing;
  yield {
    speaker: 'ai',
    blocks: [],
    metadata: {
      finishReason: finishReason ?? 'stop',
      usage: usage
        ? {
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            reasoningTokens: usage.reasoningTokens,
            cachedTokens: usage.cachedTokens,
            totalTokens: usage.totalTokens,
          }
        : undefined,
    },
  };
}