/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'bun:test';
import * as dumpSDKContextModule from '../utils/dumpSDKContext.js';
import {
  executeApiRequest,
  type ApiExecutionOptions,
} from './OpenAIApiExecution.js';
import {
  createOpenAIRawPostTestAdapter,
  type RawPostTestHandler,
} from '../__tests__/rawPostTestAdapters.js';

function withRawPostAdapter<
  TClient extends {
    readonly chat: {
      readonly completions: { readonly create: RawPostTestHandler };
    };
  },
>(client: TClient) {
  return {
    ...client,
    ...createOpenAIRawPostTestAdapter(client.chat.completions.create),
  };
}

function createMockClient(response: unknown, apiKey?: string) {
  return withRawPostAdapter({
    apiKey,
    chat: {
      completions: {
        create: vi.fn().mockResolvedValue(response),
      },
    },
  });
}

function createBaseOptions(
  overrides: Partial<ApiExecutionOptions> = {},
): ApiExecutionOptions {
  return {
    client: createMockClient({ id: 'chatcmpl-test', choices: [] }),
    requestBody: {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Hello' }],
    } as unknown as Parameters<typeof executeApiRequest>[0]['requestBody'],
    abortSignal: undefined,
    mergedHeaders: undefined,
    dumpMode: 'on',
    baseURL: 'https://api.openai.com/v1',
    model: 'gpt-4o',
    detectedFormat: 'openai',
    formattedTools: undefined,
    streamingEnabled: false,
    logger: { error: vi.fn(), debug: vi.fn() } as unknown as Parameters<
      typeof executeApiRequest
    >[0]['logger'],
    getBaseURL: () => 'https://api.openai.com/v1',
    ...overrides,
  };
}

