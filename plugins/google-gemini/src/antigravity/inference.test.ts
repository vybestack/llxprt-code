/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeInvocationContext } from '@vybestack/llxprt-code-core/runtime/RuntimeInvocationContext.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import type { NormalizedGenerateChatOptions } from '@vybestack/llxprt-code-providers/BaseProvider.js';
import { SYNTHETIC_THOUGHT_SIGNATURE } from '../gemini/thoughtSignatures.js';
import { generateAntigravity } from './inference.js';

const human: IContent = {
  speaker: 'human',
  blocks: [{ type: 'text', text: 'Inspect it' }],
};

const modelToolCall: IContent = {
  speaker: 'ai',
  blocks: [
    {
      type: 'tool_call',
      id: 'call_9',
      name: 'read_file',
      parameters: { path: 'README' },
    },
  ],
};

function optionsFor(
  fetchImpl: (url: string, init: RequestInit | undefined) => Promise<Response>,
  model = 'gemini-4-neon-high',
  ephemeralsSnapshot: Record<string, unknown> = {},
): NormalizedGenerateChatOptions {
  return {
    contents: [human, modelToolCall],
    metadata: {},
    systemInstruction: 'Agent prompt',
    resolved: {
      model,
      baseURL: 'https://invalid.example/',
      authToken: 'unrelated',
    },
    invocation: createRuntimeInvocationContext({
      providerName: 'google-antigravity',
      runtimeId: 'test',
      ephemeralsSnapshot,
      fetch: async (url, init) =>
        fetchImpl(
          typeof url === 'string'
            ? url
            : url instanceof URL
              ? url.href
              : url.url,
          init,
        ),
    }),
  };
}

function sse(...events: unknown[]): Response {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function project(): Response {
  return Response.json({ cloudaicompanionProject: 'test-project' });
}

const done = {
  response: {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ text: 'Hello' }],
        },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 4,
      totalTokenCount: 14,
    },
  },
};

async function collect(
  options: NormalizedGenerateChatOptions,
  token = 'user',
  model = 'gemini-4-neon-high',
): Promise<IContent[]> {
  const chunks: IContent[] = [];
  for await (const chunk of generateAntigravity(options, token, model))
    chunks.push(chunk);
  return chunks;
}

