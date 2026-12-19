/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingSpec, ValidationResult } from './registry-types.js';
import { deepFreezeTable } from '../immutableTable.js';
import {
  DEFAULT_TOKEN_USAGE_LOG_LEVEL,
  TOKEN_USAGE_LOG_LEVELS,
  invalidTokenUsageLogLevelMessage,
  normalizeTokenUsageLogLevel,
} from '../tokenUsageLogLevel.js';

/** True when `value` is an integer in the inclusive [min, max] range. */
function isIntegerInRange(value: unknown, min: number, max: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

/** True when `value` is a period option: -1 (disabled) or 1..max. */
function isPeriodOption(value: unknown, max: number): boolean {
  return (
    (typeof value === 'number' && value === -1) ||
    isIntegerInRange(value, 1, max)
  );
}

export const REGISTRY_ENTRIES_PART_2: readonly SettingSpec[] = deepFreezeTable<
  readonly SettingSpec[]
>([
  {
    key: 'tool-output-item-size-limit',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Maximum size per item/file in bytes',
    type: 'number',
    persistToProfile: true,
  },
  {
    key: 'max-prompt-tokens',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Maximum tokens allowed in any prompt sent to LLM',
    type: 'number',
    persistToProfile: true,
  },
  {
    key: 'maxTurnsPerPrompt',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Maximum number of turns allowed per prompt before stopping (default: -1 for unlimited)',
    type: 'number',
    persistToProfile: true,
    default: -1,
    validate: (value: unknown): ValidationResult => {
      if (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        (value === -1 || value > 0)
      ) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'maxTurnsPerPrompt must be a positive integer or -1 for unlimited',
      };
    },
  },
  {
    key: 'subagent-max-output-tokens-total',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Aggregate output token budget for a subagent run (-1 for unlimited)',
    type: 'number',
    persistToProfile: true,
    validate: (value: unknown): ValidationResult => {
      if (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        (value === -1 || value > 0)
      ) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'subagent-max-output-tokens-total must be a positive integer or -1 for unlimited',
      };
    },
  },
  {
    key: 'loopDetectionEnabled',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Enable/disable all loop detection mechanisms (true/false)',
    type: 'boolean',
    persistToProfile: true,
    default: true,
  },
  {
    key: 'toolCallLoopThreshold',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Number of consecutive identical tool calls before triggering loop detection (default: 50, -1 = unlimited)',
    type: 'number',
    persistToProfile: true,
    default: 50,
    validate: (value: unknown): ValidationResult => {
      if (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        (value === -1 || value > 0)
      ) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'toolCallLoopThreshold must be a positive integer or -1 for unlimited',
      };
    },
  },
  {
    key: 'toolCallCycleWindow',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Number of recent tool calls tracked for repeating-sequence loop detection (default: 20)',
    type: 'number',
    persistToProfile: true,
    default: 20,
    validate: (value: unknown): ValidationResult => {
      if (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value > 0 &&
        value <= 1000
      ) {
        return { success: true, value };
      }
      return {
        success: false,
        message: 'toolCallCycleWindow must be an integer between 1 and 1000',
      };
    },
  },
  {
    key: 'toolCallCycleMaxPeriod',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Longest repeating tool-call sequence period detected (default: 10, -1 = disabled)',
    type: 'number',
    persistToProfile: true,
    default: 10,
    validate: (value: unknown): ValidationResult => {
      if (isPeriodOption(value, 1000)) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'toolCallCycleMaxPeriod must be an integer between 1 and 1000, or -1 to disable sequence detection',
      };
    },
  },
  {
    key: 'toolCallCycleNudge',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Send a nudge message instead of stopping on the first repeating tool-call sequence detection (default: true)',
    type: 'boolean',
    persistToProfile: true,
    default: true,
  },
  {
    key: 'contentLoopThreshold',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Number of content chunk repetitions before triggering loop detection (default: 50, -1 = unlimited)',
    type: 'number',
    persistToProfile: true,
    default: 50,
    validate: (value: unknown): ValidationResult => {
      if (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        (value === -1 || value > 0)
      ) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'contentLoopThreshold must be a positive integer or -1 for unlimited',
      };
    },
  },
  {
    key: 'retries',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Maximum number of retry attempts for API calls',
    type: 'number',
    hint: 'non-negative integer (e.g., 3)',
    persistToProfile: true,
    validate: (value: unknown): ValidationResult => {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
        return { success: true, value };
      }
      return {
        success: false,
        message: 'retries must be a non-negative integer (e.g., 3)',
      };
    },
  },
  {
    key: 'retrywait',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Initial delay in milliseconds between retry attempts',
    type: 'number',
    hint: 'positive integer in milliseconds (e.g., 5000 for 5 seconds)',
    persistToProfile: true,
    validate: (value: unknown): ValidationResult => {
      if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'retrywait must be a positive integer in milliseconds (e.g., 5000 for 5 seconds)',
      };
    },
  },
  {
    key: 'auth-retry-timeout',
    category: 'cli-behavior',
    owner: 'provider-connection',
    propagation: 'next-turn',
    description:
      'Timeout in milliseconds for mid-turn OAuth reauthentication attempts',
    type: 'number',
    hint: 'positive integer in milliseconds (default: 30000)',
    persistToProfile: true,
    default: 30000,
    validate: (value: unknown): ValidationResult => {
      if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'auth-retry-timeout must be a positive integer in milliseconds (e.g., 30000)',
      };
    },
  },
  {
    // @plan PLAN-20260827-ISSUE2562.P03
    // @requirement REQ-2562-4
    key: 'auth.interactiveTimeoutMs',
    category: 'cli-behavior',
    owner: 'provider-connection',
    propagation: 'next-turn',
    description:
      'Timeout in milliseconds for interactive (host-owned) authentication sessions; expiry cancels the session and settles all waiters as timed out.',
    type: 'number',
    hint: 'positive integer in milliseconds (default: 1200000)',
    persistToProfile: true,
    default: 1200000,
    validate: (value: unknown): ValidationResult => {
      if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'auth.interactiveTimeoutMs must be a positive integer in milliseconds (e.g., 1200000)',
      };
    },
  },

  {
    key: 'socket-timeout',
    category: 'cli-behavior',
    owner: 'provider-connection',
    propagation: 'next-turn',
    description: 'Request timeout in milliseconds for local AI servers',
    type: 'number',
    hint: 'positive integer in milliseconds (e.g., 60000)',
    persistToProfile: true,
  },
  {
    key: 'socket-keepalive',
    category: 'cli-behavior',
    owner: 'provider-connection',
    propagation: 'next-turn',
    description: 'Enable TCP keepalive for local AI server connections',
    type: 'boolean',
    persistToProfile: true,
  },
  {
    key: 'socket-nodelay',
    category: 'cli-behavior',
    owner: 'provider-connection',
    propagation: 'next-turn',
    description: 'Enable TCP_NODELAY for local AI servers',
    type: 'boolean',
    persistToProfile: true,
  },
  {
    key: 'emojifilter',
    category: 'cli-behavior',
    owner: 'application',
    propagation: 'profile-transition',
    description: 'Emoji filter mode (allowed/auto/warn/error)',
    type: 'enum',
    enumValues: ['allowed', 'auto', 'warn', 'error'],
    persistToProfile: false,
    parse: (raw: string) => raw.toLowerCase(),
  },
  {
    key: 'dump-retention-max-bytes',
    category: 'cli-behavior',
    owner: 'application',
    propagation: 'restart-required',
    description: 'Maximum total size of managed diagnostic dump files',
    type: 'number',
    persistToProfile: false,
  },
  {
    key: 'dump-retention-max-age-days',
    category: 'cli-behavior',
    owner: 'application',
    propagation: 'restart-required',
    description: 'Maximum age in days of managed diagnostic dump files',
    type: 'number',
    persistToProfile: false,
  },
  {
    key: 'dumpcontext',
    category: 'cli-behavior',
    owner: 'application',
    propagation: 'restart-required',
    description: 'Control context dumping (now/status/on/error/off)',
    type: 'enum',
    enumValues: ['now', 'status', 'on', 'error', 'off'],
    persistToProfile: false,
    sessionScope: true,
  },
  {
    key: 'authOnly',
    category: 'cli-behavior',
    owner: 'provider-connection',
    propagation: 'next-turn',
    description: 'Force OAuth authentication only',
    type: 'boolean',
    persistToProfile: true,
  },
  {
    key: 'auth.noBrowser',
    category: 'cli-behavior',
    owner: 'provider-connection',
    propagation: 'next-turn',
    description:
      'Skip automatic browser OAuth flow and prompt for manual code entry',
    type: 'boolean',
    default: false,
    persistToProfile: true,
    completionOptions: [
      { value: 'true', description: 'Force manual OAuth code entry' },
      { value: 'false', description: 'Allow automatic browser launch' },
    ],
  },
  {
    key: 'todo-continuation',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Enable todo continuation mode',
    type: 'boolean',
    persistToProfile: true,
  },
  {
    key: 'tools.disabled',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Disabled tools list',
    type: 'string-array',
    persistToProfile: true,
  },
  {
    key: 'tools.allowed',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Allowed tools list',
    type: 'string-array',
    persistToProfile: true,
  },
  {
    key: 'stream-options',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Stream options for OpenAI API',
    type: 'json',
    persistToProfile: true,
  },
  {
    key: 'enable-tool-prompts',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Load tool-specific prompts from <config>/prompts/tools/**',
    type: 'boolean',
    persistToProfile: true,
  },
  {
    key: 'model.canSaveCore',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Allow the model to save core (system) memories via save_memory tool. ' +
      'WARNING: Unsafe — the model can override your directives when this is enabled.',
    type: 'boolean',
    default: false,
    persistToProfile: false,
    completionOptions: [
      {
        value: 'true',
        description:
          'Enable (unsafe: model can override your system directives)',
      },
      { value: 'false', description: 'Disable (default, recommended)' },
    ],
  },
  {
    key: 'model.allMemoriesAreCore',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Load LLXPRT.md files as part of the system prompt instead of user context. ' +
      'Useful for models that strictly follow system directives.',
    type: 'boolean',
    default: false,
    persistToProfile: true,
    completionOptions: [
      {
        value: 'true',
        description: 'Load LLXPRT.md as system directives',
      },
      {
        value: 'false',
        description: 'Load LLXPRT.md as user context (default)',
      },
    ],
  },
  {
    key: 'task-default-timeout-seconds',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Default timeout in seconds for task tool executions',
    type: 'number',
    persistToProfile: true,
    validate: (value: unknown): ValidationResult => {
      if (
        typeof value === 'number' &&
        (value === -1 || (Number.isFinite(value) && value > 0))
      ) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'task-default-timeout-seconds must be a positive number in seconds or -1 for unlimited',
      };
    },
  },
  {
    key: 'task-max-timeout-seconds',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Maximum allowed timeout in seconds for task tool executions',
    type: 'number',
    persistToProfile: true,
    validate: (value: unknown): ValidationResult => {
      if (
        typeof value === 'number' &&
        (value === -1 || (Number.isFinite(value) && value > 0))
      ) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'task-max-timeout-seconds must be a positive number in seconds or -1 for unlimited',
      };
    },
  },
  {
    // @plan PLAN-20260130-ASYNCTASK.P21
    // @requirement REQ-ASYNC-012
    key: 'task-max-async',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Maximum concurrent async tasks. Default 5, use -1 for unlimited.',
    type: 'number',
    persistToProfile: true,
    validate: validateTaskMaxAsync,
  },
  {
    // #1995 slice 2
    key: 'shell-max-background-jobs',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Maximum concurrent managed background shell jobs. Default 10, use -1 for unlimited.',
    type: 'number',
    default: 10,
    persistToProfile: true,
    validate: validateShellMaxBackgroundJobs,
  },
  {
    // #1995 slice 2
    key: 'shell-background-log-max-bytes',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Maximum log file size in bytes for managed background shell jobs. A job exceeding this cap is failed. Default 8388608 (8 MiB).',
    type: 'number',
    default: 8388608,
    persistToProfile: true,
    validate: validateShellBackgroundLogMaxBytes,
  },
  {
    key: 'subagents.async.enabled',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Enable async subagents for this profile.',
    type: 'boolean',
    default: true,
    persistToProfile: true,
    completionOptions: [
      { value: 'true', description: 'Enable async subagents' },
      { value: 'false', description: 'Disable async subagents' },
    ],
  },
  {
    key: 'shell-default-timeout-seconds',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description: 'Default timeout in seconds for shell command executions',
    type: 'number',
    persistToProfile: true,
    validate: (value: unknown): ValidationResult => {
      if (
        typeof value === 'number' &&
        (value === -1 || (Number.isFinite(value) && value > 0))
      ) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'shell-default-timeout-seconds must be a positive number in seconds or -1 for unlimited',
      };
    },
  },
  {
    key: 'shell-max-timeout-seconds',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Maximum allowed timeout in seconds for shell command executions',
    type: 'number',
    persistToProfile: true,
    validate: (value: unknown): ValidationResult => {
      if (
        typeof value === 'number' &&
        (value === -1 || (Number.isFinite(value) && value > 0))
      ) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'shell-max-timeout-seconds must be a positive number in seconds or -1 for unlimited',
      };
    },
  },
  {
    key: 'shell-inactivity-timeout-seconds',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Inactivity timeout in seconds for shell commands. Kills commands that produce no output for this duration. Resets on each output event. Default: 300 (5 minutes). Use -1 for unlimited.',
    type: 'number',
    default: 300,
    persistToProfile: true,
    validate: (value: unknown): ValidationResult => {
      if (
        typeof value === 'number' &&
        (value === -1 || (Number.isFinite(value) && value > 0))
      ) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'shell-inactivity-timeout-seconds must be a positive number in seconds or -1 for unlimited',
      };
    },
  },
  {
    key: 'shell-output-retention-max-bytes',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Maximum bytes of shell output retained in memory during acquisition. Output beyond this is head/tail truncated with a visible notice. Also constrains PTY display scrollback when its byte-derived limit is lower than ptyScrollbackLimit. Separate from model token limits.',
    type: 'number',
    persistToProfile: true,
    validate: (value: unknown): ValidationResult => {
      if (
        typeof value === 'number' &&
        (value === -1 || (Number.isFinite(value) && value > 0))
      ) {
        return { success: true, value };
      }
      return {
        success: false,
        message:
          'shell-output-retention-max-bytes must be a positive number in bytes or -1 for the hard maximum',
      };
    },
  },
  {
    key: 'token-usage-log',
    category: 'cli-behavior',
    owner: 'application',
    propagation: 'next-turn',
    description:
      'Per-session token-usage JSONL detail: off, summary (one scalar record per request), or debug (adds tool attribution and request-shape detail). Counts only, no prompt text. Legacy true/false mean summary/off.',
    type: 'enum',
    enumValues: [...TOKEN_USAGE_LOG_LEVELS],
    default: DEFAULT_TOKEN_USAGE_LOG_LEVEL,
    persistToProfile: true,
    // `/set token-usage-log true` must keep working after the boolean became a
    // level, so the legacy words are mapped at the CLI parse boundary too.
    parse: (raw: string) => {
      const lowered = raw.trim().toLowerCase();
      if (lowered === 'true') return true;
      if (lowered === 'false') return false;
      return lowered;
    },
    normalize: (value: unknown) => normalizeTokenUsageLogLevel(value) ?? value,
    validate: (value: unknown): ValidationResult => {
      const level = normalizeTokenUsageLogLevel(value);
      return level === undefined
        ? { success: false, message: invalidTokenUsageLogLevelMessage(value) }
        : { success: true, value: level };
    },
    completionOptions: [
      { value: 'off', description: 'Do not write token usage records' },
      {
        value: 'summary',
        description: 'Write compact scalar request records (default)',
      },
      {
        value: 'debug',
        description: 'Include request-shape and tool attribution details',
      },
    ],
  },
  {
    key: 'mcp.lazy',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'Defer MCP server tool schemas from the model until a server is activated via the activate_mcp_server tool. ' +
      'Reduces token overhead for large MCP tool sets.',
    type: 'boolean',
    default: false,
    persistToProfile: true,
    completionOptions: [
      { value: 'true', description: 'Enable lazy MCP schema loading' },
      {
        value: 'false',
        description: 'Publish all MCP schemas eagerly (default)',
      },
    ],
  },
  {
    key: 'mcp.eagerServers',
    category: 'cli-behavior',
    owner: 'agent-policy',
    propagation: 'next-turn',
    description:
      'List of MCP server names that stay eager (schemas always published) while mcp.lazy is enabled.',
    type: 'string-array',
    persistToProfile: true,
  },
]);

function validateTaskMaxAsync(value: unknown): ValidationResult {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return {
      success: false,
      message:
        'task-max-async must be -1 (unlimited) or an integer between 1 and 100',
    };
  }
  if (value === -1 || (value >= 1 && value <= 100)) {
    return { success: true, value };
  }
  return {
    success: false,
    message:
      'task-max-async must be -1 (unlimited) or an integer between 1 and 100',
  };
}

function validateShellMaxBackgroundJobs(value: unknown): ValidationResult {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return {
      success: false,
      message:
        'shell-max-background-jobs must be -1 (unlimited) or a positive integer',
    };
  }
  if (value === -1 || value >= 1) {
    return { success: true, value };
  }
  return {
    success: false,
    message:
      'shell-max-background-jobs must be -1 (unlimited) or a positive integer',
  };
}

function validateShellBackgroundLogMaxBytes(value: unknown): ValidationResult {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1024) {
    return {
      success: false,
      message:
        'shell-background-log-max-bytes must be an integer of at least 1024',
    };
  }
  return { success: true, value };
}
