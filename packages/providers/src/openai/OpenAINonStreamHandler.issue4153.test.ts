import { describe, expect, it } from 'bun:test';
import OpenAI from 'openai';
import { DebugLogger } from '@vybestack/llxprt-code-core/debug/index.js';
import { GemmaToolCallParser } from '@vybestack/llxprt-code-core/parsers/TextToolCallParser.js';
import type { IContent } from '@vybestack/llxprt-code-core/services/history/IContent.js';
import { ToolCallPipeline } from './ToolCallPipeline.js';
import { handleNonStreamingResponse } from './OpenAINonStreamHandler.js';

const toolShapedText =
  '<tool_call>\n{"name":"search","arguments":{"query":"weather"}}\n</tool_call>';
const kimiShapedText =
  '<|tool_calls_section_begin|><|tool_call_begin|>functions.search:0<|tool_call_argument_begin|>{"query":"weather"}<|tool_call_end|><|tool_calls_section_end|>';

function completion(content: string): OpenAI.Chat.ChatCompletion {
  return {
    id: 'chatcmpl-issue4153',
    object: 'chat.completion',
    created: 1,
    model: 'Qwen3-32B',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content, refusal: null },
        finish_reason: 'stop',
      },
    ],
  } as OpenAI.Chat.ChatCompletion;
}

async function responseBlocks(
  content: string,
  detectedFormat: string,
  explicitOpenAIOverride = false,
): Promise<IContent['blocks']> {
  const pipeline = new ToolCallPipeline();
  const outputs: IContent[] = [];
  for await (const output of handleNonStreamingResponse(
    completion(content),
    'Qwen3-32B',
    detectedFormat,
    {
      toolCallPipeline: pipeline,
      textToolParser: new GemmaToolCallParser(),
      logger: new DebugLogger('llxprt:issue4153'),
      explicitOpenAIToolFormat: explicitOpenAIOverride,
    },
  )) {
    outputs.push(output);
  }
  return outputs.flatMap((output) => output.blocks);
}

describe('OpenAINonStreamHandler issue #4153', () => {
  it('preserves Qwen-shaped text when OpenAI format is explicitly selected', async () => {
    const blocks = await responseBlocks(toolShapedText, 'openai', true);

    expect(blocks).toContainEqual({ type: 'text', text: toolShapedText });
  });

  it('preserves native structured tool calls with an explicit OpenAI override', async () => {
    const native = completion('');
    native.choices[0].message.tool_calls = [
      {
        id: 'call_native',
        type: 'function',
        function: {
          name: 'search',
          arguments: '{"query":"weather"}',
        },
      },
    ];
    const pipeline = new ToolCallPipeline();
    const outputs: IContent[] = [];
    for await (const output of handleNonStreamingResponse(
      native,
      'Qwen3-32B',
      'openai',
      {
        toolCallPipeline: pipeline,
        textToolParser: new GemmaToolCallParser(),
        logger: new DebugLogger('llxprt:issue4153'),
        explicitOpenAIToolFormat: true,
      },
    )) {
      outputs.push(output);
    }

    expect(outputs.flatMap((output) => output.blocks)).toContainEqual(
      expect.objectContaining({ type: 'tool_call', name: 'search' }),
    );
  });

  it('preserves Kimi section markers when OpenAI format is explicitly selected', async () => {
    const blocks = await responseBlocks(kimiShapedText, 'openai', true);

    expect(blocks).toContainEqual({ type: 'text', text: kimiShapedText });
    expect(blocks.some((block) => block.type === 'tool_call')).toBe(false);
  });

  it('extracts Kimi section markers when Kimi format is selected', async () => {
    const blocks = await responseBlocks(kimiShapedText, 'kimi');

    expect(blocks.some((block) => block.type === 'tool_call')).toBe(true);
  });

  it('continues parsing Qwen-shaped text when Qwen format is selected', async () => {
    const blocks = await responseBlocks(toolShapedText, 'qwen');

    expect(blocks).toContainEqual(
      expect.objectContaining({ type: 'tool_call', name: 'search' }),
    );
  });

  it('keeps ordinary JSON prose as text when auto-detection finds no tool call', async () => {
    const prose = '{"enabled":true} is just configuration, not a request.';
    const blocks = await responseBlocks(prose, 'qwen');

    expect(blocks).toContainEqual({ type: 'text', text: prose });
    expect(blocks.some((block) => block.type === 'tool_call')).toBe(false);
  });
});
