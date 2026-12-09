/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Agent } from '@vybestack/llxprt-code-agents';
import { useCommandOwners } from '../../__tests__/command-owner-fixture.js';
import { createMockCommandContext } from '../../__tests__/mockCommandContext.js';
import { createUnconfiguredBuiltinOwners } from '../../__tests__/unconfigured-model-command.js';
import { BuiltinCommandLoader } from '../../__tests__/builtin-loader-fixture.js';
import { CommandService } from '../../services/CommandService.js';
import { createToolFormatCommand } from './toolformatCommand.js';
import type { SlashCommand } from './types.js';

describe('registered tool-format command ownership', () => {
  const owner = useCommandOwners();

  function loader(agent: Agent): BuiltinCommandLoader {
    return new BuiltinCommandLoader(
      {
        ...createUnconfiguredBuiltinOwners(),
        toolFormatCommand: createToolFormatCommand(
          () => agent.toolFormat.getState(),
          (format) => agent.toolFormat.setOverride(format),
        ),
      },
      null,
    );
  }

  async function registered(agent: Agent): Promise<SlashCommand> {
    const registry = await CommandService.create(
      [loader(agent)],
      new AbortController().signal,
    );
    const command = registry
      .getCommands()
      .find((item) => item.name === 'toolformat');
    if (!command?.action)
      throw new Error('Registered tool-format command is unavailable');
    return command;
  }

  async function execute(
    command: SlashCommand,
    args: string,
    decoy: Agent,
  ): Promise<unknown> {
    if (!command.action) throw new Error('Tool-format action is unavailable');
    return command.action(
      createMockCommandContext({ services: { agent: decoy } }),
      args,
    );
  }

  it('keeps independent overrides with the registered owners despite decoy invocation owners', async () => {
    const left = await owner('left');
    const right = await owner('right');
    const leftCommand = await registered(left);
    const rightCommand = await registered(right);
    const results = await Promise.all([
      execute(leftCommand, 'hermes', right),
      execute(rightCommand, 'xml', left),
    ]);
    expect(results).toStrictEqual([
      {
        type: 'message',
        messageType: 'info',
        content: "Tool format override set to 'hermes' for provider 'fake'.",
      },
      {
        type: 'message',
        messageType: 'info',
        content: "Tool format override set to 'xml' for provider 'fake'.",
      },
    ]);
    expect((await left.toolFormat.getState()).override).toBe('hermes');
    expect((await right.toolFormat.getState()).override).toBe('xml');
    const cleared = await execute(leftCommand, 'auto', right);
    expect(cleared).toMatchObject({
      messageType: 'info',
      content:
        "Tool format override cleared for provider 'fake'. Using auto-detection.",
    });
    expect((await left.toolFormat.getState()).override).toBeNull();
    expect((await right.toolFormat.getState()).override).toBe('xml');
  }, 30000);

  it('renders current state from the registered owner without mutating it', async () => {
    const left = await owner('display');
    const right = await owner('decoy');
    await left.toolFormat.setOverride('hermes');
    await right.toolFormat.setOverride('xml');
    const result = await execute(await registered(left), '', right);
    expect(result).toMatchObject({ messageType: 'info' });
    if (
      typeof result !== 'object' ||
      result === null ||
      !('content' in result) ||
      typeof result.content !== 'string'
    )
      throw new Error('Expected display message');
    expect(result.content).toContain(
      'Current tool format: hermes (manual override)',
    );
    expect(result.content).toContain(
      'Structured: openai, anthropic, deepseek, qwen, kimi, gemma',
    );
    expect(result.content).toContain('Text-based: hermes, xml, llama');
    expect((await left.toolFormat.getState()).override).toBe('hermes');
    expect((await right.toolFormat.getState()).override).toBe('xml');
  }, 30000);

  it('rejects unsupported formats without changing either owner', async () => {
    const left = await owner('invalid');
    const right = await owner('unchanged');
    await left.toolFormat.setOverride('hermes');
    await right.toolFormat.setOverride('xml');
    const result = await execute(await registered(left), 'not-a-format', right);
    expect(result).toMatchObject({ messageType: 'error' });
    expect((await left.toolFormat.getState()).override).toBe('hermes');
    expect((await right.toolFormat.getState()).override).toBe('xml');
  }, 30000);

  it('runs the synchronously loaded command through its registered operations', async () => {
    const agent = await owner('sync');
    const command = loader(agent)
      .loadCommandsSync()
      .find((item) => item.name === 'toolformat');
    if (!command) throw new Error('Sync registry did not load toolformat');
    expect(await execute(command, 'kimi', agent)).toMatchObject({
      messageType: 'info',
    });
    expect((await agent.toolFormat.getState()).override).toBe('kimi');
  }, 30000);

  it('does not reroute a closed owner to the surviving invocation owner', async () => {
    const left = await owner('closed');
    const right = await owner('surviving');
    const leftCommand = await registered(left);
    const rightCommand = await registered(right);
    await right.toolFormat.setOverride('xml');
    await left.dispose();
    expect(await execute(leftCommand, 'hermes', right)).toMatchObject({
      messageType: 'error',
    });
    expect((await right.toolFormat.getState()).override).toBe('xml');
    expect(await execute(rightCommand, 'kimi', right)).toMatchObject({
      messageType: 'info',
    });
    expect((await right.toolFormat.getState()).override).toBe('kimi');
    expect(await right.generate('continue after peer disposal')).toContain(
      'reply',
    );
  }, 30000);
});

describe('tool-format OpenAI loopback in an isolated Bun process', () => {
  it('includes unique read_file contents in the native follow-up request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tool-format-loopback-'));
    try {
      const sentinel = `issue4153-${randomUUID()}`;
      await writeFile(join(directory, 'loopback.txt'), sentinel);
      const promptRoot = join(directory, 'prompts');
      const fixture = resolve(
        import.meta.dir,
        'tool-format-loopback.fixtures.ts',
      );
      const repositoryRoot = resolve(import.meta.dir, '../../../../..');
      const result = await new Promise<{
        code: number | null;
        output: string;
        stderr: string;
        timedOut: boolean;
        spawnError: string | undefined;
        signal: NodeJS.Signals | null;
      }>((resolveResult) => {
        const child = spawn(process.execPath, [fixture], {
          cwd: repositoryRoot,
          env: {
            ...process.env,
            ISSUE4153_WORKING_DIR: directory,
            ISSUE4153_SENTINEL: sentinel,
            LLXPRT_PROMPTS_DIR: promptRoot,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        let stderr = '';
        let timedOut = false;
        let spawnError: string | undefined;
        const timeout = setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, 20000);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => (output += chunk));
        child.stderr.on('data', (chunk: string) => (stderr += chunk));
        child.once('error', (error) => {
          spawnError = error.message;
          child.kill('SIGKILL');
        });
        child.once('close', (code, signal) => {
          clearTimeout(timeout);
          resolveResult({ code, output, stderr, timedOut, spawnError, signal });
        });
      });
      if (result.timedOut) throw new Error(`Child timed out: ${result.stderr}`);
      if (result.spawnError)
        throw new Error(`Child spawn failed: ${result.spawnError}`);
      if (result.code !== 0)
        throw new Error(`Child failed (${result.signal}): ${result.stderr}`);
      expect(result.output).toContain('ISSUE4153_LOOPBACK_OK');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30000);
});
