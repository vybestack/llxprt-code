import {
  detectFromProviderConfig,
  discoverProviderBuckets,
} from '@vybestack/llxprt-code-agents';
/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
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
import { formatDuration } from '../utils/formatters.js';

const oauthManagerMock = vi.fn();
const getEphemeralSettingMock = vi.fn();
const getActiveProviderNameMock = vi.fn();
const providerManagerMock = vi.fn();

function createEphemeralSettings(
  settings: Readonly<Record<string, string | undefined>>,
): (key: string) => string | undefined {
  return (key: string): string | undefined => settings[key];
}

describe('statsCommand', () => {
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

  it('should display general session stats when run with no subcommand', async () => {
    await registerStatsCommand(mockContext).action!(mockContext, '');

    const expectedDuration = formatDuration(
      endTime.getTime() - startTime.getTime(),
    );
    expect(mockContext.ui.addItem).toHaveBeenCalledWith({
      type: MessageType.STATS,
      duration: expectedDuration,
      quotaLines: undefined,
    });
  });

  it('should display model stats when using the "model" subcommand', () => {
    const modelSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'model',
    );
    if (modelSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    void modelSubCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.MODEL_STATS,
      },
      expect.any(Number),
    );
  });

  it('should display tool stats when using the "tools" subcommand', () => {
    const toolsSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'tools',
    );
    if (toolsSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    void toolsSubCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.TOOL_STATS,
      },
      expect.any(Number),
    );
  });

  it('should display cache stats when using the "cache" subcommand', () => {
    const cacheSubCommand = registerStatsCommand(mockContext).subCommands?.find(
      (sc) => sc.name === 'cache',
    );
    if (cacheSubCommand?.action === undefined)
      throw new Error('Missing stats subcommand action');

    void cacheSubCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.CACHE_STATS,
      },
      expect.any(Number),
    );
  });

  // Tests for detection order priority and alias-loaded providers
  describe('API-key provider detection order', () => {
    beforeEach(() => {
      getActiveProviderNameMock.mockReset();
      providerManagerMock.mockReset();
    });

    it('should use ephemeral base-url over provider config (highest priority)', async () => {
      oauthManagerMock.mockReturnValue(null);

      // Set up ephemeral base-url pointing to Z.ai
      getEphemeralSettingMock.mockImplementation(
        createEphemeralSettings({
          'base-url': 'https://api.z.ai/v1',
          'auth-key': 'test-key',
        }),
      );

      // Set up provider config with different URL (should be ignored)
      const mockProvider = {
        providerConfig: { 'base-url': 'https://api.synthetic.new/v2' },
      };
      getActiveProviderNameMock.mockReturnValue('kimi');
      providerManagerMock.mockReturnValue({
        getProviderByName: vi.fn().mockReturnValue(mockProvider),
      });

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
                number: 10,
                percentage: 20,
                nextResetTime: Date.now() + 3600000,
              },
            ],
            level: 'pro',
          },
          success: true,
        }),
      } as Response);
      setGlobal('fetch', fetchMock);

      const quotaSubCommand = registerStatsCommand(
        mockContext,
      ).subCommands?.find((cmd) => cmd.name === 'quota');
      if (quotaSubCommand?.action === undefined)
        throw new Error('Missing quota action');

      await quotaSubCommand.action(mockContext, '');

      const addItemCalls = (
        mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
      ).mock.calls;
      const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
        type: MessageType;
        text?: string;
      };

      // Should detect Z.ai from ephemeral base-url, not Synthetic from config
      expect(lastItem.text).toContain('Z.ai Quota Information');
      expect(lastItem.text).not.toContain('Synthetic');

      vi.restoreAllMocks();
    });

    it('should use provider config base URL when no ephemeral base-url', async () => {
      oauthManagerMock.mockReturnValue(null);

      // No ephemeral base-url
      getEphemeralSettingMock.mockImplementation(
        createEphemeralSettings({ 'auth-key': 'test-key' }),
      );

      // Provider config has Synthetic base URL
      const mockProvider = {
        providerConfig: { 'base-url': 'https://api.synthetic.new/v2' },
      };
      getActiveProviderNameMock.mockReturnValue('kimi'); // Name suggests kimi, but config wins
      providerManagerMock.mockReturnValue({
        getProviderByName: vi.fn().mockReturnValue(mockProvider),
      });

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          subscription: { limit: 1000, requests: 100, renewsAt: null },
        }),
      } as Response);
      setGlobal('fetch', fetchMock);

      const quotaSubCommand = registerStatsCommand(
        mockContext,
      ).subCommands?.find((cmd) => cmd.name === 'quota');
      if (quotaSubCommand?.action === undefined)
        throw new Error('Missing quota action');

      await quotaSubCommand.action(mockContext, '');

      const addItemCalls = (
        mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
      ).mock.calls;
      const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
        type: MessageType;
        text?: string;
      };

      // Should detect Synthetic from provider config, not Kimi from name
      expect(lastItem.text).toContain('Synthetic Quota Information');
      expect(lastItem.text).not.toContain('Kimi');

      vi.restoreAllMocks();
    });

    it('should use baseProviderConfig when providerConfig has no base URL', async () => {
      oauthManagerMock.mockReturnValue(null);

      getEphemeralSettingMock.mockImplementation(
        createEphemeralSettings({ 'auth-key': 'test-key' }),
      );

      // Provider has baseProviderConfig with Kimi URL
      const mockProvider = {
        providerConfig: {}, // No baseUrl here
        baseProviderConfig: { 'base-url': 'https://api.moonshot.cn/v1' },
      };
      getActiveProviderNameMock.mockReturnValue('synthetic'); // Name suggests synthetic, but config wins
      providerManagerMock.mockReturnValue({
        getProviderByName: vi.fn().mockReturnValue(mockProvider),
      });

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          available_balance: 100.0,
        }),
      } as Response);
      setGlobal('fetch', fetchMock);

      const quotaSubCommand = registerStatsCommand(
        mockContext,
      ).subCommands?.find((cmd) => cmd.name === 'quota');
      if (quotaSubCommand?.action === undefined)
        throw new Error('Missing quota action');

      await quotaSubCommand.action(mockContext, '');

      const addItemCalls = (
        mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
      ).mock.calls;
      const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
        type: MessageType;
        text?: string;
      };

      // Should detect Kimi from baseProviderConfig, not Synthetic from name
      expect(lastItem.text).toContain('Kimi Quota Information');
      expect(lastItem.text).not.toContain('Synthetic');

      vi.restoreAllMocks();
    });

    it('should fall back to provider name detection only when no config URLs', async () => {
      oauthManagerMock.mockReturnValue(null);

      getEphemeralSettingMock.mockImplementation(
        createEphemeralSettings({ 'auth-key': 'test-key' }),
      );

      // Provider has no config URLs, name-based detection should work
      const mockProvider = {
        providerConfig: {},
        baseProviderConfig: {},
      };
      getActiveProviderNameMock.mockReturnValue('kimi'); // This should be used as fallback
      providerManagerMock.mockReturnValue({
        getProviderByName: vi.fn().mockReturnValue(mockProvider),
      });

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          available_balance: 50.0,
        }),
      } as Response);
      setGlobal('fetch', fetchMock);

      const quotaSubCommand = registerStatsCommand(
        mockContext,
      ).subCommands?.find((cmd) => cmd.name === 'quota');
      if (quotaSubCommand?.action === undefined)
        throw new Error('Missing quota action');

      await quotaSubCommand.action(mockContext, '');

      const addItemCalls = (
        mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
      ).mock.calls;
      const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
        type: MessageType;
        text?: string;
      };

      // Should detect Kimi from provider name (fallback)
      expect(lastItem.text).toContain('Kimi Quota Information');

      vi.restoreAllMocks();
    });

    it('should handle alias-loaded synthetic provider with baseProviderConfig', async () => {
      oauthManagerMock.mockReturnValue(null);

      getEphemeralSettingMock.mockImplementation(
        createEphemeralSettings({ 'auth-key': 'test-key' }),
      );

      // Real-world scenario: alias "synthetic" pointing to baseProviderConfig
      const mockProvider = {
        providerConfig: { 'base-url': undefined },
        baseProviderConfig: { 'base-url': 'https://api.synthetic.new/v2' },
      };
      getActiveProviderNameMock.mockReturnValue('synthetic');
      providerManagerMock.mockReturnValue({
        getProviderByName: vi.fn().mockReturnValue(mockProvider),
      });

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          subscription: { limit: 2000, requests: 500, renewsAt: null },
        }),
      } as Response);
      setGlobal('fetch', fetchMock);

      const quotaSubCommand = registerStatsCommand(
        mockContext,
      ).subCommands?.find((cmd) => cmd.name === 'quota');
      if (quotaSubCommand?.action === undefined)
        throw new Error('Missing quota action');

      await quotaSubCommand.action(mockContext, '');

      const addItemCalls = (
        mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
      ).mock.calls;
      const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
        type: MessageType;
        text?: string;
      };

      // Should detect Synthetic from baseProviderConfig base URL
      expect(lastItem.text).toContain('Synthetic Quota Information');
      expect(lastItem.text).toContain('500/2000 used');

      vi.restoreAllMocks();
    });

    it('should handle alias-loaded kimi provider with baseProviderConfig', async () => {
      oauthManagerMock.mockReturnValue(null);

      getEphemeralSettingMock.mockImplementation(
        createEphemeralSettings({ 'auth-key': 'test-key' }),
      );

      // Real-world scenario: alias "kimi" pointing to baseProviderConfig
      const mockProvider = {
        providerConfig: {},
        baseProviderConfig: { 'base-url': 'https://api.moonshot.cn/v1' },
      };
      getActiveProviderNameMock.mockReturnValue('kimi');
      providerManagerMock.mockReturnValue({
        getProviderByName: vi.fn().mockReturnValue(mockProvider),
      });

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          available_balance: 75.5,
        }),
      } as Response);
      setGlobal('fetch', fetchMock);

      const quotaSubCommand = registerStatsCommand(
        mockContext,
      ).subCommands?.find((cmd) => cmd.name === 'quota');
      if (quotaSubCommand?.action === undefined)
        throw new Error('Missing quota action');

      await quotaSubCommand.action(mockContext, '');

      const addItemCalls = (
        mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
      ).mock.calls;
      const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
        type: MessageType;
        text?: string;
      };

      // Should detect Kimi from baseProviderConfig base URL
      expect(lastItem.text).toContain('Kimi Quota Information');
      expect(lastItem.text).toContain('¥75.5');

      vi.restoreAllMocks();
    });

    it('should detect provider from kebab-case base-url in providerConfig (issue #1828)', async () => {
      oauthManagerMock.mockReturnValue(null);

      getEphemeralSettingMock.mockImplementation(
        createEphemeralSettings({ 'auth-key': 'test-key' }),
      );

      // Use non-detectable provider name to ensure URL-based detection is tested
      const mockProvider = {
        providerConfig: { 'base-url': 'https://api.z.ai/v1' },
      };
      getActiveProviderNameMock.mockReturnValue('custom-zai-alias');
      providerManagerMock.mockReturnValue({
        getProviderByName: vi.fn().mockReturnValue(mockProvider),
      });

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
                number: 10,
                percentage: 20,
                nextResetTime: Date.now() + 3600000,
              },
            ],
            level: 'pro',
          },
          success: true,
        }),
      } as Response);
      setGlobal('fetch', fetchMock);

      const quotaSubCommand = registerStatsCommand(
        mockContext,
      ).subCommands?.find((cmd) => cmd.name === 'quota');
      if (quotaSubCommand?.action === undefined)
        throw new Error('Missing quota action');

      await quotaSubCommand.action(mockContext, '');

      const addItemCalls = (
        mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
      ).mock.calls;
      const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
        type: MessageType;
        text?: string;
      };

      // Should detect Z.ai from kebab-case base-url in providerConfig
      expect(lastItem.text).toContain('Z.ai Quota Information');

      vi.restoreAllMocks();
    });

    it('should detect provider from kebab-case base-url in baseProviderConfig (issue #1828)', async () => {
      oauthManagerMock.mockReturnValue(null);

      getEphemeralSettingMock.mockImplementation(
        createEphemeralSettings({ 'auth-key': 'test-key' }),
      );

      // Use non-detectable provider name to ensure URL-based detection is tested
      const mockProvider = {
        providerConfig: {},
        baseProviderConfig: { 'base-url': 'https://api.synthetic.new/v2' },
      };
      getActiveProviderNameMock.mockReturnValue('my-synthetic-provider');
      providerManagerMock.mockReturnValue({
        getProviderByName: vi.fn().mockReturnValue(mockProvider),
      });

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          subscription: { limit: 1000, requests: 300, renewsAt: null },
        }),
      } as Response);
      setGlobal('fetch', fetchMock);

      const quotaSubCommand = registerStatsCommand(
        mockContext,
      ).subCommands?.find((cmd) => cmd.name === 'quota');
      if (quotaSubCommand?.action === undefined)
        throw new Error('Missing quota action');

      await quotaSubCommand.action(mockContext, '');

      const addItemCalls = (
        mockContext.ui.addItem as Mock<typeof mockContext.ui.addItem>
      ).mock.calls;
      const lastItem = addItemCalls[addItemCalls.length - 1]?.[0] as {
        type: MessageType;
        text?: string;
      };

      // Should detect Synthetic from kebab-case base-url in baseProviderConfig
      expect(lastItem.text).toContain('Synthetic Quota Information');
      expect(lastItem.text).toContain('300/1000 used');

      vi.restoreAllMocks();
    });
  });
});
