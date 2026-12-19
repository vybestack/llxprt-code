/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { Config } from '../config/config.js';
import { SessionSettingsOwner } from '../session/session-settings-owner.js';
import { SettingsService } from '@vybestack/llxprt-code-settings';
import type {
  ServerContentEvent,
  ServerAgentStreamEvent,
  ServerToolCallRequestEvent,
} from '../core/turn.js';
import { AgentEventType } from '../core/turn.js';
import * as loggers from '../telemetry/loggers.js';
import { LoopType } from '../telemetry/types.js';
import type { LoopDetectionVerdict } from './loopDetectionService.js';
import { LoopDetectionService } from './loopDetectionService.js';

void vi.mock('../telemetry/loggers.js', () => ({
  logLoopDetected: vi.fn(),
}));

const DEFAULT_TOOL_CALL_LOOP_THRESHOLD = 50;
const DEFAULT_CONTENT_LOOP_THRESHOLD = 50;
const CONTENT_CHUNK_SIZE = 50;

describe('LoopDetectionService', () => {
  let service: LoopDetectionService;
  let mockConfig: Config;
  let settingsOwner: SessionSettingsOwner;

  beforeEach(() => {
    mockConfig = new Config({
      sessionId: 'loop-policy',
      targetDir: process.cwd(),
      model: 'test',
      debugMode: false,
    });
    settingsOwner = new SessionSettingsOwner(new SettingsService());
    settingsOwner.bindTelemetry(mockConfig);
    service = new LoopDetectionService(
      mockConfig,
      () => settingsOwner.readLoopDetectionPolicy(),
      () => settingsOwner.telemetry,
    );
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await settingsOwner.dispose();
    await mockConfig.dispose();
  });

  const createToolCallRequestEvent = (
    name: string,
    args: Record<string, unknown>,
  ): ServerToolCallRequestEvent => ({
    type: AgentEventType.ToolCallRequest,
    value: {
      name,
      args,
      callId: 'test-id',
      isClientInitiated: false,
      prompt_id: 'test-prompt-id',
    },
  });

  const createContentEvent = (content: string): ServerContentEvent => ({
    type: AgentEventType.Content,
    value: content,
  });

  const createRepetitiveContent = (id: number, length: number): string => {
    const baseString = `This is a unique sentence, id=${id}. `;
    let content = '';
    while (content.length < length) {
      content += baseString;
    }
    return content.slice(0, length);
  };

  describe('Tool Call Loop Detection', () => {
    it(`should not detect a loop for fewer than DEFAULT_TOOL_CALL_LOOP_THRESHOLD identical calls`, () => {
      const event = createToolCallRequestEvent('testTool', { param: 'value' });
      for (let i = 0; i < DEFAULT_TOOL_CALL_LOOP_THRESHOLD - 1; i++) {
        expect(service.addAndCheck(event)).toBe(false);
      }
      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it(`should detect a loop on the DEFAULT_TOOL_CALL_LOOP_THRESHOLD-th identical call`, () => {
      const event = createToolCallRequestEvent('testTool', { param: 'value' });
      for (let i = 0; i < DEFAULT_TOOL_CALL_LOOP_THRESHOLD - 1; i++) {
        service.addAndCheck(event);
      }
      expect(service.addAndCheck(event)).toBe(true);
      expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    });

    it('should detect a loop on subsequent identical calls', () => {
      const event = createToolCallRequestEvent('testTool', { param: 'value' });
      for (let i = 0; i < DEFAULT_TOOL_CALL_LOOP_THRESHOLD; i++) {
        service.addAndCheck(event);
      }
      expect(service.addAndCheck(event)).toBe(true);
      expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    });

    it('should not detect a loop for different tool calls', () => {
      // Issue #4155: a call pattern that genuinely repeats (here a 3-call
      // lap) is now detected as a repeating sequence, so this keeps the
      // original intent — distinct, non-repeating calls stay quiet — by
      // varying each call instead of cycling a fixed lap.
      const eventFor = (index: number): ServerToolCallRequestEvent =>
        createToolCallRequestEvent('testTool', { param: `value${index}` });

      for (let i = 0; i < DEFAULT_TOOL_CALL_LOOP_THRESHOLD - 2; i++) {
        expect(service.addAndCheck(eventFor(i * 3))).toBe(false);
        expect(service.addAndCheck(eventFor(i * 3 + 1))).toBe(false);
        expect(service.addAndCheck(eventFor(i * 3 + 2))).toBe(false);
      }
    });

    it('should not reset tool call counter for other event types', () => {
      const toolCallEvent = createToolCallRequestEvent('testTool', {
        param: 'value',
      });
      const otherEvent = {
        type: 'thought',
      } as unknown as ServerAgentStreamEvent;

      // Send events just below the threshold
      for (let i = 0; i < DEFAULT_TOOL_CALL_LOOP_THRESHOLD - 1; i++) {
        expect(service.addAndCheck(toolCallEvent)).toBe(false);
      }

      // Send a different event type
      expect(service.addAndCheck(otherEvent)).toBe(false);

      // Send the tool call event again, which should now trigger the loop
      expect(service.addAndCheck(toolCallEvent)).toBe(true);
      expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    });
  });

  describe('Content Loop Detection', () => {
    const generateRandomString = (length: number) => {
      let result = '';
      const characters =
        'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      const charactersLength = characters.length;
      for (let i = 0; i < length; i++) {
        result += characters.charAt(
          Math.floor(Math.random() * charactersLength),
        );
      }
      return result;
    };

    it('should not detect a loop for random content', () => {
      service.reset('');
      for (let i = 0; i < 1000; i++) {
        const content = generateRandomString(10);
        const isLoop = service.addAndCheck(createContentEvent(content));
        expect(isLoop).toBe(false);
      }
      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should detect a loop when a chunk of content repeats consecutively', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      let isLoop = false;
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD; i++) {
        isLoop = service.addAndCheck(createContentEvent(repeatedContent));
      }
      expect(isLoop).toBe(true);
      expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    });

    it('should not detect a loop if repetitions are very far apart', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);
      const fillerContent = generateRandomString(500);

      let isLoop = false;
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD; i++) {
        isLoop = service.addAndCheck(createContentEvent(repeatedContent));
        isLoop = service.addAndCheck(createContentEvent(fillerContent));
      }
      expect(isLoop).toBe(false);
      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    function feedUntilLoop(
      service: LoopDetectionService,
      pattern: string,
      maxIterations: number,
    ): boolean {
      let isLoop = false;
      for (let i = 0; i < maxIterations; i++) {
        isLoop = service.addAndCheck(createContentEvent(pattern));
        if (isLoop) break;
      }
      return isLoop;
    }

    function loopDetectionConfig(threshold: number): void {
      settingsOwner.writeUserParameter('contentLoopThreshold', threshold);
    }

    it('should detect a loop with longer repeating patterns (e.g. ~150 chars)', () => {
      service.reset('');
      const longPattern = createRepetitiveContent(1, 150);
      expect(longPattern.length).toBe(150);

      const isLoop = feedUntilLoop(
        service,
        longPattern,
        DEFAULT_CONTENT_LOOP_THRESHOLD + 2,
      );
      expect(isLoop).toBe(true);
      expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    });

    it('should detect the specific user-provided loop example', () => {
      // Use a low threshold so that the longer pattern (>50 chars) is detected
      // within the maxAllowedDistance window (CONTENT_CHUNK_SIZE * 5 = 250).
      // With threshold=3, we need 3 matching 50-char chunks; a 143-char repeating
      // pattern produces average chunk distance ~143 which is <= 250.
      loopDetectionConfig(3);
      service = new LoopDetectionService(
        mockConfig,
        () => settingsOwner.readLoopDetectionPolicy(),
        () => settingsOwner.telemetry,
      );
      service.reset('');
      const userPattern = `I will not output any text.
  I will just end the turn.
  I am done.
  I will not do anything else.
  I will wait for the user's next command.
`;

      const isLoop = feedUntilLoop(service, userPattern, 20);
      expect(isLoop).toBe(true);
      expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    });

    it('should detect the second specific user-provided loop example', () => {
      // Use a low threshold so that the longer pattern (~100 chars) is detected
      // within the maxAllowedDistance window (CONTENT_CHUNK_SIZE * 5 = 250).
      // With threshold=3, average chunk distance ~103 which is <= 250.
      loopDetectionConfig(3);
      service = new LoopDetectionService(
        mockConfig,
        () => settingsOwner.readLoopDetectionPolicy(),
        () => settingsOwner.telemetry,
      );
      service.reset('');
      const userPattern =
        'I have added all the requested logs and verified the test file. I will now mark the task as complete.\n  ';

      const isLoop = feedUntilLoop(service, userPattern, 20);
      expect(isLoop).toBe(true);
      expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    });

    it('should detect a loop of alternating short phrases', () => {
      service.reset('');
      const alternatingPattern = 'Thinking... Done. ';

      // Needs more iterations because the pattern is short relative to chunk size,
      // so it takes a few slides of the window to find the exact alignment.
      const isLoop = feedUntilLoop(
        service,
        alternatingPattern,
        DEFAULT_CONTENT_LOOP_THRESHOLD * 3,
      );
      expect(isLoop).toBe(true);
      expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    });

    it('should detect a loop of repeated complex thought processes', () => {
      service.reset('');
      const thoughtPattern =
        'I need to check the file. The file does not exist. I will create the file. ';

      const isLoop = feedUntilLoop(
        service,
        thoughtPattern,
        DEFAULT_CONTENT_LOOP_THRESHOLD + 5,
      );
      expect(isLoop).toBe(true);
      expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    });
  });

  describe('Content Loop Detection with Code Blocks', () => {
    it('should not detect a loop when repetitive content is inside a code block', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      service.addAndCheck(createContentEvent('```\n'));

      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD; i++) {
        const isLoop = service.addAndCheck(createContentEvent(repeatedContent));
        expect(isLoop).toBe(false);
      }

      const isLoop = service.addAndCheck(createContentEvent('\n```'));
      expect(isLoop).toBe(false);
      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should not detect loops when content transitions into a code block', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      // Add some repetitive content outside of code block
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 2; i++) {
        service.addAndCheck(createContentEvent(repeatedContent));
      }

      // Now transition into a code block - this should prevent loop detection
      // even though we were already close to the threshold
      const codeBlockStart = '```javascript\n';
      const isLoop = service.addAndCheck(createContentEvent(codeBlockStart));
      expect(isLoop).toBe(false);

      // Continue adding repetitive content inside the code block - should not trigger loop
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD; i++) {
        const isLoopInside = service.addAndCheck(
          createContentEvent(repeatedContent),
        );
        expect(isLoopInside).toBe(false);
      }

      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should skip loop detection when already inside a code block (this.inCodeBlock)', () => {
      service.reset('');

      // Start with content that puts us inside a code block
      service.addAndCheck(createContentEvent('Here is some code:\n```\n'));

      // Verify we are now inside a code block and any content should be ignored for loop detection
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD + 5; i++) {
        const isLoop = service.addAndCheck(createContentEvent(repeatedContent));
        expect(isLoop).toBe(false);
      }

      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should correctly track inCodeBlock state with multiple fence transitions', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      // Outside code block - should track content
      service.addAndCheck(createContentEvent('Normal text '));

      // Enter code block (1 fence) - should stop tracking
      const enterResult = service.addAndCheck(createContentEvent('```\n'));
      expect(enterResult).toBe(false);

      // Inside code block - should not track loops
      for (let i = 0; i < 5; i++) {
        const insideResult = service.addAndCheck(
          createContentEvent(repeatedContent),
        );
        expect(insideResult).toBe(false);
      }

      // Exit code block (2nd fence) - should reset tracking but still return false
      const exitResult = service.addAndCheck(createContentEvent('```\n'));
      expect(exitResult).toBe(false);

      // Enter code block again (3rd fence) - should stop tracking again
      const reenterResult = service.addAndCheck(
        createContentEvent('```python\n'),
      );
      expect(reenterResult).toBe(false);

      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should detect a loop when repetitive content is outside a code block', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      service.addAndCheck(createContentEvent('```'));
      service.addAndCheck(createContentEvent('\nsome code\n'));
      service.addAndCheck(createContentEvent('```'));

      let isLoop = false;
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD; i++) {
        isLoop = service.addAndCheck(createContentEvent(repeatedContent));
      }
      expect(isLoop).toBe(true);
      expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    });

    it('should handle content with multiple code blocks and no loops', () => {
      service.reset('');
      service.addAndCheck(createContentEvent('```\ncode1\n```'));
      service.addAndCheck(createContentEvent('\nsome text\n'));
      const isLoop = service.addAndCheck(createContentEvent('```\ncode2\n```'));

      expect(isLoop).toBe(false);
      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should handle content with mixed code blocks and looping text', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      service.addAndCheck(createContentEvent('```'));
      service.addAndCheck(createContentEvent('\ncode1\n'));
      service.addAndCheck(createContentEvent('```'));

      let isLoop = false;
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD; i++) {
        isLoop = service.addAndCheck(createContentEvent(repeatedContent));
      }

      expect(isLoop).toBe(true);
      expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    });

    it('should not detect a loop for a long code block with some repeating tokens', () => {
      service.reset('');
      const repeatingTokens =
        'for (let i = 0; i < 10; i++) { console.log(i); }';

      service.addAndCheck(createContentEvent('```\n'));

      for (let i = 0; i < 20; i++) {
        const isLoop = service.addAndCheck(createContentEvent(repeatingTokens));
        expect(isLoop).toBe(false);
      }

      const isLoop = service.addAndCheck(createContentEvent('\n```'));
      expect(isLoop).toBe(false);
      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should reset tracking when a code fence is found', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
        service.addAndCheck(createContentEvent(repeatedContent));
      }

      // This should not trigger a loop because of the reset
      service.addAndCheck(createContentEvent('```'));

      // We are now in a code block, so loop detection should be off.
      // Let's add the repeated content again, it should not trigger a loop.
      let isLoop = false;
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD; i++) {
        isLoop = service.addAndCheck(createContentEvent(repeatedContent));
        expect(isLoop).toBe(false);
      }

      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });
    it('should reset tracking when a table is detected', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
        service.addAndCheck(createContentEvent(repeatedContent));
      }

      // This should reset tracking and not trigger a loop
      service.addAndCheck(createContentEvent('| Column 1 | Column 2 |'));

      // Add more repeated content after table - should not trigger loop
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
        const isLoop = service.addAndCheck(createContentEvent(repeatedContent));
        expect(isLoop).toBe(false);
      }

      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should reset tracking when a list item is detected', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
        service.addAndCheck(createContentEvent(repeatedContent));
      }

      // This should reset tracking and not trigger a loop
      service.addAndCheck(createContentEvent('* List item'));

      // Add more repeated content after list - should not trigger loop
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
        const isLoop = service.addAndCheck(createContentEvent(repeatedContent));
        expect(isLoop).toBe(false);
      }

      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should reset tracking when a heading is detected', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
        service.addAndCheck(createContentEvent(repeatedContent));
      }

      // This should reset tracking and not trigger a loop
      service.addAndCheck(createContentEvent('## Heading'));

      // Add more repeated content after heading - should not trigger loop
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
        const isLoop = service.addAndCheck(createContentEvent(repeatedContent));
        expect(isLoop).toBe(false);
      }

      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should reset tracking when a blockquote is detected', () => {
      service.reset('');
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
        service.addAndCheck(createContentEvent(repeatedContent));
      }

      // This should reset tracking and not trigger a loop
      service.addAndCheck(createContentEvent('> Quote text'));

      // Add more repeated content after blockquote - should not trigger loop
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
        const isLoop = service.addAndCheck(createContentEvent(repeatedContent));
        expect(isLoop).toBe(false);
      }

      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should reset tracking for various list item formats', () => {
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      // Test different list formats - make sure they start at beginning of line
      const listFormats = [
        '* Bullet item',
        '- Dash item',
        '+ Plus item',
        '1. Numbered item',
        '42. Another numbered item',
      ];

      listFormats.forEach((listFormat, index) => {
        service.reset('');

        // Build up to near threshold
        for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
          service.addAndCheck(createContentEvent(repeatedContent));
        }

        // Reset should occur with list item - add newline to ensure it starts at beginning
        service.addAndCheck(createContentEvent('\n' + listFormat));

        // Should not trigger loop after reset - use different content to avoid any cached state issues
        const newRepeatedContent = createRepetitiveContent(
          index + 100,
          CONTENT_CHUNK_SIZE,
        );
        for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
          const isLoop = service.addAndCheck(
            createContentEvent(newRepeatedContent),
          );
          expect(isLoop).toBe(false);
        }
      });

      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should reset tracking for various table formats', () => {
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      const tableFormats = [
        '| Column 1 | Column 2 |',
        '|---|---|',
        '|++|++|',
        '+---+---+',
      ];

      tableFormats.forEach((tableFormat, index) => {
        service.reset('');

        // Build up to near threshold
        for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
          service.addAndCheck(createContentEvent(repeatedContent));
        }

        // Reset should occur with table format - add newline to ensure it starts at beginning
        service.addAndCheck(createContentEvent('\n' + tableFormat));

        // Should not trigger loop after reset - use different content to avoid any cached state issues
        const newRepeatedContent = createRepetitiveContent(
          index + 200,
          CONTENT_CHUNK_SIZE,
        );
        for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
          const isLoop = service.addAndCheck(
            createContentEvent(newRepeatedContent),
          );
          expect(isLoop).toBe(false);
        }
      });

      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should reset tracking for various heading levels', () => {
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

      const headingFormats = [
        '# H1 Heading',
        '## H2 Heading',
        '### H3 Heading',
        '#### H4 Heading',
        '##### H5 Heading',
        '###### H6 Heading',
      ];

      headingFormats.forEach((headingFormat, index) => {
        service.reset('');

        // Build up to near threshold
        for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
          service.addAndCheck(createContentEvent(repeatedContent));
        }

        // Reset should occur with heading - add newline to ensure it starts at beginning
        service.addAndCheck(createContentEvent('\n' + headingFormat));

        // Should not trigger loop after reset - use different content to avoid any cached state issues
        const newRepeatedContent = createRepetitiveContent(
          index + 300,
          CONTENT_CHUNK_SIZE,
        );
        for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD - 1; i++) {
          const isLoop = service.addAndCheck(
            createContentEvent(newRepeatedContent),
          );
          expect(isLoop).toBe(false);
        }
      });

      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty content', () => {
      const event = createContentEvent('');
      expect(service.addAndCheck(event)).toBe(false);
    });
  });

  describe('Divider Content Detection', () => {
    it('should not detect a loop for repeating divider-like content', () => {
      service.reset('');
      const dividerContent = '-'.repeat(CONTENT_CHUNK_SIZE);
      let isLoop = false;
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD + 5; i++) {
        isLoop = service.addAndCheck(createContentEvent(dividerContent));
        expect(isLoop).toBe(false);
      }
      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });

    it('should not detect a loop for repeating complex box-drawing dividers', () => {
      service.reset('');
      const dividerContent = '╭─'.repeat(CONTENT_CHUNK_SIZE / 2);
      let isLoop = false;
      for (let i = 0; i < DEFAULT_CONTENT_LOOP_THRESHOLD + 5; i++) {
        isLoop = service.addAndCheck(createContentEvent(dividerContent));
        expect(isLoop).toBe(false);
      }
      expect(loggers.logLoopDetected).not.toHaveBeenCalled();
    });
  });

  describe('Reset Functionality', () => {
    it('tool call should reset content count', () => {
      const contentEvent = createContentEvent('Some content.');
      const toolEvent = createToolCallRequestEvent('testTool', {
        param: 'value',
      });
      for (let i = 0; i < 9; i++) {
        service.addAndCheck(contentEvent);
      }

      service.addAndCheck(toolEvent);

      // Should start fresh
      expect(service.addAndCheck(createContentEvent('Fresh content.'))).toBe(
        false,
      );
    });
  });

  describe('General Behavior', () => {
    it('should return false for unhandled event types', () => {
      const otherEvent = {
        type: 'unhandled_event',
      } as unknown as ServerAgentStreamEvent;
      expect(service.addAndCheck(otherEvent)).toBe(false);
      expect(service.addAndCheck(otherEvent)).toBe(false);
    });
  });
});
describe('LoopDetectionService sequence detection (issue #4155)', () => {
  let service: LoopDetectionService;
  let mockConfig: Config;
  let settingsOwner: SessionSettingsOwner;

  beforeEach(() => {
    mockConfig = new Config({
      sessionId: 'loop-sequence',
      targetDir: process.cwd(),
      model: 'test',
      debugMode: false,
    });
    settingsOwner = new SessionSettingsOwner(new SettingsService());
    settingsOwner.bindTelemetry(mockConfig);
    service = new LoopDetectionService(
      mockConfig,
      () => settingsOwner.readLoopDetectionPolicy(),
      () => settingsOwner.telemetry,
    );
    service.reset('test-prompt');
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await settingsOwner.dispose();
    await mockConfig.dispose();
  });

  const tool = (
    name: string,
    args: Record<string, unknown>,
  ): ServerAgentStreamEvent => ({
    type: AgentEventType.ToolCallRequest,
    value: {
      name,
      args,
      callId: 'test-id',
      isClientInitiated: false,
      prompt_id: 'test-prompt-id',
    },
  });

  const lapOfEight = [
    ['read_file', { file_path: '/a' }],
    ['search_file_content', { pattern: 'alpha' }],
    ['read_file', { file_path: '/b' }],
    ['search_file_content', { pattern: 'beta' }],
    ['read_file', { file_path: '/c' }],
    ['replace', { file_path: '/a', old_string: 'x', new_string: 'y' }],
    ['run_shell_command', { command: 'bun test' }],
    ['read_file', { file_path: '/d' }],
  ] as const;

  const feedLap = (
    lap: ReadonlyArray<readonly [string, Record<string, unknown>]>,
  ): LoopDetectionVerdict[] => {
    const verdicts: LoopDetectionVerdict[] = [];
    for (const [name, args] of lap) {
      verdicts.push(service.check(tool(name, args)));
    }
    return verdicts;
  };

  it('trips a period-8 loop after two full laps and nudges first', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    expect(feedLap(lapOfEight).some((v) => v.loopDetected)).toBe(false);
    const firstDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(firstDetection).toBeDefined();
    expect(firstDetection?.stopRun).toBe(false);
    expect(firstDetection?.nudgeText).toContain('Loop detected');
    expect(firstDetection?.nudgeText).toContain('read_file');
    expect(firstDetection?.nudgeText).toContain('search_file_content');
    expect(firstDetection?.nudgeText).toContain('file_path=');
    // Nudged loops are observable: the first detection already logs.
    expect(loggers.logLoopDetected).toHaveBeenCalledTimes(1);
    // The orchestrator consumes the pending nudge exactly once.
    expect(service.consumePendingNudge()).toBe(firstDetection?.nudgeText);
    expect(service.consumePendingNudge()).toBeUndefined();
  });

  it('caps nudge argument rendering and renders objects compactly', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // Four 500-char argument values: each rendered value is capped at 80
    // chars, so the ellipsis proves the per-value cap even though the
    // whole summary stays under the 600-char cap.
    const longValue = 'x'.repeat(500);
    const lap = [
      ['read_file', { file_path: longValue }],
      ['run_shell_command', { command: longValue }],
      ['replace', { file_path: longValue, options: { nested: true } }],
      ['search_file_content', { pattern: longValue }],
    ] as const;
    feedLap(lap);
    const detection = feedLap(lap).find((v) => v.loopDetected);
    expect(detection?.nudgeText).toBeDefined();
    const nudgeText = detection?.nudgeText ?? '';
    expect(nudgeText).not.toContain(longValue);
    // The ellipsis comes from the 80-char per-value cap, not the
    // 600-char summary cap: the whole nudge stays under 700 chars.
    expect(nudgeText).toContain('…');
    expect(nudgeText.length).toBeLessThanOrEqual(700);
  });

  it('does not trip after a single lap', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    expect(feedLap(lapOfEight).some((v) => v.loopDetected)).toBe(false);
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();
  });

  it('does not trip a pure A,B,A,B alternation', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    const lap = [
      ['read_file', { file_path: '/a' }],
      ['run_shell_command', { command: 'bun test' }],
    ] as const;
    // Six calls: every fitting period (2, 3) has a p-call lap of one
    // distinct key, so the trailing-lap rule keeps it quiet. From seven
    // calls on, a fitting period (p = 4, 5, 6) carries a distinct-key lap
    // and the detector classifies the stream as a repeating sequence.
    for (let round = 0; round < 3; round++) {
      expect(feedLap(lap).every((v) => !v.loopDetected)).toBe(true);
    }
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();
  });

  it('does not trip a period-2 alternation in isolation (p=2 excluded by the floor)', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    settingsOwner.writeUserParameter('toolCallCycleMaxPeriod', 2);
    // The review's false positive under p = 2: after four calls the run is
    // >= 2p, but the 4-call window is below the 6-call significance floor,
    // so the pattern never trips. (With the full period range the same
    // four calls also fit p = 4, where the two-call lap A,B is the single
    // distinct-key case; that exclusion predates the floor.)
    const lap = [
      ['read_file', { file_path: '/a' }],
      ['run_shell_command', { command: 'bun test' }],
    ] as const;
    for (let round = 0; round < 3; round++) {
      expect(feedLap(lap).every((v) => !v.loopDetected)).toBe(true);
    }
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();
  });

  it('trips a period-3 pattern at six calls (window at the significance floor)', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // A,B,C twice: 2*p = 6 meets the floor exactly.
    const lap = [
      ['read_file', { file_path: '/a' }],
      ['run_shell_command', { command: 'bun test' }],
      ['replace', { file_path: '/a', old_string: 'x', new_string: 'y' }],
    ] as const;
    feedLap(lap);
    const detection = feedLap(lap).find((v) => v.loopDetected);
    expect(detection).toBeDefined();
    expect(detection?.stopRun).toBe(false);
  });

  it('trips a period-5 sequence whose 10-call window clears the significance floor', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // A,B,C,D,E twice: 2*p = 10 >= 6, so a period-5 pattern still trips
    // even though its period alone is small.
    const lap = [
      ['read_file', { file_path: '/a' }],
      ['run_shell_command', { command: 'bun test' }],
      ['replace', { file_path: '/a', old_string: 'x', new_string: 'y' }],
      ['search_file_content', { pattern: 'alpha' }],
      ['read_file', { file_path: '/b' }],
    ] as const;
    feedLap(lap);
    const detection = feedLap(lap).find((v) => v.loopDetected);
    expect(detection).toBeDefined();
    expect(detection?.stopRun).toBe(false);
  });

  it('does not trip when one argument changes in the second lap', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    const mutatedLap = lapOfEight.map(([name, args], index) =>
      index === 3
        ? (['search_file_content', { pattern: 'gamma' }] as const)
        : ([name, args] as const),
    );
    feedLap(lapOfEight);
    expect(feedLap(mutatedLap).some((v) => v.loopDetected)).toBe(false);
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();
  });

  it('matches keys regardless of argument key order', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // The second lap writes the same arguments with the object keys
    // reordered; only sorted-key serialization can match them. The lap
    // clears the 6-call significance floor (p=2 alone does not trip).
    const lap = [
      ['read_file', { file_path: '/a', offset: 1 }],
      ['run_shell_command', { command: 'bun test' }],
      ['replace', { file_path: '/a', old_string: 'x', new_string: 'y' }],
    ] as const;
    const reorderedLap = [
      ['read_file', { offset: 1, file_path: '/a' }],
      ['run_shell_command', { command: 'bun test' }],
      ['replace', { old_string: 'x', new_string: 'y', file_path: '/a' }],
    ] as const;
    feedLap(lap);
    const detection = feedLap(reorderedLap).find((v) => v.loopDetected);
    expect(detection).toBeDefined();
    expect(detection?.nudgeText).toContain('read_file');
  });

  it('stops the run on the second sequence detection in the same prompt', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // Detection 1 (nudge) trips at lap 2 and clears the window, so a fresh
    // two laps are needed for detection 2, which stops the run.
    feedLap(lapOfEight);
    feedLap(lapOfEight);
    feedLap(lapOfEight);
    const stopVerdict = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(stopVerdict?.stopRun).toBe(true);
    expect(stopVerdict?.nudgeText).toBeUndefined();
    expect(loggers.logLoopDetected).toHaveBeenCalledWith(
      mockConfig,
      expect.objectContaining({
        'event.name': 'loop_detected',
        loop_type: LoopType.REPEATING_TOOL_CALL_SEQUENCE,
      }),
      settingsOwner.telemetry,
    );
  });

  it('stops on first detection when toolCallCycleNudge is false', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    settingsOwner.writeUserParameter('toolCallCycleNudge', false);
    feedLap(lapOfEight);
    const firstDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(firstDetection).toBeDefined();
    expect(firstDetection?.stopRun).toBe(true);
    expect(firstDetection?.nudgeText).toBeUndefined();
  });

  it('disables sequence detection with toolCallCycleMaxPeriod -1', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    settingsOwner.writeUserParameter('toolCallCycleMaxPeriod', -1);
    for (let lap = 0; lap < 6; lap++) {
      expect(feedLap(lapOfEight).some((v) => v.loopDetected)).toBe(false);
    }
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();
  });

  it('clears everything on reset', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // Detection 1 fires at the second lap, so the reset has real state to
    // clear (window emptied mid-prompt, sequenceDetections = 1).
    feedLap(lapOfEight);
    const firstDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(firstDetection).toBeDefined();
    expect(firstDetection?.stopRun).toBe(false);
    service.reset('prompt-2');
    // The reset detector owes a full two laps again: one lap stays quiet
    // and the second trips as a fresh first detection (nudge verdict),
    // because reset clears both the window and the detection count.
    expect(feedLap(lapOfEight).some((v) => v.loopDetected)).toBe(false);
    const postResetDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(postResetDetection).toBeDefined();
    expect(postResetDetection?.stopRun).toBe(false);
    expect(postResetDetection?.nudgeText).toBeDefined();
  });

  it('round-trips cycle state through checkpoint/restore', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    feedLap(lapOfEight);
    const snapshot = service.checkpoint();
    const firstDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(firstDetection).toBeDefined();
    expect(firstDetection?.stopRun).toBe(false);
    service.restore(snapshot);
    // The restored attempt still owes the prompt a first-nudge: re-feeding
    // the second lap after restore must trip as the first detection, not the
    // second (the abandoned attempt's detection count must not survive).
    const restoredDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(restoredDetection).toBeDefined();
    expect(restoredDetection?.stopRun).toBe(false);
  });

  it('restores a post-detection snapshot so the next detection is a stop', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', -1);
    // Lap 1 + lap 2: detection 1 fires (nudge verdict) and clears the
    // window, leaving sequenceDetections = 1 on the live detector.
    feedLap(lapOfEight);
    const firstDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(firstDetection?.stopRun).toBe(false);
    const postDetection = service.checkpoint();
    // Partially feed lap 3 so the live state diverges, then roll back to
    // the post-detection snapshot.
    feedLap(lapOfEight.slice(0, 4));
    service.restore(postDetection);
    // The restored window is empty (the detection cleared it), so two
    // fresh laps are needed. sequenceDetections survived the rollback as 1,
    // so the next detection is the second one, which stops the run instead
    // of nudging. (Dropping the sequenceDetections line from restore()
    // resets it to 0 and this assertion flips to stopRun false.)
    feedLap(lapOfEight);
    const nextDetection = feedLap(lapOfEight).find((v) => v.loopDetected);
    expect(nextDetection).toBeDefined();
    expect(nextDetection?.stopRun).toBe(true);
  });

  it('stops on the 6th identical call with a lowered period-1 threshold', () => {
    settingsOwner.writeUserParameter('toolCallLoopThreshold', 6);
    for (let i = 0; i < 5; i++) {
      const verdict = service.check(tool('testTool', { param: 'value' }));
      expect(verdict.loopDetected).toBe(false);
      expect(verdict.stopRun).toBe(false);
    }
    const verdict = service.check(tool('testTool', { param: 'value' }));
    expect(verdict.loopDetected).toBe(true);
    expect(verdict.stopRun).toBe(true);
    expect(verdict.nudgeText).toBeUndefined();
    expect(loggers.logLoopDetected).toHaveBeenCalledWith(
      mockConfig,
      expect.objectContaining({
        'event.name': 'loop_detected',
        loop_type: LoopType.CONSECUTIVE_IDENTICAL_TOOL_CALLS,
      }),
      settingsOwner.telemetry,
    );
  });
});

