#!/usr/bin/env node
/**
 * 同步提问封装脚本（gbot-ask）：向指定 Grok Bot 发送消息，轮询 Bot 轮次运行状态直至回答完成，再一次性输出本轮所有回复。
 * 输入：命令行参数 <target> <message...> 及可选标志（--timeout、--interval、--json）。
 * 输出：默认向 stdout 打印本轮合并后的纯文本回复；传入 --json 时输出包含状态、条目和回复列表的 JSON。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * 打印命令行帮助信息到标准输出。
 */
function printHelp() {
  console.log(`Usage: gbot-ask [options] <target> <message...>

Send a message to a Grok Bot and wait until the turn finishes, then print all replies.

Options:
  --timeout <sec>    Max seconds to wait for completion (default: 180)
  --interval <sec>   Polling interval in seconds (default: 2)
  --json             Output structured JSON result
  -h, --help         Show this help
`);
}

/**
 * 解析命令行参数并校验超时与轮询间隔。
 *
 * @param {string[]} argv 原始命令行参数数组（不含 node 与脚本路径）
 * @returns {{ target: string, message: string, timeoutMs: number, intervalMs: number, json: boolean }} 解析后的运行配置
 */
function parseArgs(argv) {
  let timeoutSec = 180;
  let intervalSec = 2;
  let json = false;
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--timeout") {
      timeoutSec = Number(argv[++i]);
      if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
        throw new Error("--timeout must be a positive number of seconds");
      }
    } else if (arg === "--interval") {
      intervalSec = Number(argv[++i]);
      if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
        throw new Error("--interval must be a positive number of seconds");
      }
    } else if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    } else if (arg.startsWith("-") && positional.length === 0) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length < 2) {
    throw new Error("Expected <target> and <message...>. Run gbot-ask --help for usage.");
  }

  return {
    target: positional[0],
    message: positional.slice(1).join(" "),
    timeoutMs: Math.round(timeoutSec * 1000),
    intervalMs: Math.round(intervalSec * 1000),
    json,
  };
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
 * 从单条会话条目中提取纯文本内容。
 *
 * @param {object} entry 会话 transcript 条目
 * @returns {string} 提取出的正文，缺失时返回空字符串
 */
function entryText(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (typeof entry.text === "string" && entry.text) return entry.text;
  if (typeof entry.content === "string" && entry.content) return entry.content;
  if (entry.message && typeof entry.message === "object" && typeof entry.message.content === "string") {
    return entry.message.content;
  }
  return "";
}

/**
 * 从 gbot thread --json 输出中过滤出非用户角色的回复条目。
 *
 * @param {object} threadJson gbot thread --json 返回对象
 * @returns {{ entries: object[], replies: Array<{ id: string, kind: string, text: string, timestampMs?: number }> }} 原始条目与提取后的回复列表
 */
function extractReplies(threadJson) {
  const entries = Array.isArray(threadJson?.transcript?.entries)
    ? threadJson.transcript.entries
    : Array.isArray(threadJson?.entries)
      ? threadJson.entries
      : [];
  const replies = entries
    .filter((e) => e && e.role !== "user")
    .map((e) => ({
      id: e.id || "",
      kind: e.kind || "",
      text: entryText(e),
      timestampMs: e.timestampMs,
    }))
    .filter((r) => r.text.length > 0);
  return { entries, replies };
}

/**
 * 异步等待指定毫秒数。
 *
 * @param {number} ms 等待时长（毫秒）
 * @returns {Promise<void>} 计时结束后兑现
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 主流程：发送消息、轮询 Bot 轮次状态直至结束、拉取并输出完整回复。
 * 退出码：0=完成，2=等待用户审批/回复，124=超时，1=执行错误。
 */
async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const sent = await runGbotJson(["send", opts.target, opts.message]);
  const messageId = sent?.messageId;
  const targetName = sent?.name || opts.target;
  if (!messageId) {
    throw new Error(`Message was not confirmed with a messageId: ${JSON.stringify(sent)}`);
  }

  const deadline = Date.now() + opts.timeoutMs;
  let sawRunning = false;
  let status = "timeout";
  let lastBotState = null;

  // 依据网关返回的 isRunningTurn/isRunning/isComposingMessage 判断整轮是否结束，避免多段回复提前截断
  while (Date.now() < deadline) {
    const bot = await runGbotJson(["bots", "get", targetName]);
    lastBotState = bot;
    const busy = Boolean(bot.isRunningTurn || bot.isRunning || bot.isComposingMessage);
    const awaiting = Boolean(bot.awaitingUserResponse);

    if (awaiting) {
      status = "awaiting_user";
      break;
    }
    if (busy) {
      sawRunning = true;
    } else {
      const hasNewEntry = Boolean(bot.newestEntryId && bot.newestEntryId !== messageId);
      if (sawRunning || hasNewEntry) {
        // 短暂防抖，避免刚好落在前一句结束与下一段工具调用/回复启动之间的间隙
        await sleep(Math.min(1500, Math.max(0, deadline - Date.now())));
        const recheck = await runGbotJson(["bots", "get", targetName]);
        lastBotState = recheck;
        const stillBusy = Boolean(recheck.isRunningTurn || recheck.isRunning || recheck.isComposingMessage);
        if (recheck.awaitingUserResponse) {
          status = "awaiting_user";
          break;
        }
        if (!stillBusy) {
          const threadCheck = await runGbotJson(["thread", targetName, "--after", messageId]);
          const { replies } = extractReplies(threadCheck);
          if (replies.length > 0 || sawRunning) {
            status = "completed";
            break;
          }
        } else {
          sawRunning = true;
        }
      }
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(opts.intervalMs, remaining));
  }

  const thread = await runGbotJson(["thread", targetName, "--after", messageId]);
  const { entries, replies } = extractReplies(thread);

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          target: targetName,
          messageId,
          status,
          botState: lastBotState
            ? {
                isRunning: lastBotState.isRunning,
                isRunningTurn: lastBotState.isRunningTurn,
                isComposingMessage: lastBotState.isComposingMessage,
                awaitingUserResponse: lastBotState.awaitingUserResponse,
                newestEntryId: lastBotState.newestEntryId,
              }
            : null,
          replies,
          entryCount: entries.length,
        },
        null,
        2,
      ),
    );
  } else {
    if (replies.length > 0) {
      console.log(replies.map((r) => r.text).join("\n\n"));
    }
    if (status === "awaiting_user") {
      console.error(`[gbot-ask] ${targetName} is awaiting user response/approval (after ${messageId}).`);
    } else if (status === "timeout") {
      console.error(`[gbot-ask] Timed out waiting for ${targetName} to finish (after ${messageId}).`);
    }
  }

  if (status === "awaiting_user") process.exit(2);
  if (status === "timeout") process.exit(124);
}

main().catch((err) => {
  console.error("[gbot-ask] Error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
