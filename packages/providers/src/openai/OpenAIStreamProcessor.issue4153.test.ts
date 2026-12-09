import { describe, expect, it } from 'bun:test';
import OpenAI from 'openai';
import { DebugLogger } from '@vybestack/llxprt-code-core/debug/index.js';
import { GemmaToolCallParser } from '@vybestack/llxprt-code-core/parsers/TextToolCallParser.js';
import { ToolCallPipeline } from './ToolCallPipeline.js';
import { processStreamingResponse } from './OpenAIStreamProcessor.js';
import { createStreamingState } from './OpenAIStreamProcessorState.js';
import { emitCombinedTerminalContent } from './OpenAIStreamTerminalContent.js';

type StreamChunk = OpenAI.Chat.Completions.ChatCompletionChunk;

function failedResponse(error: Error): AsyncIterable<StreamChunk> {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => Promise.reject(error),
      };
    },
  };
}

async function* reasoningResponse(text: string): AsyncGenerator<StreamChunk> {
  yield {
    id: 'chatcmpl-issue4153',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'Qwen3-32B',
    choices: [
      {
        index: 0,
        delta: {
          reasoning_content: text,
          content: 'visible answer',
          tool_calls: [
            {
              index: 0,
              id: 'call_native_1',
              type: 'function',
              function: { name: 'search', arguments: '{"query":"native"}' },
            },
          ],
        },
        finish_reason: 'stop',
      },
    ],
  } as unknown as StreamChunk;
}

async function* noContinuation(): AsyncGenerator<never, void, unknown> {}

function requestBody(): OpenAI.Chat.ChatCompletionCreateParams {
  return {
    model: 'Qwen3-32B',
    messages: [{ role: 'user', content: 'find something' }],
  };
}

function processor(
  response: AsyncIterable<StreamChunk>,
  detectedFormat: string,
  explicitOpenAIToolFormat = false,
): AsyncGenerator<
  import('@vybestack/llxprt-code-core/services/history/IContent.js').IContent
> {
  const baseURL = 'https://api.openai.com/v1';
  return processStreamingResponse(
    response,
    'Qwen3-32B',
    detectedFormat,
    undefined,
    requestBody(),
    [],
    new OpenAI({ apiKey: 'test-token' }),
    undefined,
    baseURL,
    {
      toolCallPipeline: new ToolCallPipeline(),
      textToolParser: new GemmaToolCallParser(),
      logger: new DebugLogger('llxprt:issue4153'),
      getBaseURL: () => baseURL,
      explicitOpenAIToolFormat,
    },
    noContinuation,
  );
}

const kimiReasoning =
  '<|tool_calls_section_begin|><|tool_call_begin|>functions.search:0<|tool_call_argument_begin|>{"query":"weather"}<|tool_call_end|><|tool_calls_section_end|>';

describe('OpenAIStreamProcessor issue #4153', () => {
  it('keeps the original Qwen-named tool error when OpenAI format is selected', async () => {
    const originalMessage = 'Tool is not present in the tools list';
    const consume = async (): Promise<void> => {
      for await (const _chunk of processor(
        failedResponse(new Error(originalMessage)),
        'openai',
      )) {
        continue;
      }
    };

    await expect(consume()).rejects.toThrow(originalMessage);
  });

  it('preserves Kimi reasoning markers in explicit OpenAI format', async () => {
    const output = [];
    for await (const content of processor(
      reasoningResponse(kimiReasoning),
      'openai',
      true,
    )) {
      output.push(content);
    }
    const blocks = output.flatMap((content) => content.blocks);

    expect(blocks).toContainEqual(
      expect.objectContaining({ type: 'thinking', thought: kimiReasoning }),
    );
    expect(blocks.some((block) => block.type === 'tool_call')).toBe(true);
    expect(blocks).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'visible answer' }),
    );
    expect(blocks).toContainEqual(
      expect.objectContaining({
        type: 'tool_call',
        name: 'search',
        parameters: { query: 'native' },
      }),
    );
  });

  it('extracts Kimi reasoning tool calls from split accumulated markers in implicit OpenAI format', () => {
    const splitAt = 36;
    const state = createStreamingState();
    state.accumulatedReasoningContent = [
      kimiReasoning.slice(0, splitAt),
      kimiReasoning.slice(splitAt),
    ].join('');
    const deps = {
      toolCallPipeline: new ToolCallPipeline(),
      textToolParser: new GemmaToolCallParser(),
      logger: new DebugLogger('llxprt:issue4153'),
      getBaseURL: () => 'https://api.openai.com/v1',
      explicitOpenAIToolFormat: false,
    };
    const blocks = [
      ...emitCombinedTerminalContent(state, 'Qwen3-32B', deps),
    ].flatMap((content) => content.blocks);

    expect(blocks).toContainEqual(
      expect.objectContaining({
        type: 'tool_call',
        name: 'search',
        parameters: { query: 'weather' },
      }),
    );
    expect(blocks).not.toContainEqual(
      expect.objectContaining({ type: 'thinking', thought: kimiReasoning }),
    );
  });

  it('preserves split Kimi reasoning markers in explicit OpenAI format', () => {
    const splitAt = 36;
    const state = createStreamingState();
    state.accumulatedReasoningContent = [
      kimiReasoning.slice(0, splitAt),
      kimiReasoning.slice(splitAt),
    ].join('');
    const deps = {
      toolCallPipeline: new ToolCallPipeline(),
      textToolParser: new GemmaToolCallParser(),
      logger: new DebugLogger('llxprt:issue4153'),
      getBaseURL: () => 'https://api.openai.com/v1',
      explicitOpenAIToolFormat: true,
    };
    const blocks = [
      ...emitCombinedTerminalContent(state, 'Qwen3-32B', deps),
    ].flatMap((content) => content.blocks);

    expect(blocks).toContainEqual(
      expect.objectContaining({ type: 'thinking', thought: kimiReasoning }),
    );
    expect(blocks.some((block) => block.type === 'tool_call')).toBe(false);
  });

  it('preserves JSON-looking visible text under an explicit OpenAI format', async () => {
    const visibleText = `${kimiReasoning} {"arguments": {`;
    const response = (async function* (): AsyncGenerator<StreamChunk> {
      yield {
        id: 'chatcmpl-issue4153',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'Qwen3-32B',
        choices: [
          { index: 0, delta: { content: visibleText }, finish_reason: null },
        ],
      } as unknown as StreamChunk;
    })();
    const output = [];
    for await (const content of processor(response, 'openai', true)) {
      output.push(content);
    }
    const blocks = output.flatMap((content) => content.blocks);

    expect(blocks).toContainEqual(
      expect.objectContaining({ type: 'text', text: visibleText }),
    );
    expect(blocks.some((block) => block.type === 'tool_call')).toBe(false);
  });

  it('extracts Kimi reasoning tool calls under automatic Kimi format', async () => {
    const output = [];
    for await (const content of processor(
      reasoningResponse(kimiReasoning),
      'kimi',
    )) {
      output.push(content);
    }
    const blocks = output.flatMap((content) => content.blocks);

    expect(blocks).toContainEqual(
      expect.objectContaining({ type: 'tool_call', name: 'search' }),
    );
  });
});
