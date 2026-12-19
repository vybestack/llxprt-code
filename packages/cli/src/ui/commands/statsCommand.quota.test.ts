/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  detectFromProviderConfig,
  discoverProviderBuckets,
} from '@vybestack/llxprt-code-agents';
import type { CommandOwnerFixture } from '../../__tests__/mockCommandContext.js';

import { restoreGlobals, setGlobal } from '@vybestack/llxprt-code-test-utils';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
  vi,
  type Mock,
} from 'bun:test';
import { registerStatsCommand } from '../../__tests__/stats-command-test-owner.js';

import { createMockCommandContext } from '../../__tests__/mockCommandContext.js';
import { MessageType } from '../types.js';

const oauthManagerMock = vi.fn();
const getEphemeralSettingMock = vi.fn();
const getActiveProviderNameMock = vi.fn();
const providerManagerMock = vi.fn();

function createEphemeralSettings(
  settings: Readonly<Record<string, string | undefined>>,
): (key: string) => string | undefined {
  return (key: string): string | undefined => settings[key];
}

async function chutesFetchResponse(url: string): Promise<Response> {
  if (String(url).includes('/quotas')) {
    return {
      ok: true,
      json: async () => [
        {
          chute_id: null,
          is_default: true,
          quota: { usd_cents_per_hour: 500, usd_cents_per_day: 5000 },
        },
      ],
    } as Response;
  }
  return {
    ok: true,
    json: async () => ({
      username: 'testuser',
      balance: 42.5,
    }),
  } as Response;
}