describe('antigravity inference', () => {
  it('discovers project, maps the bare default id, and streams text with usage', async () => {
    const requests: string[] = [];
    const options = optionsFor(async (url) => {
      requests.push(url);
      if (url.includes('loadCodeAssist')) return project();
      return sse(done);
    });
    const chunks = await collect(options);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain('loadCodeAssist');
    expect(requests[1]).toContain('streamGenerateContent');
    expect(chunks).toMatchObject([
      { speaker: 'ai', blocks: [{ type: 'text', text: 'Hello' }] },
      {
        blocks: [],
        metadata: {
          finishReason: 'stop',
          usage: {
            promptTokens: 10,
            completionTokens: 4,
            totalTokens: 14,
          },
        },
      },
    ]);
  });

  it('sends the suffixed model id on the wire', async () => {
    const bodies: string[] = [];
    const options = optionsFor(async (url, init) => {
      if (url.includes('loadCodeAssist')) return project();
      bodies.push(String(init?.body));
      return sse(done);
    });
    await collect(options);
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]).model).toBe('gemini-4-neon-high');
  });

  it('maps the bare default model id to the high effort variant on the wire', async () => {
    const bodies: string[] = [];
    const options = optionsFor(async (url, init) => {
      if (url.includes('loadCodeAssist')) return project();
      bodies.push(String(init?.body));
      return sse(done);
    }, 'gemini-4-neon');
    await collect(options, 'user', 'gemini-4-neon');
    expect(JSON.parse(bodies[0]).model).toBe('gemini-4-neon-high');
  });

  it('stamps a synthetic thought signature on replayed function calls', async () => {
    const bodies: string[] = [];
    const options = optionsFor(async (url, init) => {
      if (url.includes('loadCodeAssist')) return project();
      bodies.push(String(init?.body));
      return sse(done);
    });
    await collect(options);
    const contents = JSON.parse(bodies[0]).request.contents;
    const callPart = contents
      .flatMap((content: { parts: unknown[] }) => content.parts)
      .find((part: { functionCall?: unknown }) => part.functionCall);
    expect(callPart.thoughtSignature).toBe(SYNTHETIC_THOUGHT_SIGNATURE);
  });

  it('refuses empty credentials before transport', async () => {
    let calls = 0;
    const options = optionsFor(async () => {
      calls++;
      return sse(done);
    });
    await expect(collect(options, ' ')).rejects.toThrow(/token/i);
    expect(calls).toBe(0);
  });

  it('maps tool calls from functionCall parts and reports tool_calls finish', async () => {
    const toolEvent = {
      response: {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'call_1',
                    name: 'read_file',
                    args: { path: 'README' },
                  },
                },
              ],
            },
            finishReason: 'STOP',
          },
        ],
      },
    };
    const options = optionsFor(async (url) =>
      url.includes('loadCodeAssist') ? project() : sse(toolEvent),
    );
    const chunks = await collect(options);
    expect(chunks).toMatchObject([
      {
        blocks: [
          {
            type: 'tool_call',
            id: 'call_1',
            name: 'read_file',
            parameters: { path: 'README' },
          },
        ],
      },
      { metadata: { finishReason: 'tool_calls' } },
    ]);
  });

  it('maps MAX_TOKENS to max_tokens', async () => {
    const truncated = {
      response: {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'Par' }] },
            finishReason: 'MAX_TOKENS',
          },
        ],
      },
    };
    const options = optionsFor(async (url) =>
      url.includes('loadCodeAssist') ? project() : sse(truncated),
    );
    const chunks = await collect(options);
    expect(chunks[chunks.length - 1]).toMatchObject({
      metadata: { finishReason: 'max_tokens' },
    });
  });

  it('yields thinking parts with their signatures', async () => {
    const thought = {
      response: {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  text: 'Reasoning about it',
                  thought: true,
                  thoughtSignature: 'sig-1',
                },
              ],
            },
          },
          {
            content: { role: 'model', parts: [{ text: 'Answer' }] },
            finishReason: 'STOP',
          },
        ],
      },
    };
    const options = optionsFor(async (url) =>
      url.includes('loadCodeAssist') ? project() : sse(thought),
    );
    const chunks = await collect(options);
    expect(chunks).toMatchObject([
      {
        blocks: [
          {
            type: 'thinking',
            thought: 'Reasoning about it',
            streamId: 'antigravity-thought-1',
            streamStatus: 'delta',
            signature: 'sig-1',
          },
        ],
      },
      {
        blocks: [
          {
            type: 'thinking',
            thought: 'Reasoning about it',
            streamId: 'antigravity-thought-1',
            streamStatus: 'complete',
          },
        ],
      },
      { blocks: [{ type: 'text', text: 'Answer' }] },
      { metadata: { finishReason: 'stop' } },
    ]);
  });

  it('merges incremental thought deltas under one stream id', async () => {
    const deltas = {
      response: {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: 'First ', thought: true },
                { text: 'second', thought: true, thoughtSignature: 'sig-9' },
              ],
            },
          },
          {
            content: { role: 'model', parts: [{ text: 'Done.' }] },
            finishReason: 'STOP',
          },
        ],
      },
    };
    const options = optionsFor(async (url) =>
      url.includes('loadCodeAssist') ? project() : sse(deltas),
    );
    const chunks = await collect(options);
    const thinking = chunks.flatMap((chunk) =>
      chunk.blocks.filter((block) => block.type === 'thinking'),
    );
    expect(thinking).toMatchObject([
      {
        thought: 'First ',
        streamId: 'antigravity-thought-1',
        streamStatus: 'delta',
      },
      {
        thought: 'First second',
        streamId: 'antigravity-thought-1',
        streamStatus: 'delta',
        signature: 'sig-9',
      },
      {
        thought: 'First second',
        streamId: 'antigravity-thought-1',
        streamStatus: 'complete',
      },
    ]);
  });

  it('opens a new thought lifecycle after visible text', async () => {
    const interleaved = {
      response: {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: 'think1', thought: true },
                { text: 'visible' },
                { text: 'think2', thought: true },
              ],
            },
          },
        ],
      },
    };
    const options = optionsFor(async (url) =>
      url.includes('loadCodeAssist') ? project() : sse(interleaved),
    );
    const chunks = await collect(options);
    expect(chunks).toMatchObject([
      {
        blocks: [
          {
            type: 'thinking',
            streamId: 'antigravity-thought-1',
            streamStatus: 'delta',
          },
        ],
      },
      {
        blocks: [
          { type: 'thinking', thought: 'think1', streamStatus: 'complete' },
        ],
      },
      { blocks: [{ type: 'text', text: 'visible' }] },
      {
        blocks: [
          {
            type: 'thinking',
            streamId: 'antigravity-thought-2',
            streamStatus: 'delta',
          },
        ],
      },
      {
        blocks: [
          { type: 'thinking', thought: 'think2', streamStatus: 'complete' },
        ],
      },
      { metadata: { finishReason: 'stop' } },
    ]);
  });

  it('requests thought summaries on the wire', async () => {
    const bodies: string[] = [];
    const options = optionsFor(async (url, init) => {
      if (url.includes('loadCodeAssist')) return project();
      bodies.push(String(init?.body));
      return sse(done);
    });
    await collect(options);
    expect(
      JSON.parse(bodies[0]).request.generationConfig.thinkingConfig,
    ).toEqual({
      thinkingLevel: 'HIGH',
      includeThoughts: true,
    });
  });

  it('retries a transient 404 with a fresh request id and succeeds', async () => {
    let attempts = 0;
    const ids = new Set<string>();
    const options = optionsFor(async (url, init) => {
      if (url.includes('loadCodeAssist')) return project();
      attempts++;
      ids.add(String(JSON.parse(String(init?.body)).requestId));
      if (attempts === 1)
        return new Response(null, { status: 404, statusText: 'Not Found' });
      return sse(done);
    });
    const chunks = await collect(options);
    expect(attempts).toBe(2);
    expect(ids.size).toBe(2);
    expect(chunks[0]).toMatchObject({
      blocks: [{ type: 'text', text: 'Hello' }],
    });
  });

  it('surfaces a persistent 404 after bounded retries on every host', async () => {
    let attempts = 0;
    const options = optionsFor(async (url) => {
      if (url.includes('loadCodeAssist')) return project();
      attempts++;
      return new Response(null, { status: 404, statusText: 'Not Found' });
    });
    await expect(collect(options)).rejects.toThrow(/404/);
    // 3 bounded attempts on the daily host, then the production host.
    expect(attempts).toBe(6);
  });

  it('fails fast on 403 without falling back to another host', async () => {
    const hosts: string[] = [];
    let streamCalls = 0;
    const options = optionsFor(async (url) => {
      if (url.includes('loadCodeAssist')) return project();
      streamCalls++;
      hosts.push(new URL(url).host);
      return new Response(null, { status: 403, statusText: 'Forbidden' });
    });
    await expect(collect(options)).rejects.toThrow(/403/);
    expect(hosts).toEqual(['daily-cloudcode-pa.googleapis.com']);
    expect(streamCalls).toBe(1);
  });

  it('surfaces a 401 without retrying', async () => {
    let attempts = 0;
    const options = optionsFor(async (url) => {
      if (url.includes('loadCodeAssist')) return project();
      attempts++;
      return new Response(null, { status: 401, statusText: 'Unauthorized' });
    });
    await expect(collect(options)).rejects.toThrow(/401/);
    expect(attempts).toBe(1);
  });

  it('surfaces in-band RPC errors in the SSE stream', async () => {
    const options = optionsFor(async (url) =>
      url.includes('loadCodeAssist')
        ? project()
        : sse({ error: { code: 400, message: 'bad envelope' } }),
    );
    await expect(collect(options)).rejects.toThrow(/bad envelope/);
  });

  it('writes linked request and response dumps when dumpcontext is on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'antigravity-dump-'));
    process.env.LLXPRT_CACHE_HOME = dir;
    try {
      const options = optionsFor(
        async (url) => {
          if (url.includes('loadCodeAssist')) return project();
          return sse(done);
        },
        'gemini-4-neon-high',
        { dumpcontext: 'on' },
      );
      await collect(options);
      const files = readdirSync(join(dir, 'dumps'));
      const requestFiles = files.filter((name) =>
        name.endsWith('-request.json'),
      );
      const responseFiles = files.filter((name) =>
        name.endsWith('-response.json'),
      );
      expect(requestFiles).toHaveLength(1);
      expect(responseFiles).toHaveLength(1);
      const request = JSON.parse(
        readFileSync(join(dir, 'dumps', requestFiles[0]!), 'utf8'),
      );
      expect(request.provider).toBe('google-antigravity');
      expect(request.request.url).toContain('streamGenerateContent');
      expect(request.request.method).toBe('POST');
      // The bearer token must never reach a dump file.
      expect(JSON.stringify(request.request.headers)).not.toContain('Bearer');
      const response = JSON.parse(
        readFileSync(join(dir, 'dumps', responseFiles[0]!), 'utf8'),
      );
      expect(response.response.body.streaming).toBe(true);
      expect(response.response.body.completed).toBe(true);
      expect(response.response.body.chunks).toHaveLength(1);
    } finally {
      delete process.env.LLXPRT_CACHE_HOME;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('avoids starting an aborted operation', async () => {
    let calls = 0;
    const options = optionsFor(async () => {
      calls++;
      return sse(done);
    });
    const aborted = createRuntimeInvocationContext({
      providerName: 'google-antigravity',
      runtimeId: 'test',
      signal: AbortSignal.abort(),
      ephemeralsSnapshot: {},
      fetch: async () => {
        calls++;
        return sse(done);
      },
    });
    await expect(collect({ ...options, invocation: aborted })).rejects.toThrow(
      /abort/i,
    );
    expect(calls).toBe(0);
  });
});
