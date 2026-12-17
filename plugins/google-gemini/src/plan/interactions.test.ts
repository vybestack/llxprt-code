/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'bun:test';
import { createRuntimeInvocationContext } from '@vybestack/llxprt-code-core/runtime/RuntimeInvocationContext.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import type { NormalizedGenerateChatOptions } from '@vybestack/llxprt-code-providers/BaseProvider.js';
import { generatePlan } from './interactions.js';

const human: IContent = {
  speaker: 'human',
  blocks: [{ type: 'text', text: 'Inspect it' }],
};
function fixture(
  response: Response,
  signal?: AbortSignal,
  ephemeralsSnapshot: Record<string, unknown> = {},
): { options: NormalizedGenerateChatOptions; requests: Request[] } {
  const requests: Request[] = [];
  return {
    requests,
    options: {
      contents: [human],
      metadata: {},
      systemInstruction: 'Agent prompt',
      resolved: {
        model: 'gemini-4-neon',
        baseURL: 'https://invalid.example/',
        authToken: 'unrelated',
      },
      invocation: createRuntimeInvocationContext({
        providerName: 'gemini',
        runtimeId: 'test',
        signal,
        ephemeralsSnapshot,
        configuredHeaders: {
          'x-goog-api-key': 'ignored',
          authorization: 'ignored',
          'x-custom': 'ignored',
        },
        fetch: async (url, init) => {
          requests.push(new Request(url, init));
          return response;
        },
      }),
    },
  };
}
function sse(...events: unknown[]): Response {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
const done = {
  event_type: 'interaction.completed',
  interaction: {
    status: 'completed',
    usage: {
      total_input_tokens: 10,
      total_cached_tokens: 3,
      total_output_tokens: 4,
      total_thought_tokens: 2,
      total_tokens: 16,
    },
  },
};
async function collect(
  options: NormalizedGenerateChatOptions,
  token = 'user',
): Promise<IContent[]> {
  const chunks: IContent[] = [];
  for await (const chunk of generatePlan(options, token)) chunks.push(chunk);
  return chunks;
}
describe('plan interactions', () => {
  it('sends only a stateless quota POST with the supplied user credential and agent prompt', async () => {
    const { options, requests } = fixture(sse(done));
    await collect(options);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota',
    );
    expect(request.method).toBe('POST');
    expect(request.redirect).toBe('error');
    expect(Object.fromEntries(request.headers)).toEqual({
      authorization: 'Bearer user',
      'user-agent': 'llxprt-code/0.12.0',
      'content-type': 'application/json',
      accept: 'text/event-stream',
    });
    expect(await request.json()).toMatchObject({
      model: 'gemini-4-neon',
      store: false,
      stream: true,
      system_instruction: 'Agent prompt',
      input: [
        { type: 'user_input', content: [{ type: 'text', text: 'Inspect it' }] },
      ],
    });
  });
  it('streams text and reports usage once including thoughts and cache', async () => {
    const { options } = fixture(
      sse(
        { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
        ...['Hi', '!'].map((text) => ({
          event_type: 'step.delta',
          index: 0,
          delta: { type: 'text', text },
        })),
        { event_type: 'step.stop', index: 0 },
        done,
      ),
    );
    expect(await collect(options)).toMatchObject([
      { speaker: 'ai', blocks: [{ type: 'text', text: 'Hi' }] },
      { speaker: 'ai', blocks: [{ type: 'text', text: '!' }] },
      {
        blocks: [],
        metadata: {
          finishReason: 'stop',
          rawStopReason: 'completed',
          usage: {
            promptTokens: 10,
            completionTokens: 6,
            reasoningTokens: 2,
            cachedTokens: 3,
            totalTokens: 16,
          },
        },
      },
    ]);
  });
  it('refuses empty credentials before transport', async () => {
    const { options, requests } = fixture(sse(done));
    await expect(collect(options, ' ')).rejects.toThrow(/token/i);
    expect(requests).toHaveLength(0);
  });
});
const toolEvents = [
  { event_type: 'step.start', index: 0, step: { type: 'thought' } },
  {
    event_type: 'step.delta',
    index: 0,
    delta: {
      type: 'thought_summary',
      content: { type: 'text', text: 'Look first' },
    },
  },
  {
    event_type: 'step.delta',
    index: 0,
    delta: { type: 'thought_signature', signature: 'signed' },
  },
  { event_type: 'step.stop', index: 0 },
  {
    event_type: 'step.start',
    index: 1,
    step: {
      type: 'function_call',
      name: 'read_file',
      id: 'r1',
      signature: 'call-sig',
    },
  },
  ...['{"path":', '"README"}'].map((slice) => ({
    event_type: 'step.delta',
    index: 1,
    delta: { type: 'arguments_delta', arguments: slice },
  })),
  { event_type: 'step.stop', index: 1 },
  done,
];
it('round trips signed thoughts, fragmented function inputs and corresponding results', async () => {
  const chunks = await collect(fixture(sse(...toolEvents)).options);
  expect(chunks).toMatchObject([
    {
      blocks: [
        { type: 'thinking', thought: 'Look first', signature: 'signed' },
      ],
    },
    {
      blocks: [
        {
          type: 'tool_call',
          id: 'r1',
          name: 'read_file',
          parameters: { path: 'README' },
        },
      ],
    },
    { metadata: { finishReason: 'tool_calls' } },
  ]);
  const { options, requests } = fixture(sse(done), undefined, {
    'reasoning.stripFromContext': 'none',
    'reasoning.effort': 'high',
  });
  await collect({
    ...options,
    tools: [
      {
        name: 'read_file',
        parametersJsonSchema: {
          type: 'OBJECT',
          properties: { path: { type: 'STRING' } },
        },
      },
    ],
    contents: [
      human,
      ...chunks,
      {
        speaker: 'tool',
        blocks: [
          {
            type: 'tool_response',
            callId: 'r1',
            toolName: 'read_file',
            result: 'File contents',
          },
          {
            type: 'tool_response',
            callId: 'r2',
            toolName: 'status',
            error: 'missing',
            result: null,
          },
        ],
      },
    ],
  });
  expect(await requests[0].json()).toMatchObject({
    generation_config: { thinking_level: 'high' },
    tools: [
      {
        type: 'function',
        name: 'read_file',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
        },
      },
    ],
    input: [
      { type: 'user_input' },
      {
        type: 'thought',
        signature: 'signed',
        summary: [{ text: 'Look first' }],
      },
      {
        type: 'function_call',
        id: 'r1',
        signature: 'call-sig',
        arguments: { path: 'README' },
      },
      {
        type: 'user_input',
        content: [
          {
            type: 'function_result',
            call_id: 'r1',
            result: expect.stringContaining('File contents'),
          },
          { type: 'function_result', call_id: 'r2', is_error: true },
        ],
      },
    ],
  });
});
it('keeps signature-only thoughts when summaries are off', async () => {
  const { options, requests } = fixture(sse(...toolEvents), undefined, {
    'reasoning.includeInResponse': false,
  });
  const [thought] = await collect(options);
  expect(thought.blocks).toMatchObject([
    { type: 'thinking', thought: '', signature: 'signed' },
  ]);
  expect(await requests[0].json()).toMatchObject({
    generation_config: { thinking_summaries: 'none' },
  });
});
it('does not expose malformed arguments to a tool', async () => {
  await expect(
    collect(
      fixture(sse(toolEvents[4], toolEvents[5], toolEvents[7], done)).options,
    ),
  ).rejects.toThrow(/arguments/i);
});
for (const [status, message] of new Map([
  [402, /entitlement/i],
  [403, /entitlement/i],
  [400, /unsupported.*gemini-4-neon/i],
  [429, /quota.*reset.*30/i],
  [307, /redirect/i],
  [401, /401/],
])) {
  it(`surfaces HTTP ${status} without fallback`, async () => {
    const { options, requests } = fixture(
      Response.json(
        { error: { message: 'not for display' } },
        { status, headers: { 'Retry-After': '30' } },
      ),
    );
    await expect(collect(options)).rejects.toThrow(message);
    expect(requests).toHaveLength(1);
  });
}
it('reports Google quota reset metadata when no retry header is present', async () => {
  const { options } = fixture(
    Response.json(
      {
        error: {
          details: [
            { metadata: { quotaResetTimeStamp: '2026-12-17T00:00:00Z' } },
          ],
        },
      },
      { status: 429 },
    ),
  );
  await expect(collect(options)).rejects.toThrow(/quota.*2026-12-17/iu);
});
it('rejects a stream error even if a completed event follows', async () => {
  await expect(
    collect(
      fixture(
        sse({ event_type: 'error', error: { message: 'capacity lost' } }, done),
      ).options,
    ),
  ).rejects.toThrow(/capacity lost/);
});
for (const status of ['failed', 'cancelled', 'in_progress', undefined]) {
  it(`rejects non-successful stream status ${status}`, async () => {
    await expect(
      collect(
        fixture(
          sse({ event_type: 'interaction.completed', interaction: { status } }),
        ).options,
      ),
    ).rejects.toThrow(/stream/i);
  });
}
it('reports token limit truncation', async () => {
  expect(
    await collect(
      fixture(
        sse({
          event_type: 'interaction.completed',
          interaction: { status: 'incomplete' },
        }),
      ).options,
    ),
  ).toMatchObject([{ metadata: { finishReason: 'max_tokens' } }]);
});
it('avoids starting an aborted operation', async () => {
  const { options, requests } = fixture(sse(done), AbortSignal.abort());
  await expect(collect(options)).rejects.toThrow(/abort/i);
  expect(requests).toHaveLength(0);
});
it('cancels a stalled stream when the caller aborts', async () => {
  const abort = new AbortController();
  let cancelled = false;
  const { options } = fixture(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"event_type":"step.start","index":0,"step":{"type":"model_output"}}\n\ndata: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"go"}}\n\n',
            ),
          );
        },
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    ),
    abort.signal,
  );
  const stream = generatePlan(options, 'user');
  await stream.next();
  const pending = stream.next();
  abort.abort();
  await expect(pending).rejects.toThrow(/abort/i);
  expect(cancelled).toBe(true);
}, 1000);
it('uses the provider total when tool usage is counted separately', async () => {
  const usage = {
    ...done.interaction.usage,
    total_tool_use_tokens: 5,
    total_tokens: 21,
  };
  const { options } = fixture(
    sse({ ...done, interaction: { ...done.interaction, usage } }),
  );
  const [terminal] = await collect(options);
  expect(terminal.metadata?.usage?.totalTokens).toBe(21);
});
it('sends the admitted generation limits without turning off stateless mode', async () => {
  const { options, requests } = fixture(sse(done), undefined, {
    'reasoning.enabled': false,
  });
  await collect({
    ...options,
    invocation: {
      ...options.invocation,
      modelParams: { maxOutputTokens: 450, temperature: 0, store: true },
    },
  });
  expect(await requests[0].json()).toMatchObject({
    store: false,
    generation_config: {
      max_output_tokens: 450,
      temperature: 0,
      thinking_summaries: 'none',
    },
  });
});
it('preserves media provided alongside a native result', async () => {
  const { options, requests } = fixture(sse(done));
  await collect({
    ...options,
    contents: [
      human,
      {
        speaker: 'ai',
        blocks: [{ type: 'tool_call', id: 'a', name: 'photo', parameters: {} }],
      },
      {
        speaker: 'tool',
        blocks: [
          {
            type: 'tool_response',
            toolName: 'photo',
            callId: 'a',
            result: 'frame',
          },
          {
            type: 'media',
            data: 'AQID',
            mimeType: 'image/png',
            encoding: 'base64',
          },
        ],
      },
    ],
  });
  expect(await requests[0].json()).toMatchObject({
    input: [
      { type: 'user_input' },
      { type: 'function_call', name: 'photo' },
      {
        type: 'user_input',
        content: [{ type: 'function_result', call_id: 'a' }],
      },
      {
        type: 'user_input',
        content: [{ type: 'image', data: 'AQID', mime_type: 'image/png' }],
      },
    ],
  });
});
it('treats an in-stream quota event as a quota error with reset detail', async () => {
  const { options } = fixture(
    sse({
      event_type: 'error',
      error: {
        code: '429',
        message: 'limit',
        details: [{ retryDelay: '10s' }],
      },
    }),
  );
  await expect(collect(options)).rejects.toThrow(/quota.*10s/i);
});