describe('statsCommand quota', () => {
  afterEach(() => {
    restoreGlobals();
  });

  let mockContext: CommandOwnerFixture;
  const startTime = new Date('2025-07-14T10:00:00.000Z');
  const endTime = new Date('2025-07-14T10:00:30.000Z');

  beforeEach(() => {
    vi.useFakeTimers();
    setSystemTime(endTime);

    // 1. Create the mock context with all default values
    mockContext = createMockCommandContext({
      oauthControl: {
        isAvailable: () => Boolean(oauthManagerMock()),
        discoverBuckets: (
          logger: Parameters<typeof discoverProviderBuckets>[1],
        ) => discoverProviderBuckets(oauthManagerMock(), logger),
        getAllAnthropicUsageInfo: () =>
          oauthManagerMock().getAllAnthropicUsageInfo(globalThis.fetch),
        getAllCodexUsageInfo: () =>
          oauthManagerMock().getAllCodexUsageInfo(globalThis.fetch),
        getAllAntigravityUsageInfo: () =>
          oauthManagerMock().getAllAntigravityUsageInfo(globalThis.fetch),
      },
      runtimeApi: {
        fetch: (
          input: RequestInfo | URL,
          init?: RequestInit,
        ): Promise<Response> => globalThis.fetch(input, init),
        getEphemeralSetting: getEphemeralSettingMock,
        getActiveProviderName: getActiveProviderNameMock,
        detectProviderQuota: (name: string) => {
          const provider = providerManagerMock()?.getProviderByName(name);
          return provider === undefined
            ? undefined
            : detectFromProviderConfig(provider);
        },
      },
    });

    // 2. Directly set the property on the created mock context
    mockContext.session.stats.sessionStartTime = startTime;

    oauthManagerMock.mockReset();
    getEphemeralSettingMock.mockReset();
    getActiveProviderNameMock.mockReset();
    providerManagerMock.mockReset();
    // Default: no API-key provider detected
    getEphemeralSettingMock.mockReturnValue(undefined);
  });

  it('should show Anthropic quota info when Codex fetch fails', async () => {
    const anthropicUsage = new Map<string, Record<string, unknown>>([
      [
        'default',
        {
          five_hour: {
            utilization: 12.5,
            resets_at: '2030-01-01T00:00:00Z',
          },
        },
      ],
    ]);

    const oauthManager = {
      getAllAnthropicUsageInfo: vi.fn().mockResolvedValue(anthropicUsage),
      getAllCodexUsageInfo: vi
        .fn()
        .mockRejectedValue(new Error('codex unavailable')),
      getAllAntigravityUsageInfo: vi
        .fn()
        .mockResolvedValue(new Map<string, Record<string, unknown>>()),
    };

    oauthManagerMock.mockReturnValue(oauthManager);

    const quotaSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'quota',
    );
    if (quotaSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    await quotaSubCommand.action(mockContext, '');

    expect(oauthManager.getAllAnthropicUsageInfo).toHaveBeenCalledTimes(1);
    expect(oauthManager.getAllCodexUsageInfo).toHaveBeenCalledTimes(1);
    expect(oauthManager.getAllAntigravityUsageInfo).toHaveBeenCalledTimes(1);

    const addItemCalls = (
      mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
    ).mock.calls;
    const infoItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
      type: MessageType;
      text?: string;
    };

    expect(infoItem.type).toBe(MessageType.INFO);
    expect(infoItem.text).toContain('Claude Code Quota Information');
    expect(infoItem.text).not.toContain('Codex Quota Information');
    expect(infoItem.text).not.toContain('Google Antigravity Quota Information');
  });

  it('should show Antigravity quota info when the antigravity reader returns a summary', async () => {
    const oauthManager = {
      getAllAnthropicUsageInfo: vi
        .fn()
        .mockResolvedValue(new Map<string, Record<string, unknown>>()),
      getAllCodexUsageInfo: vi
        .fn()
        .mockResolvedValue(new Map<string, Record<string, unknown>>()),
      getAllAntigravityUsageInfo: vi.fn().mockResolvedValue(
        new Map<string, Record<string, unknown>>([
          [
            'default',
            {
              groups: [
                {
                  id: 'g1',
                  buckets: [
                    {
                      id: 'gemini-5h',
                      remainingFraction: 0.5,
                      resetTime: '2030-01-01T00:00:00Z',
                    },
                    {
                      id: 'gemini-weekly',
                      remainingFraction: 0.8,
                    },
                  ],
                },
              ],
            },
          ],
        ]),
      ),
    };

    oauthManagerMock.mockReturnValue(oauthManager);

    const quotaSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'quota',
    );
    if (quotaSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    await quotaSubCommand.action(mockContext, '');

    const addItemCalls = (
      mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
    ).mock.calls;
    const infoItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
      type: MessageType;
      text?: string;
    };

    expect(infoItem.type).toBe(MessageType.INFO);
    expect(infoItem.text).toContain('Google Antigravity Quota Information');
    expect(infoItem.text).toContain('Gemini 5-hour: 50% used');
    expect(infoItem.text).toContain('Gemini Weekly: 20% used');
    expect(infoItem.text).not.toContain('Claude Code Quota Information');
    expect(infoItem.text).not.toContain('Codex Quota Information');
  });

  it('should not show Antigravity section when the antigravity reader rejects', async () => {
    const oauthManager = {
      getAllAnthropicUsageInfo: vi.fn().mockResolvedValue(
        new Map<string, Record<string, unknown>>([
          [
            'default',
            {
              five_hour: {
                utilization: 12.5,
                resets_at: '2030-01-01T00:00:00Z',
              },
            },
          ],
        ]),
      ),
      getAllCodexUsageInfo: vi
        .fn()
        .mockResolvedValue(new Map<string, Record<string, unknown>>()),
      getAllAntigravityUsageInfo: vi
        .fn()
        .mockRejectedValue(new Error('antigravity unavailable')),
    };

    oauthManagerMock.mockReturnValue(oauthManager);

    const quotaSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'quota',
    );
    if (quotaSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    await quotaSubCommand.action(mockContext, '');

    const addItemCalls = (
      mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
    ).mock.calls;
    const infoItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
      type: MessageType;
      text?: string;
    };

    expect(infoItem.type).toBe(MessageType.INFO);
    expect(infoItem.text).toContain('Claude Code Quota Information');
    expect(infoItem.text).not.toContain('Google Antigravity Quota Information');
  });

  it('should show Codex quota info when Anthropic fetch fails', async () => {
    const codexUsage = new Map<string, Record<string, unknown>>([
      [
        'default',
        {
          plan_type: 'pro',
          rate_limit: {
            allowed: true,
            limit_reached: false,
            primary_window: {
              used_percent: 10,
              limit_window_seconds: 18000,
              reset_after_seconds: 1000,
              reset_at: 1893456000,
            },
            secondary_window: {
              used_percent: 45,
              limit_window_seconds: 604800,
              reset_after_seconds: 100000,
              reset_at: 1893556000,
            },
          },
          credits: {
            has_credits: true,
            unlimited: false,
            balance: '80',
          },
        },
      ],
    ]);

    const oauthManager = {
      getAllAnthropicUsageInfo: vi
        .fn()
        .mockRejectedValue(new Error('anthropic unavailable')),
      getAllCodexUsageInfo: vi.fn().mockResolvedValue(codexUsage),
      getAllAntigravityUsageInfo: vi
        .fn()
        .mockResolvedValue(new Map<string, Record<string, unknown>>()),
    };

    oauthManagerMock.mockReturnValue(oauthManager);

    const quotaSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'quota',
    );
    if (quotaSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    await quotaSubCommand.action(mockContext, '');

    expect(oauthManager.getAllAnthropicUsageInfo).toHaveBeenCalledTimes(1);
    expect(oauthManager.getAllCodexUsageInfo).toHaveBeenCalledTimes(1);

    const addItemCalls = (
      mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
    ).mock.calls;
    const infoItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
      type: MessageType;
      text?: string;
    };

    expect(infoItem.type).toBe(MessageType.INFO);
    expect(infoItem.text).toContain('Codex Quota Information');
    expect(infoItem.text).not.toContain('Claude Code Quota Information');
    expect(infoItem.text).toContain('5-hour limit');
    expect(infoItem.text).toContain('Weekly limit');
  });

  it('should show API-key provider quota when base-url matches supported provider', async () => {
    // No OAuth manager
    oauthManagerMock.mockReturnValue(null);

    // Simulate Z.ai base URL with an API key
    getEphemeralSettingMock.mockImplementation(
      createEphemeralSettings({
        'base-url': 'https://api.z.ai/v1',
        'auth-key': 'test-zai-key',
      }),
    );

    // Mock fetch to return a valid Z.ai response
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        code: 200,
        msg: 'OK',
        data: {
          limits: [
            {
              type: 'TOKENS_LIMIT',
              unit: 3,
              number: 5,
              percentage: 25,
              nextResetTime: Date.now() + 3600000,
            },
          ],
          level: 'max',
        },
        success: true,
      }),
    } as Response);
    setGlobal('fetch', fetchMock);

    const quotaSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'quota',
    );
    if (quotaSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    await quotaSubCommand.action(mockContext, '');

    const addItemCalls = (
      mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
    ).mock.calls;
    const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
      type: MessageType;
      text?: string;
    };

    expect(lastItem.type).toBe(MessageType.INFO);
    expect(lastItem.text).toContain('Z.ai Quota Information');
    expect(lastItem.text).toContain('Plan: Max');
    expect(lastItem.text).toContain('25% used');

    vi.restoreAllMocks();
  });

  it('should show no quota message when no OAuth and no API-key provider', async () => {
    oauthManagerMock.mockReturnValue(null);
    getEphemeralSettingMock.mockReturnValue(undefined);

    const quotaSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'quota',
    );
    if (quotaSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    await quotaSubCommand.action(mockContext, '');

    const addItemCalls = (
      mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
    ).mock.calls;
    const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
      type: MessageType;
      text?: string;
    };

    expect(lastItem.type).toBe(MessageType.INFO);
    expect(lastItem.text).toContain('No quota information available');
  });

  it('should show both OAuth and API-key provider quotas together', async () => {
    const anthropicUsage = new Map<string, Record<string, unknown>>([
      [
        'default',
        {
          five_hour: {
            utilization: 12.5,
            resets_at: '2030-01-01T00:00:00Z',
          },
        },
      ],
    ]);

    const oauthManager = {
      getAllAnthropicUsageInfo: vi.fn().mockResolvedValue(anthropicUsage),
      getAllCodexUsageInfo: vi
        .fn()
        .mockResolvedValue(new Map<string, Record<string, unknown>>()),
      getAllAntigravityUsageInfo: vi
        .fn()
        .mockResolvedValue(new Map<string, Record<string, unknown>>()),
    };

    oauthManagerMock.mockReturnValue(oauthManager);

    // Also set up an API-key provider (Z.ai)
    getEphemeralSettingMock.mockImplementation(
      createEphemeralSettings({
        'base-url': 'https://api.z.ai/v1',
        'auth-key': 'test-zai-key',
      }),
    );

    // Mock fetch for Z.ai quota
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        code: 200,
        msg: 'OK',
        data: {
          limits: [
            {
              type: 'TOKENS_LIMIT',
              unit: 3,
              number: 5,
              percentage: 10,
              nextResetTime: Date.now() + 3600000,
            },
          ],
          level: 'pro',
        },
        success: true,
      }),
    } as Response);
    setGlobal('fetch', fetchMock);

    const quotaSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'quota',
    );
    if (quotaSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    await quotaSubCommand.action(mockContext, '');

    const addItemCalls = (
      mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
    ).mock.calls;
    const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
      type: MessageType;
      text?: string;
    };

    expect(lastItem.type).toBe(MessageType.INFO);
    // Should contain both OAuth and API-key provider quotas
    expect(lastItem.text).toContain('Claude Code Quota Information');
    expect(lastItem.text).toContain('Z.ai Quota Information');

    vi.restoreAllMocks();
  });

  it('should show Synthetic quota when base-url matches synthetic.new', async () => {
    oauthManagerMock.mockReturnValue(null);
    getEphemeralSettingMock.mockImplementation(
      createEphemeralSettings({
        'base-url': 'https://api.synthetic.new/v2',
        'auth-key': 'test-synthetic-key',
      }),
    );

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        subscription: { limit: 1000, requests: 200, renewsAt: null },
        search: null,
        toolCallDiscounts: null,
      }),
    } as Response);
    setGlobal('fetch', fetchMock);

    const quotaSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'quota',
    );
    if (quotaSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    await quotaSubCommand.action(mockContext, '');

    const addItemCalls = (
      mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
    ).mock.calls;
    const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
      type: MessageType;
      text?: string;
    };

    expect(lastItem.type).toBe(MessageType.INFO);
    expect(lastItem.text).toContain('Synthetic Quota Information');
    expect(lastItem.text).toContain('200/1000 used');

    vi.restoreAllMocks();
  });

  it('should show Chutes quota when base-url matches chutes.ai', async () => {
    oauthManagerMock.mockReturnValue(null);
    getEphemeralSettingMock.mockImplementation(
      createEphemeralSettings({
        'base-url': 'https://api.chutes.ai/v1',
        'auth-key': 'test-chutes-key',
      }),
    );

    // Chutes makes 2 parallel fetch calls: quotas + user
    const fetchMock = vi.fn().mockImplementation(chutesFetchResponse);
    setGlobal('fetch', fetchMock);

    const quotaSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'quota',
    );
    if (quotaSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    await quotaSubCommand.action(mockContext, '');

    const addItemCalls = (
      mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
    ).mock.calls;
    const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
      type: MessageType;
      text?: string;
    };

    expect(lastItem.type).toBe(MessageType.INFO);
    expect(lastItem.text).toContain('Chutes Quota Information');
    expect(lastItem.text).toContain('Balance: $42.50');

    vi.restoreAllMocks();
  });

  it('should gracefully handle API-key fetch failure with no OAuth', async () => {
    oauthManagerMock.mockReturnValue(null);
    getEphemeralSettingMock.mockImplementation(
      createEphemeralSettings({
        'base-url': 'https://api.z.ai/v1',
        'auth-key': 'test-key',
      }),
    );

    // Mock fetch to return an error
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
    } as Response);
    setGlobal('fetch', fetchMock);

    const quotaSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'quota',
    );
    if (quotaSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    await quotaSubCommand.action(mockContext, '');

    const addItemCalls = (
      mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
    ).mock.calls;
    const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
      type: MessageType;
      text?: string;
    };

    // Should show no-quota-available message since fetch failed
    expect(lastItem.type).toBe(MessageType.INFO);
    expect(lastItem.text).toContain('No quota information available');

    vi.restoreAllMocks();
  });
});
