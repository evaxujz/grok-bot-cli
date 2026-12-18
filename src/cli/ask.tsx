import { Agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import { outcomeFromError } from '../core/codex/contract.js';
import { summarize } from '../core/format.js';
import { entryText, transcriptDelta } from '../core/transcript.js';
import {
  backendFlagsSchema,
  failureDocumentSchema,
  openBackendFromInput,
} from './_shared.js';

export const config = {
  description: 'Send a message to a Grok Bot and wait until the turn finishes, then print all replies.',
  exitCode: 'result',
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      interval: { default: 2, description: 'Polling interval in seconds', type: 'number' },
      message: { items: { type: 'string' }, type: 'array' },
      target: { description: 'Bot id or name', type: 'string' },
      timeout: { default: 180, description: 'Max seconds to wait for completion', type: 'number' },
    },
    required: ['target', 'message'],
    type: 'object',
  },
  positionals: ['target', 'message'],
} satisfies CliRouteConfig;

export const inputSchema = backendFlagsSchema
  .extend({
    interval: z.number().positive().default(2),
    message: z.array(z.string()).min(1),
    target: z.string().min(1),
    timeout: z.number().positive().default(180),
  })
  .strict();

const replySchema = z
  .object({
    id: z.string(),
    kind: z.string(),
    text: z.string(),
    timestampMs: z.number().optional(),
  })
  .strict();

const botStateSchema = z
  .object({
    awaitingUserResponse: z.boolean().optional(),
    isComposingMessage: z.boolean().optional(),
    isRunning: z.boolean().optional(),
    isRunningTurn: z.boolean().optional(),
    newestEntryId: z.string().optional(),
  })
  .strict();

const askResultSchema = z
  .object({
    botState: botStateSchema.nullable(),
    entryCount: z.number().int().min(0),
    exitCode: z.union([z.literal(0), z.literal(2), z.literal(124)]),
    messageId: z.string(),
    replies: z.array(replySchema),
    status: z.enum(['completed', 'awaiting_user', 'timeout']),
    target: z.string(),
  })
  .strict();

export const resultSchema = z.union([askResultSchema, failureDocumentSchema]);

type Reply = z.infer<typeof replySchema>;
type BotState = z.infer<typeof botStateSchema>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const extractReplies = (entries: unknown[]): Reply[] =>
  entries
    .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && (e as Record<string, unknown>).role !== 'user'))
    .map((e) => ({
      id: typeof e.id === 'string' ? e.id : '',
      kind: typeof e.kind === 'string' ? e.kind : '',
      text: entryText(e),
      ...(typeof e.timestampMs === 'number' ? { timestampMs: e.timestampMs } : {}),
    }))
    .filter((r) => r.text.length > 0);

const toBotState = (raw: Parameters<typeof summarize>[0]): BotState => {
  const bot = summarize(raw);
  return {
    ...(bot.isRunning !== undefined ? { isRunning: bot.isRunning } : {}),
    ...(bot.isRunningTurn !== undefined ? { isRunningTurn: bot.isRunningTurn } : {}),
    ...(bot.isComposingMessage !== undefined ? { isComposingMessage: bot.isComposingMessage } : {}),
    ...(bot.awaitingUserResponse !== undefined ? { awaitingUserResponse: bot.awaitingUserResponse } : {}),
    ...(bot.newestEntryId !== undefined ? { newestEntryId: bot.newestEntryId } : {}),
  };
};

const isBusy = (state: BotState): boolean =>
  Boolean(state.isRunningTurn || state.isRunning || state.isComposingMessage);

export default async function ask({ input }: CliRouteProps<typeof inputSchema>) {
  try {
    const backend = await openBackendFromInput(input);
    const message = input.message.join(' ').trim();
    const sent = await backend.send(input.target, message);
    const messageId = typeof sent.messageId === 'string' ? sent.messageId : '';
    const targetName: string = sent.target?.name || input.target;
    if (!messageId) {
      throw new Error(`Message was not confirmed with a messageId: ${JSON.stringify(sent)}`);
    }

    const timeoutMs = Math.round(input.timeout * 1000);
    const intervalMs = Math.round(input.interval * 1000);
    const deadline = Date.now() + timeoutMs;
    let sawRunning = false;
    let status: 'completed' | 'awaiting_user' | 'timeout' = 'timeout';
    let lastBotState: BotState | null = null;

    // 依据网关返回的 isRunningTurn/isRunning/isComposingMessage 判断整轮是否结束，避免多段回复提前截断
    while (Date.now() < deadline) {
      const bot = toBotState(await backend.resolve(targetName));
      lastBotState = bot;

      if (bot.awaitingUserResponse) {
        status = 'awaiting_user';
        break;
      }
      if (isBusy(bot)) {
        sawRunning = true;
      } else {
        const hasNewEntry = Boolean(bot.newestEntryId && bot.newestEntryId !== messageId);
        if (sawRunning || hasNewEntry) {
          // 短暂防抖，避免落在前一句结束与下一段工具调用/回复启动之间的间隙
          await sleep(Math.min(1500, Math.max(0, deadline - Date.now())));
          const recheck = toBotState(await backend.resolve(targetName));
          lastBotState = recheck;
          if (recheck.awaitingUserResponse) {
            status = 'awaiting_user';
            break;
          }
          if (!isBusy(recheck)) {
            const out = await backend.transcript(targetName, 200);
            const delta = transcriptDelta(out.transcript, { after: messageId, limit: 200 });
            const replies = extractReplies(delta.entries);
            if (replies.length > 0 || sawRunning) {
              status = 'completed';
              break;
            }
          } else {
            sawRunning = true;
          }
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(intervalMs, remaining));
    }

    const finalOut = await backend.transcript(targetName, 200);
    const delta = transcriptDelta(finalOut.transcript, { after: messageId, limit: 200 });
    const replies = extractReplies(delta.entries);
    const exitCode: 0 | 2 | 124 = status === 'awaiting_user' ? 2 : status === 'timeout' ? 124 : 0;

    const parts: string[] = [];
    if (replies.length > 0) {
      parts.push(replies.map((r) => r.text).join('\n\n'));
    }
    if (status === 'awaiting_user') {
      parts.push(`[gbot ask] ${targetName} is awaiting user response/approval (after ${messageId}).`);
    } else if (status === 'timeout') {
      parts.push(`[gbot ask] Timed out waiting for ${targetName} to finish (after ${messageId}).`);
    }

    const value: z.infer<typeof askResultSchema> = {
      target: targetName,
      messageId,
      status,
      botState: lastBotState,
      replies,
      entryCount: delta.entries.length,
      exitCode,
    };

    return (
      <Agent.Result value={value}>
        <Agent.Text>{parts.join('\n\n')}</Agent.Text>
      </Agent.Result>
    );
  } catch (error) {
    const value = outcomeFromError(error);
    return (
      <Agent.Result value={value}>
        <Agent.Text>{value.error}</Agent.Text>
      </Agent.Result>
    );
  }
}
