/**
 * Copyright 2026 Vybestack LLC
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
import type { DebugLogger } from '@vybestack/llxprt-code-core/debug/index.js';

export interface DispatchResponseOptions {
  response:
    | AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>
    | OpenAI.Chat.Completions.ChatCompletion;
  model: string;
  detectedFormat: string;
  explicitOpenAIToolFormat: boolean;
  streamingEnabled: boolean;
  abortSignal: AbortSignal | undefined;
  requestBody: OpenAI.Chat.ChatCompletionCreateParams;
  messagesWithSystem: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
  client: OpenAI;
  mergedHeaders: Record<string, string> | undefined;
  baseURL: string | undefined;
  logger: DebugLogger;
  reasoningFieldName: string | undefined;
  onRawTokenDelta: (() => void) | undefined;
}