describe('OpenAI executeApiRequest separate request/response dump', () => {
  it('does not rewrite Qwen-named tool errors when OpenAI format is selected', async () => {
    const originalMessage = 'Tool is not present in the tools list';
    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockRejectedValue(new Error(originalMessage)),
        },
      },
    });
    const options = createBaseOptions({
      client,
      model: 'Qwen3-32B',
      detectedFormat: 'openai',
      dumpMode: 'off',
    });

    await expect(executeApiRequest(options)).rejects.toThrow(originalMessage);
  });

  it('rewrites Qwen tool errors for auto-detected Qwen format off Cerebras', async () => {
    const apiError = new Error(
      '400 Tool is not present in the tools list: lookup_weather',
    );
    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockRejectedValue(apiError),
        },
      },
    });
    const options = createBaseOptions({
      client,
      model: 'qwen-3-coder-480b',
      detectedFormat: 'qwen',
      baseURL: 'https://api.openai.com/v1',
      dumpMode: 'off',
    });

    await expect(executeApiRequest(options)).rejects.toThrow(
      'Cerebras/Qwen API bug: Tool not found in list. We sent 0 tools. Known API issue.',
    );
  });
  let dumpSDKRequestContextSpy: ReturnType<typeof vi.spyOn>;
  let dumpSDKResponseContextSpy: ReturnType<typeof vi.spyOn>;
  let dumpSDKContextSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dumpSDKRequestContextSpy = vi.spyOn(
      dumpSDKContextModule,
      'dumpSDKRequestContext',
    );
    dumpSDKRequestContextSpy.mockResolvedValue({
      baseId: '20260101-120000-openai-test12',
      requestFilename: '20260101-120000-openai-test12-request.json',
      dumpDir: '/tmp/.llxprt/dumps',
    });

    dumpSDKResponseContextSpy = vi.spyOn(
      dumpSDKContextModule,
      'dumpSDKResponseContext',
    );
    dumpSDKResponseContextSpy.mockResolvedValue(
      '20260101-120000-openai-test12-response.json',
    );

    dumpSDKContextSpy = vi.spyOn(dumpSDKContextModule, 'dumpSDKContext');
    dumpSDKContextSpy.mockResolvedValue('legacy-dump.json');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should dump request before API call and response after in on mode (non-streaming)', async () => {
    const callOrder: string[] = [];

    dumpSDKRequestContextSpy.mockImplementation(async () => {
      callOrder.push('requestDump');
      return {
        baseId: '20260101-120000-openai-test12',
        requestFilename: '20260101-120000-openai-test12-request.json',
        dumpDir: '/tmp/.llxprt/dumps',
      };
    });

    dumpSDKResponseContextSpy.mockImplementation(async () => {
      callOrder.push('responseDump');
      return '20260101-120000-openai-test12-response.json';
    });

    const mockResponse = { id: 'chatcmpl-test', choices: [] };
    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockImplementation(async () => {
            callOrder.push('apiCall');
            return mockResponse;
          }),
        },
      },
    });

    const opts = createBaseOptions({ client, streamingEnabled: false });
    await executeApiRequest(opts);

    expect(callOrder).toStrictEqual(['requestDump', 'apiCall', 'responseDump']);

    expect(dumpSDKRequestContextSpy).toHaveBeenCalledOnce();
    const [reqProvider, reqEndpoint, , reqBaseURL] =
      dumpSDKRequestContextSpy.mock.calls[0];
    expect(reqProvider).toBe('openai');
    expect(reqEndpoint).toBe('/chat/completions');
    expect(reqBaseURL).toBe('https://api.openai.com/v1');

    expect(dumpSDKResponseContextSpy).toHaveBeenCalledOnce();
    const [respBaseId, respProvider, , respIsError] =
      dumpSDKResponseContextSpy.mock.calls[0];
    expect(respBaseId).toBe('20260101-120000-openai-test12');
    expect(respProvider).toBe('openai');
    expect(respIsError).toBe(false);

    expect(dumpSDKContextSpy).not.toHaveBeenCalled();
  });

  it('records non-streaming content-filter responses as refusals in on mode', async () => {
    const recordDump = vi.fn();
    const client = createMockClient({
      id: 'chatcmpl-filtered',
      choices: [{ finish_reason: 'content_filter' }],
    });

    await executeApiRequest(
      createBaseOptions({
        client,
        attemptContext: {
          promptId: 'prompt-filtered',
          attemptIndex: 0,
          runtimeId: 'runtime-filtered',
          pairedSuccess: false,
          recordDump,
        },
      }),
    );

    expect(recordDump).toHaveBeenCalledWith(
      'refusal',
      '20260101-120000-openai-test12',
    );
  });

  it('records streaming content-filter responses as refusals in on mode', async () => {
    const recordDump = vi.fn();
    const mockStream = (async function* () {
      yield {
        id: 'chatcmpl-filtered',
        choices: [{ delta: { content: 'blocked' }, finish_reason: null }],
      };
      yield {
        id: 'chatcmpl-filtered',
        choices: [{ delta: {}, finish_reason: 'content_filter' }],
      };
    })();
    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue(mockStream),
        },
      },
    });

    const result = await executeApiRequest(
      createBaseOptions({
        client,
        streamingEnabled: true,
        attemptContext: {
          promptId: 'prompt-filtered',
          attemptIndex: 0,
          runtimeId: 'runtime-filtered',
          pairedSuccess: false,
          recordDump,
        },
      }),
    );
    for await (const _chunk of result as AsyncIterable<unknown>) {
      void _chunk;
    }

    expect(recordDump).toHaveBeenCalledWith(
      'refusal',
      '20260101-120000-openai-test12',
    );
  });

  it('should wrap streaming response to capture chunks and dump after stream completes', async () => {
    const chunks = [
      { id: 'chatcmpl-test', choices: [{ delta: { content: 'Hello' } }] },
      { id: 'chatcmpl-test', choices: [{ delta: { content: ' world' } }] },
    ];

    const mockStream = (async function* () {
      for (const chunk of chunks) {
        yield chunk;
      }
    })();

    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue(mockStream),
        },
      },
    });

    const opts = createBaseOptions({ client, streamingEnabled: true });
    const result = await executeApiRequest(opts);

    // Request dump should have been called before stream creation
    expect(dumpSDKRequestContextSpy).toHaveBeenCalledOnce();

    // Response dump should NOT have been called yet - stream hasn't been consumed
    // (wrapStreamWithDump defers the response dump until after stream completes)
    expect(dumpSDKResponseContextSpy).not.toHaveBeenCalled();

    // Consume the stream
    const received: unknown[] = [];
    for await (const chunk of result as AsyncIterable<unknown>) {
      received.push(chunk);
    }

    // All chunks should pass through unchanged
    expect(received).toStrictEqual(chunks);

    expect(dumpSDKResponseContextSpy).toHaveBeenCalledTimes(1);
    expect(dumpSDKResponseContextSpy).toHaveBeenCalledWith(
      '20260101-120000-openai-test12',
      'openai',
      { streaming: true, chunks, completed: true },
      false,
    );
    expect(dumpSDKContextSpy).not.toHaveBeenCalled();
  });

  it('should pass through all chunks unchanged even when stream errors mid-iteration', async () => {
    const chunks = [
      { id: 'chatcmpl-test', choices: [{ delta: { content: 'partial' } }] },
    ];

    const mockStream = (async function* () {
      for (const chunk of chunks) {
        yield chunk;
      }
      throw new Error('Stream interrupted');
    })();

    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue(mockStream),
        },
      },
    });

    const opts = createBaseOptions({ client, streamingEnabled: true });
    const result = await executeApiRequest(opts);

    const received: unknown[] = [];
    await expect(
      (async () => {
        for await (const chunk of result as AsyncIterable<unknown>) {
          received.push(chunk);
        }
      })(),
    ).rejects.toThrow('Stream interrupted');

    // All chunks yielded before the error should pass through
    expect(received).toStrictEqual(chunks);

    expect(dumpSDKResponseContextSpy).toHaveBeenCalledTimes(1);
    expect(dumpSDKResponseContextSpy).toHaveBeenCalledWith(
      '20260101-120000-openai-test12',
      'openai',
      {
        streaming: true,
        chunks,
        error: 'Error: Stream interrupted',
        completed: false,
      },
      true,
    );
  });

  it('should not dump request or response when mode is off', async () => {
    const opts = createBaseOptions({ dumpMode: 'off' });
    await executeApiRequest(opts);

    expect(dumpSDKRequestContextSpy).not.toHaveBeenCalled();
    expect(dumpSDKResponseContextSpy).not.toHaveBeenCalled();
    expect(dumpSDKContextSpy).not.toHaveBeenCalled();
  });

  it('should write separate related request and error response dumps in error mode', async () => {
    const callOrder: string[] = [];

    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockImplementation(async () => {
            callOrder.push('apiCall');
            throw new Error('Rate limit');
          }),
        },
      },
    });

    dumpSDKRequestContextSpy.mockImplementation(async () => {
      callOrder.push('errorRequestDump');
      return {
        baseId: '20260101-120000-openai-test12',
        requestFilename: '20260101-120000-openai-test12-request.json',
        dumpDir: '/tmp',
      };
    });
    dumpSDKResponseContextSpy.mockImplementation(async () => {
      callOrder.push('errorResponseDump');
      return '20260101-120000-openai-test12-response.json';
    });

    const opts = createBaseOptions({
      client,
      dumpMode: 'error',
      streamingEnabled: false,
    });

    await expect(executeApiRequest(opts)).rejects.toThrow('Rate limit');

    expect(callOrder).toStrictEqual([
      'apiCall',
      'errorRequestDump',
      'errorResponseDump',
    ]);
    expect(dumpSDKRequestContextSpy).toHaveBeenCalledOnce();
    expect(dumpSDKResponseContextSpy).toHaveBeenCalledWith(
      '20260101-120000-openai-test12',
      'openai',
      { error: 'Rate limit' },
      true,
    );
    expect(dumpSDKContextSpy).not.toHaveBeenCalled();
  });

  it('should write linked error response dump instead of legacy dump in on mode (non-streaming)', async () => {
    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockRejectedValue(new Error('Rate limit')),
        },
      },
    });

    const opts = createBaseOptions({
      client,
      dumpMode: 'on',
      streamingEnabled: false,
    });

    await expect(executeApiRequest(opts)).rejects.toThrow('Rate limit');

    expect(dumpSDKRequestContextSpy).toHaveBeenCalledOnce();
    expect(dumpSDKResponseContextSpy).toHaveBeenCalledOnce();
    const [baseId, provider, responseBody, isError] =
      dumpSDKResponseContextSpy.mock.calls[0];
    expect(baseId).toBe('20260101-120000-openai-test12');
    expect(provider).toBe('openai');
    expect(responseBody).toStrictEqual({ error: 'Rate limit' });
    expect(isError).toBe(true);
    expect(dumpSDKContextSpy).not.toHaveBeenCalled();
  });

  it('should write linked error response dump instead of legacy dump in on mode when streaming request creation fails', async () => {
    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockRejectedValue(new Error('Stream setup failed')),
        },
      },
    });

    const opts = createBaseOptions({
      client,
      dumpMode: 'on',
      streamingEnabled: true,
    });

    await expect(executeApiRequest(opts)).rejects.toThrow(
      'Stream setup failed',
    );

    expect(dumpSDKRequestContextSpy).toHaveBeenCalledOnce();
    expect(dumpSDKResponseContextSpy).toHaveBeenCalledOnce();
    const [baseId, provider, responseBody, isError] =
      dumpSDKResponseContextSpy.mock.calls[0];
    expect(baseId).toBe('20260101-120000-openai-test12');
    expect(provider).toBe('openai');
    expect(responseBody).toStrictEqual({ error: 'Stream setup failed' });
    expect(isError).toBe(true);
    expect(dumpSDKContextSpy).not.toHaveBeenCalled();
  });

  it('should use request-scoped baseURL for streaming Cerebras/Qwen tool error handling', async () => {
    const apiError = new Error(
      '400 Tool is not present in the tools list: lookup_weather',
    );
    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockRejectedValue(apiError),
        },
      },
    });

    const opts = createBaseOptions({
      client,
      dumpMode: 'error',
      baseURL: 'https://api.cerebras.ai/v1',
      getBaseURL: () => 'https://api.openai.com/v1',
      model: 'gpt-4o',
      formattedTools: [
        {
          type: 'function',
          function: {
            name: 'lookup_weather',
            description: 'Look up the weather',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      streamingEnabled: true,
    });

    await expect(executeApiRequest(opts)).rejects.toThrow(
      'Cerebras/Qwen API bug: Tool not found in list. We sent 1 tools. Known API issue.',
    );

    expect(dumpSDKRequestContextSpy).toHaveBeenCalledTimes(1);
    expect(dumpSDKRequestContextSpy).toHaveBeenCalledWith(
      'openai',
      '/chat/completions',
      opts.requestBody,
      'https://api.cerebras.ai/v1',
      { headers: undefined, transport: { type: 'http' } },
    );
    expect(dumpSDKResponseContextSpy).toHaveBeenCalledOnce();
  });

  it('should write separate error dumps before throwing enhanced Cerebras/Qwen tool errors', async () => {
    const apiError = new Error(
      '400 Tool is not present in the tools list: lookup_weather',
    );
    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockRejectedValue(apiError),
        },
      },
    });

    const opts = createBaseOptions({
      client,
      dumpMode: 'error',
      baseURL: 'https://api.cerebras.ai/v1',
      getBaseURL: () => 'https://api.cerebras.ai/v1',
      model: 'qwen-3-coder-480b',
      formattedTools: [
        {
          type: 'function',
          function: {
            name: 'lookup_weather',
            description: 'Look up the weather',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      streamingEnabled: false,
    });

    await expect(executeApiRequest(opts)).rejects.toThrow(
      'Cerebras/Qwen API bug: Tool not found in list. We sent 1 tools. Known API issue.',
    );

    expect(dumpSDKRequestContextSpy).toHaveBeenCalledTimes(1);
    expect(dumpSDKRequestContextSpy).toHaveBeenCalledWith(
      'openai',
      '/chat/completions',
      opts.requestBody,
      'https://api.cerebras.ai/v1',
      { headers: undefined, transport: { type: 'http' } },
    );
    expect(dumpSDKResponseContextSpy).toHaveBeenCalledTimes(1);
    expect(dumpSDKResponseContextSpy).toHaveBeenCalledWith(
      '20260101-120000-openai-test12',
      'openai',
      { error: '400 Tool is not present in the tools list: lookup_weather' },
      true,
    );
    expect(dumpSDKContextSpy).not.toHaveBeenCalled();
  });

  it('should use request-scoped baseURL for non-streaming Cerebras/Qwen tool error handling', async () => {
    const apiError = new Error(
      '400 Tool is not present in the tools list: lookup_weather',
    );
    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockRejectedValue(apiError),
        },
      },
    });

    const opts = createBaseOptions({
      client,
      dumpMode: 'error',
      baseURL: 'https://api.cerebras.ai/v1',
      getBaseURL: () => 'https://api.openai.com/v1',
      model: 'gpt-4o',
      formattedTools: [
        {
          type: 'function',
          function: {
            name: 'lookup_weather',
            description: 'Look up the weather',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      streamingEnabled: false,
    });

    await expect(executeApiRequest(opts)).rejects.toThrow(
      'Cerebras/Qwen API bug: Tool not found in list. We sent 1 tools. Known API issue.',
    );

    expect(dumpSDKRequestContextSpy).toHaveBeenCalledTimes(1);
    expect(dumpSDKRequestContextSpy).toHaveBeenCalledWith(
      'openai',
      '/chat/completions',
      opts.requestBody,
      'https://api.cerebras.ai/v1',
      { headers: undefined, transport: { type: 'http' } },
    );
    expect(dumpSDKResponseContextSpy).toHaveBeenCalledOnce();
  });

  it('should send API request when request dump fails', async () => {
    const create = vi
      .fn()
      .mockResolvedValue({ id: 'chatcmpl-test', choices: [] });
    const client = withRawPostAdapter({
      chat: { completions: { create } },
    });
    dumpSDKRequestContextSpy.mockRejectedValueOnce(new Error('disk full'));

    const opts = createBaseOptions({ client, dumpMode: 'on' });

    await expect(executeApiRequest(opts)).resolves.toStrictEqual({
      id: 'chatcmpl-test',
      choices: [],
    });

    expect(create).toHaveBeenCalledOnce();
    expect(dumpSDKResponseContextSpy).not.toHaveBeenCalled();
    expect(opts.logger.debug).toHaveBeenCalled();
  });

  it('should dump streaming iteration errors in error mode after passing through chunks', async () => {
    const chunks = [
      { id: 'chatcmpl-test', choices: [{ delta: { content: 'partial' } }] },
    ];
    const mockStream = (async function* () {
      yield chunks[0];
      throw new Error('Stream iteration failed');
    })();
    const client = withRawPostAdapter({
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue(mockStream),
        },
      },
    });
    const opts = createBaseOptions({
      client,
      dumpMode: 'error',
      streamingEnabled: true,
    });

    const result = await executeApiRequest(opts);
    const received: unknown[] = [];
    await expect(
      (async () => {
        for await (const chunk of result as AsyncIterable<unknown>) {
          received.push(chunk);
        }
      })(),
    ).rejects.toThrow('Stream iteration failed');

    expect(received).toStrictEqual(chunks);
    expect(dumpSDKRequestContextSpy).toHaveBeenCalledOnce();
    expect(dumpSDKResponseContextSpy).toHaveBeenCalledTimes(1);
    expect(dumpSDKResponseContextSpy).toHaveBeenCalledWith(
      '20260101-120000-openai-test12',
      'openai',
      {
        streaming: true,
        chunks,
        error: 'Error: Stream iteration failed',
        completed: false,
      },
      true,
    );
    expect(dumpSDKContextSpy).not.toHaveBeenCalled();
  });

  it('should record the SDK-generated Authorization header name in dump metadata (value redacted on write)', async () => {
    const client = createMockClient(
      { id: 'chatcmpl-auth', choices: [] },
      'sk-dump3159',
    );
    const opts = createBaseOptions({ client, dumpMode: 'on' });

    await executeApiRequest(opts);

    const metadata = dumpSDKRequestContextSpy.mock.calls[0][4];
    expect(metadata?.headers?.['Authorization']).toBe('Bearer sk-dump3159');
  });

  it('should keep a caller-supplied Authorization header over the synthesized one (issue #3159)', async () => {
    const client = createMockClient(
      { id: 'chatcmpl-auth', choices: [] },
      'sk-dump3159',
    );
    const opts = createBaseOptions({
      client,
      dumpMode: 'on',
      mergedHeaders: { Authorization: 'Bearer caller-token' },
    });

    await executeApiRequest(opts);

    const metadata = dumpSDKRequestContextSpy.mock.calls[0][4];
    expect(metadata?.headers).toStrictEqual({
      Authorization: 'Bearer caller-token',
    });
  });

  it('should keep a lowercase caller-supplied authorization header over the synthesized one (issue #3159)', async () => {
    const client = createMockClient(
      { id: 'chatcmpl-auth', choices: [] },
      'sk-dump3159',
    );
    const opts = createBaseOptions({
      client,
      dumpMode: 'on',
      mergedHeaders: { authorization: 'Bearer caller-token' },
    });

    await executeApiRequest(opts);

    const metadata = dumpSDKRequestContextSpy.mock.calls[0][4];
    expect(metadata?.headers).toStrictEqual({
      authorization: 'Bearer caller-token',
    });
  });

  it('should not dump on success when mode is error', async () => {
    const opts = createBaseOptions({ dumpMode: 'error' });
    await executeApiRequest(opts);

    expect(dumpSDKRequestContextSpy).not.toHaveBeenCalled();
    expect(dumpSDKResponseContextSpy).not.toHaveBeenCalled();
    expect(dumpSDKContextSpy).not.toHaveBeenCalled();
  });
});