describe('LoopDetectionService Max Turns Detection', () => {
  let service: LoopDetectionService;
  let mockConfig: Config;
  let settingsOwner: SessionSettingsOwner;
  let abortController: AbortController;

  beforeEach(() => {
    mockConfig = new Config({
      sessionId: 'loop-turns',
      targetDir: process.cwd(),
      model: 'test',
      debugMode: false,
    });
    settingsOwner = new SessionSettingsOwner(new SettingsService());
    settingsOwner.bindTelemetry(mockConfig);
    settingsOwner.writeUserParameter('maxTurnsPerPrompt', 200);
    service = new LoopDetectionService(
      mockConfig,
      () => settingsOwner.readLoopDetectionPolicy(),
      () => settingsOwner.telemetry,
    );
    service.reset('test-prompt');
    abortController = new AbortController();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await settingsOwner.dispose();
    await mockConfig.dispose();
  });

  const advanceTurns = async (count: number) => {
    for (let i = 0; i < count; i++) {
      await service.turnStarted(abortController.signal);
    }
  };

  it('should detect max turns exceeded when limit is reached', async () => {
    // Set max turns to 50 for testing
    settingsOwner.writeUserParameter('maxTurnsPerPrompt', 50);

    // Advance to just before the limit
    await advanceTurns(49);
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();

    // One more turn should trigger the limit
    const result = await service.turnStarted(abortController.signal);
    expect(result).toBe(true);
    expect(loggers.logLoopDetected).toHaveBeenCalledWith(
      mockConfig,
      expect.objectContaining({
        'event.name': 'loop_detected',
        loop_type: LoopType.MAX_TURNS_EXCEEDED,
      }),
      settingsOwner.telemetry,
    );
  });

  it('should not trigger max turns when set to -1 (unlimited)', async () => {
    // Set max turns to -1 for unlimited
    settingsOwner.writeUserParameter('maxTurnsPerPrompt', -1);

    // Advance many turns
    await advanceTurns(200);
    const result = await service.turnStarted(abortController.signal);
    expect(result).toBe(false);
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();
  });

  it('should use default value of -1 (unlimited) when setting is undefined', async () => {
    // Return undefined to test default
    settingsOwner.writeUserParameter('maxTurnsPerPrompt', undefined);

    // Advance many turns - should not trigger because default is -1 (unlimited)
    await advanceTurns(200);
    const result = await service.turnStarted(abortController.signal);
    expect(result).toBe(false);
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();
  });

  it('should reset turn count when reset() is called', async () => {
    // Set max turns to 10 for testing
    settingsOwner.writeUserParameter('maxTurnsPerPrompt', 10);

    // Advance 8 turns
    await advanceTurns(8);

    // Reset the service
    service.reset('new-prompt');

    // Should be able to advance 9 more turns without triggering
    await advanceTurns(9);
    expect(loggers.logLoopDetected).not.toHaveBeenCalled();

    // One more should trigger
    const result = await service.turnStarted(abortController.signal);
    expect(result).toBe(true);
  });

  it('should not interfere with other loop detection mechanisms', async () => {
    // Set high max turns so it doesn't trigger, but let other settings use defaults
    settingsOwner.writeUserParameter('maxTurnsPerPrompt', 1000);

    // Trigger a tool call loop instead with default threshold of 50
    const toolCall = { name: 'test_tool', args: { param: 'value' } };
    for (let i = 0; i < DEFAULT_TOOL_CALL_LOOP_THRESHOLD; i++) {
      service.addAndCheck({
        type: AgentEventType.ToolCallRequest,
        value: toolCall,
      });
    }

    expect(loggers.logLoopDetected).toHaveBeenCalledWith(
      mockConfig,
      expectToolCallLoopPayload(),
      settingsOwner.telemetry,
    );
  });
});

function expectToolCallLoopPayload() {
  return expect.objectContaining({
    'event.name': 'loop_detected',
    loop_type: LoopType.CONSECUTIVE_IDENTICAL_TOOL_CALLS,
  });
}
