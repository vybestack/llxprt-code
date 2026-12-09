/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { createAgent } from '@vybestack/llxprt-code-agents';
import { CredentialAuthority } from '@vybestack/llxprt-code-providers/auth.js';

const toolShapedText =
  '<|tool_calls_section_begin|><|tool_call_begin|>functions.read_file:0<|tool_call_argument_begin|>{"arguments": {';

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(`Missing ${name}`);
  return value;
}

interface RecordedChatRequest {
  messages?: unknown[];
}

interface NativeReadToolResult {
  role: 'tool';
  tool_call_id: string;
  content: string;
}

function isRecordedChatRequest(value: unknown): value is RecordedChatRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  return !('messages' in value) || Array.isArray(value.messages);
}

function isNativeReadToolResult(value: unknown): value is NativeReadToolResult {
  if (typeof value !== 'object' || value === null) return false;
  if (!('role' in value) || value.role !== 'tool') return false;
  if (!('tool_call_id' in value) || value.tool_call_id !== 'call_native_read')
    return false;
  return 'content' in value && typeof value.content === 'string';
}

async function readRequest(request: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of request) body += chunk.toString();
  return body;
}

function createOpenAIServer(
  directory: string,
  requests: RecordedChatRequest[],
): ReturnType<typeof createServer> {
  async function respond(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await readRequest(request);
    const parsed: unknown = JSON.parse(body);
    if (!isRecordedChatRequest(parsed))
      throw new Error('Expected OpenAI chat request object');
    requests.push(parsed);
    const message =
      requests.length === 1
        ? {
            content: null,
            tool_calls: [
              {
                id: 'call_native_read',
                type: 'function',
                function: {
                  name: 'read_file',
                  arguments: JSON.stringify({
                    absolute_path: join(directory, 'loopback.txt'),
                  }),
                },
              },
            ],
          }
        : { content: toolShapedText };
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'local-tool-format',
        object: 'chat.completion',
        created: 1,
        model: 'Qwen3-32B',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', ...message },
            finish_reason: 'tool_calls' in message ? 'tool_calls' : 'stop',
          },
        ],
      }),
    );
  }

  return createServer((request, response) => {
    void respond(request, response).catch((error: unknown) => {
      if (!response.headersSent)
        response.writeHead(500, { 'Content-Type': 'text/plain' });
      response.end(error instanceof Error ? error.message : String(error));
    });
  });
}

async function runAgent(
  directory: string,
  server: ReturnType<typeof createServer>,
  requests: RecordedChatRequest[],
  sentinel: string,
): Promise<void> {
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Expected local OpenAI fixture port');
  const agent = await createAgent({
    credentialAuthority: new CredentialAuthority(),
    provider: 'openai',
    model: 'Qwen3-32B',
    auth: {
      apiKey: 'local-test-key',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
    },
    tools: ['read_file'],
    workingDir: directory,
    sessionId: 'issue-4153-loopback-child',
    lsp: false,
    debugMode: false,
    harness: { forceConfirmations: false, includeProcessCwd: false },
  });
  try {
    agent.setEphemeralSetting('streaming', 'disabled');
    await agent.toolFormat.setOverride('openai');
    const reply = await agent.chat(
      'Read loopback.txt using the available tool.',
    );
    if (reply.text !== toolShapedText)
      throw new Error('Explicit OpenAI mode did not preserve tool-shaped text');
  } finally {
    await agent.dispose();
  }

  if (requests.length !== 2)
    throw new Error(
      `Expected native read follow-up only, received ${requests.length} requests`,
    );
  const nativeReadResult = requests
    .flatMap((request) => request.messages ?? [])
    .find(isNativeReadToolResult);
  const containsSentinel =
    nativeReadResult?.content.includes(sentinel) ?? false;
  if (!containsSentinel)
    throw new Error(
      'Follow-up request omitted the native read_file tool result',
    );
}

async function run(): Promise<void> {
  const directory = requiredEnvironment('ISSUE4153_WORKING_DIR');
  const sentinel = requiredEnvironment('ISSUE4153_SENTINEL');
  const requests: RecordedChatRequest[] = [];
  const server = createOpenAIServer(directory, requests);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await runAgent(directory, server, requests, sentinel);
    process.stdout.write('ISSUE4153_LOOPBACK_OK\n');
  } finally {
    server.closeAllConnections();
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

await run();
