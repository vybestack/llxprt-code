/**
 * @license
 * Copyright 2026 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'bun:test';

const runTmux = process.env.LLXPRT_E2E_TMUX === '1' ? it : it.skip;

function screen(
  contains: string,
  timeoutMs = 10_000,
): { type: string; scope: string; contains: string; timeoutMs: number } {
  return { type: 'waitFor', scope: 'screen', contains, timeoutMs };
}

function key(keyName: string): { type: string; key: string } {
  return { type: 'key', key: keyName };
}

function line(text: string): {
  type: string;
  text: string;
  submitKeys: string[];
} {
  return { type: 'line', text, submitKeys: ['Enter'] };
}

runTmux(
  'keeps a live PTY receiving complete lines across F12 switches and F10',
  () => {
    const root = join(import.meta.dir, '../..');
    const artifacts = process.env.LLXPRT_TMUX_ARTIFACT_DIR ?? tmpdir();
    mkdirSync(artifacts, { recursive: true });
    const dir = mkdtempSync(join(artifacts, 'issue4156-shell-'));
    const home = join(dir, 'home');
    const cwd = join(dir, 'workspace');
    mkdirSync(home);
    mkdirSync(cwd);
    const settings = join(dir, 'settings.json');
    writeFileSync(
      settings,
      JSON.stringify({
        shouldUseNodePtyShell: true,
        ui: { useAlternateBuffer: true, incrementalRendering: true },
      }),
    );
    const script = join(dir, 'script.json');
    const entry =
      process.env.LLXPRT_PTY_TEST_ENTRY ?? join(root, 'packages/cli/index.ts');
    const runtime = process.env.LLXPRT_PTY_TEST_RUNTIME ?? '${bun}';
    writeFileSync(
      script,
      JSON.stringify({
        tmux: { cols: 120, rows: 40, initialWaitMs: 0 },
        startCommand: [
          '/bin/sh',
          '-c',
          'cd "$1" && shift && exec "$@"',
          'pty-fixture',
          cwd,
          'env',
          `HOME=${home}`,
          `LLXPRT_CONFIG_HOME=${join(dir, 'config')}`,
          `LLXPRT_DATA_HOME=${join(dir, 'data')}`,
          `LLXPRT_CACHE_HOME=${join(dir, 'cache')}`,
          `LLXPRT_LOG_HOME=${join(dir, 'log')}`,
          `LLXPRT_AGENTS_HOME=${join(dir, 'agents')}`,
          `LLXPRT_SYSTEM_SETTINGS_PATH=${settings}`,
          `LLXPRT_CODE_WELCOME_CONFIG_PATH=${join(root, 'scripts/fixtures/welcome-completed.json')}`,
          `LLXPRT_FAKE_RESPONSES=${join(root, 'scripts/fixtures/issue4156-transcript-tabs.responses.jsonl')}`,
          'CI=0',
          'CONTINUOUS_INTEGRATION=0',
          'NO_COLOR=true',
          'FORCE_COLOR=0',
          'NODE_OPTIONS=',
          'SHELL=/bin/sh',
          'LLXPRT_CODE_NO_RELAUNCH=true',
          'LLXPRT_CODE_SKIP_TERMINAL_CAPABILITY_DETECTION=true',
          'LLXPRT_CODE_BUILTIN_COMMANDS_ONLY=true',
          runtime,
          entry,
          '--provider',
          'fake',
          '--model',
          'fake-model',
        ],
        steps: [
          screen('Type your message', 30_000),
          screen('◉ Model'),
          key('!'),
          screen('shell mode enabled'),
          line(
            `test -t 0 && stty -echo && printf 'PTY %s\\n' READY && read -r v && printf 'First: <%s>\\n' "$v" && read -r v && if [ "$v" = beta-4156 ]; then printf 'Second: <%s>\\n' "$v"; else printf 'Unexpected input bytes: '; printf '%s' "$v" | od -An -tx1; fi`,
          ),
          screen('esc to cancel'),
          line('alpha-4156'),
          screen('First: <alpha-4156>'),
          screen('Focused'),
          screen('◉ Model'),
          key('F12'),
          screen('◉ All'),
          screen('First: <alpha-4156>'),
          screen('Focused'),
          key('F12'),
          screen('◉ Model'),
          screen('Focused'),
          key('F10'),
          line('beta-4156'),
          screen('shell mode enabled'),
          key('F12'),
          screen('◉ All'),
          screen('Second: <beta-4156>'),
          key('!'),
          line('/quit'),
          { type: 'waitForExit', timeoutMs: 15_000 },
        ],
      }),
    );
    const result = spawnSync(
      process.execPath,
      [
        join(root, 'scripts/tmux-harness.ts'),
        '--script',
        script,
        '--out-dir',
        dir,
      ],
      { cwd: root, encoding: 'utf8', timeout: 110_000 },
    );
    expect({
      error: result.error?.message,
      status: result.status,
      output: result.status === 0 ? undefined : result.stdout + result.stderr,
      artifacts: result.status === 0 ? undefined : dir,
    }).toEqual({
      error: undefined,
      status: 0,
      output: undefined,
      artifacts: undefined,
    });
  },
  120_000,
);
