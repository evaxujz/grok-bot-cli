#!/usr/bin/env node
/**
 * Bot 运行状态查询脚本（gbot-status）：查看单个或全部 Grok Bot 的当前运行状态（running / idle / awaiting_user）及最新条目 ID。
 * 输入：命令行可选参数 [target] 与 --json / --help。
 * 输出：默认向 stdout 打印简洁状态行；传入 --json 时输出包含运行状态字段的结构化 JSON。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * 打印命令行帮助信息到标准输出。
 */
function printHelp() {
  console.log(`Usage: gbot-status [options] [target]

Check whether a Grok Bot (or all bots when target is omitted) is running, idle, or awaiting user input.

Options:
  --json       Output structured JSON result
  -h, --help   Show this help
`);
}

/**
 * 解析命令行参数。
 *
 * @param {string[]} argv 原始命令行参数数组（不含 node 与脚本路径）
 * @returns {{ target: string | null, json: boolean }} 解析结果
 */
function parseArgs(argv) {
  let json = false;
  let target = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (target === null) {
      target = arg;
    } else {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
  }

  return { target, json };
}

/**
 * 以 --json 模式调用 gbot 子命令并解析返回结果。
 *
 * @param {string[]} args 传给 gbot 的参数列表（不含 --json）
 * @returns {Promise<any>} 解析后的 JSON 对象
 */
async function runGbotJson(args) {
  const { stdout } = await execFileAsync("gbot", [...args, "--json"], {
    maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

/**
 * 将 Bot 记录归一化为统一的运行状态摘要对象。
 *
 * @param {object} bot gbot bots get/list 返回的单个 Bot 对象
 * @returns {object} 统一状态摘要（status 取值为 awaiting_user / running / idle）
 */
function toStatusSummary(bot) {
  const busy = Boolean(bot.isRunningTurn || bot.isRunning || bot.isComposingMessage);
  const status = bot.awaitingUserResponse ? "awaiting_user" : busy ? "running" : "idle";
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
}

/**
 * 将状态摘要格式化为单行终端输出。
 *
 * @param {object} summary 归一化后的状态摘要
 * @returns {string} 适合终端阅读的单行文本
 */
function formatStatusLine(summary) {
  const extras = [];
  if (summary.isComposingMessage) extras.push("composing");
  if (summary.newestEntryId) extras.push(`latest=${summary.newestEntryId}`);
  return `${summary.name}\t${summary.status}${extras.length ? `\t${extras.join(" ")}` : ""}`;
}

/**
 * 主流程：查询单个或全部 Bot 状态并输出。
 */
async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.target) {
    const bot = await runGbotJson(["bots", "get", opts.target]);
    const summary = toStatusSummary(bot);
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(formatStatusLine(summary));
    }
    return;
  }

  const bots = await runGbotJson(["bots", "list"]);
  const summaries = (Array.isArray(bots) ? bots : []).map(toStatusSummary);
  if (opts.json) {
    console.log(JSON.stringify(summaries, null, 2));
  } else if (summaries.length === 0) {
    console.log("No bots.");
  } else {
    console.log(summaries.map(formatStatusLine).join("\n"));
  }
}

main().catch((err) => {
  console.error("[gbot-status] Error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
