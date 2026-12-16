/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { CommandOwnerFixture } from '../../__tests__/mockCommandContext.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { installDefinitionRuntimeFixture } from '../../__tests__/definition-runtime-fixture.js';
const definitionFixture = installDefinitionRuntimeFixture();
import { createProfileCommandForTest } from './__tests__/profile-command-test-owner.js';
import { createMockCommandContext } from '../../__tests__/mockCommandContext.js';
import type { SlashCommand } from './types.js';
import { testRegex } from '../../__tests__/regex.js';

const runtimeMocks = {
  saveProfileSnapshot: vi.fn(),
  loadProfileByName: vi.fn(),
  deleteProfileByName: vi.fn(),
  listSavedProfiles: vi.fn(),
  setDefaultProfileName: vi.fn(),
  getActiveProfileName: vi.fn(),
  providerStatus: vi.fn(),
  saveLoadBalancerProfile: vi.fn(),
  getEphemeralSettings: vi.fn(),
};

const agentMocks = {
  setProvider: vi.fn().mockResolvedValue({
    changed: true,
    previousProvider: 'gemini',
    nextProvider: 'openai',
    infoMessages: [],
  }),
};

const tokenStoreMocks = {
  listBuckets: vi.fn(),
};

describe('profileCommand', () => {
  let context: CommandOwnerFixture;
  let profileCommand: SlashCommand;

  beforeEach(async () => {
    vi.clearAllMocks();
    const definitions = definitionFixture();
    for (const name of ['alpha', 'beta'])
      await definitions.profileWrites.saveProfile(name, {
        version: 1,
        provider: 'gemini',
        model: 'fixture',
        modelParams: {},
        ephemeralSettings: {},
      });
    context = createMockCommandContext({
      runtimeApi: runtimeMocks,
      oauthControl: { listBuckets: tokenStoreMocks.listBuckets },
      services: {
        agent: {
          workspace: definitions,
          setProvider: agentMocks.setProvider,
          profiles: { load: runtimeMocks.loadProfileByName },
          saveProfileSnapshot: runtimeMocks.saveProfileSnapshot,
          deleteProfileByName: runtimeMocks.deleteProfileByName,
          setDefaultProfileName: runtimeMocks.setDefaultProfileName,
          getProvider: () => 'gemini',
          getModel: () => 'gemini-1.5-pro',
          mcp: { refresh: async () => {} },
          sessionClient: { publishTools: async () => {} },
        },
      },
    });
    runtimeMocks.listSavedProfiles.mockResolvedValue(['alpha', 'beta']);
    agentMocks.setProvider.mockResolvedValue({
      changed: true,
      previousProvider: 'gemini',
      nextProvider: 'openai',
      infoMessages: [],
    });
    runtimeMocks.providerStatus.mockReturnValue({
      providerName: 'gemini',
      modelName: 'gemini-1.5-pro',
    });
    tokenStoreMocks.listBuckets.mockResolvedValue(['bucket-a', 'bucket-b']);
    profileCommand = createProfileCommandForTest(context);
  });

  afterEach(() => vi.restoreAllMocks());

  const getSubcommand = (name: string) => () =>
    profileCommand.subCommands!.find((cmd) => cmd.name === name)!;

  describe('save subcommand', () => {
    const save = getSubcommand('save');

    it('saves model profile with provided name', async () => {
      await save().action!(context, 'model demo');
      expect(runtimeMocks.saveProfileSnapshot).toHaveBeenCalledWith(
        'demo',
        undefined,
      );
    });

    it('shows usage when no args provided', async () => {
      const result = await save().action!(context, '');
      expect(result).toBeDefined();
      expect(result).toHaveProperty('type', 'message');
      expect(result).toHaveProperty('messageType', 'error');
      const content = (result as { content: string }).content;
      expect(content).toContain('Usage');
    });

    it('shows error for unknown profile type', async () => {
      const result = await save().action!(context, 'unknown myprofile');
      expect(result).toBeDefined();
      expect(result).toHaveProperty('type', 'message');
      expect(result).toHaveProperty('messageType', 'error');
    });
  });

  describe('save model subcommand - quoted profile names', () => {
    const save = getSubcommand('save');

    it('saves a quoted profile name with spaces and undefined auth config', async () => {
      await save().action!(context, 'model "foo bar"');
      expect(runtimeMocks.saveProfileSnapshot).toHaveBeenCalledWith(
        'foo bar',
        undefined,
      );
    });

    it('saves a quoted profile name with spaces followed by bucket args', async () => {
      await save().action!(context, 'model "foo bar" bucket-a bucket-b');
      expect(runtimeMocks.saveProfileSnapshot).toHaveBeenCalledWith('foo bar', {
        auth: { type: 'oauth', buckets: ['bucket-a', 'bucket-b'] },
      });
    });

    it('falls back to unquoted handling when adjacent text follows the closing quote', async () => {
      // Legacy behavior: '"foo"bar' does not match the quoted-name pattern,
      // so the whole '"foo"bar' token becomes parts[1] (the profile name).
      await save().action!(context, 'model "foo"bar');
      expect(runtimeMocks.saveProfileSnapshot).toHaveBeenCalledWith(
        '"foo"bar',
        undefined,
      );
    });

    it('falls back to unquoted/error handling for an empty quoted name', async () => {
      // Legacy behavior: '""' does not match the quoted-name pattern (name
      // must be non-empty), so the empty quoted token is treated as parts[1].
      // validateProfileName allows it, so it is saved as the literal '""'.
      await save().action!(context, 'model ""');
      expect(runtimeMocks.saveProfileSnapshot).toHaveBeenCalledWith(
        '""',
        undefined,
      );
    });
  });

  it('persists {all} as a provider-scoped wildcard rather than a bucket name', async () => {
    await getSubcommand('save')().action!(context, 'model "foo bar" {all}');

    expect(runtimeMocks.saveProfileSnapshot).toHaveBeenCalledWith('foo bar', {
      auth: { type: 'oauth', bucketSelector: 'all' },
    });
  });

  it('rejects {all} when combined with ordered bucket names', async () => {
    const result = await getSubcommand('save')().action!(
      context,
      'model "foo bar" {all} bucket-a',
    );

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
    });
    expect(runtimeMocks.saveProfileSnapshot).not.toHaveBeenCalled();
  });

  describe('load subcommand', () => {
    const load = getSubcommand('load');

    it('loads profile and surfaces info messages', async () => {
      runtimeMocks.loadProfileByName.mockResolvedValue({
        providerName: 'openai',
        modelName: 'gpt-4',
        infoMessages: ['message one'],
        warnings: ['fallback provider used'],
        providerChanged: true,
      });

      const result = await load().action!(context, 'demo');
      expect(runtimeMocks.loadProfileByName).toHaveBeenCalledWith('demo');
      expect(agentMocks.setProvider).not.toHaveBeenCalled();
      expect(result?.type).toBe('message');
      expect(result).toBeDefined();
      expect((result as { content: string }).content).toContain('message one');
      expect((result as { content: string }).content).toContain(
        'fallback provider used',
      );
    });

    it('refreshes Gemini tools after profile load', async () => {
      const setToolsSpy = vi.fn(async () => {});

      const contextWithConfig = createMockCommandContext({
        services: {
          agent: {
            ...context.services.agent,
            mcp: { refresh: setToolsSpy },
          },
        },
      });
      const ownerCommand = createProfileCommandForTest(contextWithConfig);
      const ownerLoad = ownerCommand.subCommands!.find(
        (cmd) => cmd.name === 'load',
      )!;

      runtimeMocks.loadProfileByName.mockResolvedValue({
        providerName: 'openai',
        modelName: 'gpt-4',
        infoMessages: [],
      });

      await ownerLoad.action!(contextWithConfig, 'demo');
      expect(setToolsSpy).toHaveBeenCalled();
    });

    it('rejects a missing agent before loading or switching any provider', async () => {
      const contextWithoutAgent = createMockCommandContext({
        services: {
          agent: null,
        },
      });

      runtimeMocks.loadProfileByName.mockResolvedValue({
        providerName: 'openai',
        modelName: 'gpt-4',
        infoMessages: [],
      });

      const unownedCommand = createProfileCommandForTest(contextWithoutAgent);
      const result = await unownedCommand.subCommands!.find(
        (cmd) => cmd.name === 'load',
      )!.action!(contextWithoutAgent, 'demo');

      expect(result?.type).toBe('message');
      const content = (result as { content: string }).content;
      expect(result).toMatchObject({ messageType: 'error' });
      expect(content).toMatch(/unavailable|restart/i);
      expect(runtimeMocks.loadProfileByName).not.toHaveBeenCalled();
      // The agent facade was never available, so setProvider was never called.
      expect(agentMocks.setProvider).not.toHaveBeenCalled();
    });
  });

  describe('delete subcommand', () => {
    const del = getSubcommand('delete');

    it('deletes named profile', async () => {
      await del().action!(context, 'demo');
      expect(runtimeMocks.deleteProfileByName).toHaveBeenCalledWith('demo');
    });
  });

  describe('set-default subcommand', () => {
    const setDefault = getSubcommand('set-default');

    it('persists default profile name', async () => {
      await setDefault().action!(context, 'alpha');
      expect(runtimeMocks.setDefaultProfileName).toHaveBeenCalledWith('alpha');
    });

    it('clears default when none specified', async () => {
      await setDefault().action!(context, 'none');
      expect(runtimeMocks.setDefaultProfileName).toHaveBeenCalledWith(null);
    });
  });

  describe('list subcommand', () => {
    const list = getSubcommand('list');

    it('opens the profile list dialog', async () => {
      const result = await list().action!(context, '');
      expect(result?.type).toBe('dialog');
      expect((result as { dialog: string }).dialog).toBe('profileList');
    });
  });

  describe('save subcommand - load balancer', () => {
    const save = getSubcommand('save');

    beforeEach(() => {
      runtimeMocks.listSavedProfiles.mockResolvedValue([
        'profile1',
        'profile2',
        'profile3',
      ]);
      runtimeMocks.getEphemeralSettings.mockReturnValue({});
    });

    it('saves load balancer profile with selected profiles', async () => {
      runtimeMocks.saveLoadBalancerProfile.mockResolvedValue(undefined);

      const result = await save().action!(
        context,
        'loadbalancer lb-profile roundrobin profile1 profile2',
      );

      expect(runtimeMocks.saveLoadBalancerProfile).toHaveBeenCalledWith(
        'lb-profile',
        {
          version: 1,
          type: 'loadbalancer',
          policy: 'roundrobin',
          profiles: ['profile1', 'profile2'],
          provider: '',
          model: '',
          modelParams: {},
          ephemeralSettings: {},
        },
      );
      expect(result).toBeDefined();
      expect(result).toHaveProperty('type', 'message');
      expect(result).toHaveProperty(
        'content',
        "Load balancer profile 'lb-profile' saved with 2 profiles (policy: roundrobin)",
      );
    });

    it('requires at least 2 profiles for load balancer', async () => {
      const result = await save().action!(
        context,
        'loadbalancer lb-profile roundrobin profile1',
      );

      expect(result).toBeDefined();
      expect(result).toHaveProperty('type', 'message');
      expect(result).toHaveProperty('messageType', 'error');
      const content = (result as { content: string }).content;
      // Gets usage error since parts.length < 5
      expect(content).toMatch(testRegex('Usage.*roundrobin.*failover', 'i'));
    });

    it('validates profile names exist', async () => {
      runtimeMocks.listSavedProfiles.mockResolvedValue(['profile1']);

      const result = await save().action!(
        context,
        'loadbalancer lb-profile roundrobin profile1 nonexistent',
      );

      expect(result).toBeDefined();
      expect(result).toHaveProperty('type', 'message');
      expect(result).toHaveProperty('messageType', 'error');
      const content = (result as { content: string }).content;
      expect(content).toContain('Profile nonexistent does not exist');
    });

    it('prevents circular references in load balancer profiles', async () => {
      runtimeMocks.listSavedProfiles.mockResolvedValue([
        'profile1',
        'lb-existing',
      ]);
      runtimeMocks.saveLoadBalancerProfile.mockRejectedValue(
        new Error(
          "LoadBalancer profile 'lb-new' cannot reference another LoadBalancer profile 'lb-existing'",
        ),
      );

      const result = await save().action!(
        context,
        'loadbalancer lb-new roundrobin profile1 lb-existing',
      );

      expect(result).toBeDefined();
      expect(result).toHaveProperty('type', 'message');
      expect(result).toHaveProperty('messageType', 'error');
      const content = (result as { content: string }).content;
      expect(content).toContain('cannot reference another LoadBalancer');
    });

    it('handles save errors gracefully', async () => {
      runtimeMocks.saveLoadBalancerProfile.mockRejectedValue(
        new Error('disk full'),
      );

      const result = await save().action!(
        context,
        'loadbalancer lb-profile roundrobin profile1 profile2',
      );

      expect(result).toBeDefined();
      expect(result).toHaveProperty('type', 'message');
      expect(result).toHaveProperty('messageType', 'error');
      const content = (result as { content: string }).content;
      expect(content).toContain('disk full');
    });
  });
});
