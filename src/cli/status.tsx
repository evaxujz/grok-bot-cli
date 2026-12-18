import { Agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import { summarize } from '../core/format.js';
import { backendFlagsSchema, openBackendFromInput } from './_shared.js';

export const config = {
  description: 'Check whether a Grok Bot (or all bots when target is omitted) is running, idle, or awaiting user input.',
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      target: { description: 'Bot id or name; omit to list all bots', type: 'string' },
    },
    type: 'object',
  },
  positionals: ['target'],
} satisfies CliRouteConfig;

export const inputSchema = backendFlagsSchema
  .extend({
    target: z.string().min(1).optional(),
  })
  .strict();

const statusSummarySchema = z
  .object({
    awaitingUserResponse: z.boolean(),
    id: z.string(),
    isComposingMessage: z.boolean(),
    isRunning: z.boolean(),
    isRunningTurn: z.boolean(),
    name: z.string(),
    newestEntryId: z.string().optional(),
    status: z.enum(['awaiting_user', 'running', 'idle']),
  })
  .strict();

type StatusSummary = z.infer<typeof statusSummarySchema>;

export const resultSchema = z.union([statusSummarySchema, z.array(statusSummarySchema)]);

const toStatusSummary = (raw: Parameters<typeof summarize>[0]): StatusSummary => {
  const bot = summarize(raw);
  const busy = Boolean(bot.isRunningTurn || bot.isRunning || bot.isComposingMessage);
  const status: StatusSummary['status'] = bot.awaitingUserResponse
    ? 'awaiting_user'
    : busy
      ? 'running'
      : 'idle';
  return {
    id: bot.id,
    name: bot.name,
    status,
    isRunning: Boolean(bot.isRunning),
    isRunningTurn: Boolean(bot.isRunningTurn),
    isComposingMessage: Boolean(bot.isComposingMessage),
    awaitingUserResponse: Boolean(bot.awaitingUserResponse),
    ...(bot.newestEntryId ? { newestEntryId: bot.newestEntryId } : {}),
  };
};

const formatStatusLine = (summary: StatusSummary): string => {
  const extras: string[] = [];
  if (summary.isComposingMessage) extras.push('composing');
  if (summary.newestEntryId) extras.push(`latest=${summary.newestEntryId}`);
  return `${summary.name}\t${summary.status}${extras.length ? `\t${extras.join(' ')}` : ''}`;
};

export default async function status({ input }: CliRouteProps<typeof inputSchema>) {
  const backend = await openBackendFromInput(input);
  if (input.target !== undefined) {
    const rec = await backend.resolve(input.target);
    const summary = toStatusSummary(rec);
    return (
      <Agent.Result value={summary}>
        <Agent.Text>{formatStatusLine(summary)}</Agent.Text>
      </Agent.Result>
    );
  }
  const all = await backend.list();
  const rows = all.filter((r: { isGroup?: boolean }) => !r.isGroup);
  const summaries = rows.map(toStatusSummary);
  const text = summaries.length === 0 ? 'No bots.' : summaries.map(formatStatusLine).join('\n');
  return (
    <Agent.Result value={summaries}>
      <Agent.Text>{text}</Agent.Text>
    </Agent.Result>
  );
}
