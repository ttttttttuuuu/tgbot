/**
 * Telegram Bot：命令、回复、转发、推送
 * 业务数据来自 api/* 与 utils/*，此处仅保留 Telegram 相关逻辑
 */

import 'dotenv/config';
import TelegramBot from 'node-telegram-bot-api';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { fetchRssCached, RSS_URLS } from './api/techhub.js';
import { getTestRedisMessage } from './redis.js';
import { getProtocols, getChainsRanking, getProtocolTvl, getProtocol, compareProtocols } from './api/defiLlamer.js';
import { formatProtocolsMessage, formatChainsMessage } from './utils/telegramDefiFormat.js';
import { getTokenLiquidityAndVolume, getPair as dexGetPair, searchDex } from './api/dexScreener.js';
import { getTokenSecurity, getNftSecurity, getAddressSecurity } from './api/goPlusSecurity.js';
import { resolveChainId } from './utils/chainResolver.js';
import {
  escapeHtml,
  formatTvlShort,
  formatUsdShort,
  formatRssItemCaption,
  formatPushMessage,
  buildDexSearchMessage,
  DEX_PAGE_SIZE,
} from './utils/telegramFormatters.js';
import { logInfo, logWarn, logError } from './utils/logger.js';


// 从环境变量读取，未设置时用空字符串（仅初始化时不发请求）
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const PROXY_URL = (process.env.TELEGRAM_PROXY || '').trim();
const PUSH_CHAT_IDS = (process.env.TELEGRAM_PUSH_CHAT_IDS || '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);
const DEFAULT_REPLY_MODE = process.env.TELEGRAM_AUTO_REPLY_MODE !== 'off';

/** 两步命令待输入状态：chatId -> { command, at }，5 分钟过期 */
const PENDING_TTL_MS = 5 * 60 * 1000;
const pendingByChat = new Map();

/**
 * 简单限流：按用户维度（from.id）限制 10 次/分钟
 * - 目的：避免被刷导致 Telegram 429、外部 API 打爆、日志爆量
 * - 策略：滑动窗口近似（固定窗口计数），足够轻量
 */
const RATE_LIMIT_MAX = Number(process.env.TELEGRAM_RATE_LIMIT_MAX || 10);
const RATE_LIMIT_WINDOW_MS = Number(process.env.TELEGRAM_RATE_LIMIT_WINDOW_MS || 60 * 1000);
const rateByUser = new Map(); // userId -> { startAt, count }

function setPending(chatId, command) {
  pendingByChat.set(chatId, { command, at: Date.now() });
}
function getPending(chatId) {
  const p = pendingByChat.get(chatId);
  if (!p || Date.now() - p.at > PENDING_TTL_MS) {
    pendingByChat.delete(chatId);
    return null;
  }
  return p.command;
}
function clearPending(chatId) {
  pendingByChat.delete(chatId);
}

let bot = null;

// ---------- DEXScreener 搜索翻页（单条消息内翻页） ----------
const DEX_SESSION_TTL_MS = 10 * 60 * 1000;
const dexSearchSessions = new Map(); // key: `${chatId}:${messageId}` -> { q, pairs, page, at }
let dexSessionCleanerStarted = false;

function startDexSessionCleaner() {
  if (dexSessionCleanerStarted) return;
  dexSessionCleanerStarted = true;
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of dexSearchSessions.entries()) {
      if (!v?.at || now - v.at > DEX_SESSION_TTL_MS) dexSearchSessions.delete(k);
    }
  }, 60 * 1000);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getTelegramRetryAfterSec(err) {
  // node-telegram-bot-api 错误对象通常包含 response.body.parameters.retry_after
  const retryAfter = err?.response?.body?.parameters?.retry_after;
  const n = Number(retryAfter);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function isRetryableTelegramError(err) {
  const code = err?.code;
  const msg = String(err?.message || '');
  // 网络抖动/临时错误（经验规则）
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'EAI_AGAIN' || code === 'ENOTFOUND') return true;
  if (msg.includes('socket hang up') || msg.includes('network') || msg.includes('timed out')) return true;
  return false;
}

/**
 * 发送消息的统一重试封装：指数退避 + 处理 429 retry_after
 * - 避免瞬时网络抖动导致消息丢失
 * - 避免 429 直接失败，按 Telegram 建议等待后重试
 */
async function withTelegramRetry(opName, ctx, fn, { maxAttempts = 3, baseDelayMs = 350 } = {}) {
  const start = Date.now();
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fn();
      logInfo(opName, { ...ctx, attempt, durationMs: Date.now() - start });
      return res;
    } catch (err) {
      lastErr = err;
      const retryAfterSec = getTelegramRetryAfterSec(err);
      const is429 = err?.response?.statusCode === 429 || String(err?.message || '').includes('429');
      const retryable = is429 || isRetryableTelegramError(err);
      logWarn(`${opName}_failed`, {
        ...ctx,
        attempt,
        retryable,
        statusCode: err?.response?.statusCode,
        code: err?.code,
        message: String(err?.message || ''),
        retry_after: retryAfterSec,
      });
      if (!retryable || attempt >= maxAttempts) break;
      const backoff = Math.min(4000, baseDelayMs * Math.pow(2, attempt - 1));
      const waitMs = retryAfterSec ? Math.min(120000, (retryAfterSec + 1) * 1000) : backoff;
      await sleep(waitMs);
    }
  }
  logError(`${opName}_giving_up`, { ...ctx, durationMs: Date.now() - start, message: String(lastErr?.message || '') });
  throw lastErr;
}

function hitRateLimit(userId) {
  if (!userId) return false;
  const now = Date.now();
  const v = rateByUser.get(userId);
  if (!v || now - v.startAt >= RATE_LIMIT_WINDOW_MS) {
    rateByUser.set(userId, { startAt: now, count: 1 });
    return false;
  }
  v.count += 1;
  rateByUser.set(userId, v);
  return v.count > RATE_LIMIT_MAX;
}

function wrapWithRateLimit(command, handler) {
  return async (msg, matchOrCq) => {
    // onText: (msg, match)；callback_query: (cq)
    const isCallback = command === 'callback_query';
    const from = isCallback ? msg?.from : msg?.from;
    const userId = from?.id ? String(from.id) : '';
    const chatId = isCallback ? msg?.message?.chat?.id : msg?.chat?.id;
    const ctx = { command, chatId, userId };
    if (hitRateLimit(userId)) {
      try {
        const b = getBot();
        await withTelegramRetry(
          'sendMessage_rate_limited',
          ctx,
          () => b.sendMessage(chatId, '操作太频繁，请稍后再试', { parse_mode: 'HTML' }),
          { maxAttempts: 2 }
        );
      } catch (e) {
        // 限流提示失败不再抛出，避免把 handler 链路打断成报错风暴
        logWarn('rate_limit_notice_failed', { ...ctx, message: String(e?.message || '') });
      }
      return;
    }
    const t0 = Date.now();
    try {
      const res = await handler(msg, matchOrCq);
      logInfo('command_ok', { ...ctx, durationMs: Date.now() - t0 });
      return res;
    } catch (e) {
      logError('command_failed', { ...ctx, durationMs: Date.now() - t0, message: String(e?.message || '') });
      throw e;
    }
  };
}

/** 根据 TELEGRAM_PROXY 生成 request 选项（HTTP 或 SOCKS5 代理） */
function getRequestOptions() {
  if (!PROXY_URL) return undefined;
  const u = PROXY_URL.toLowerCase();
  if (u.startsWith('socks5://') || u.startsWith('socks4://')) {
    try {
      // const { SocksProxyAgent } = require('socks-proxy-agent');
      return { agent: new SocksProxyAgent(PROXY_URL), timeout: 60000 };
    } catch (e) {
      logWarn('proxy_socks_agent_missing', { hint: 'TELEGRAM_PROXY 为 SOCKS 但未安装 socks-proxy-agent，请执行: npm install socks-proxy-agent' });
      return { proxy: PROXY_URL, timeout: 60000 };
    }
  }
  return { proxy: PROXY_URL, timeout: 60000 };
}

/**
 * 初始化 Bot（需先设置 TELEGRAM_BOT_TOKEN）
 * 若无法直连 Telegram（如网络限制），请设置 TELEGRAM_PROXY，例如：
 *   http://127.0.0.1:7890  或  socks5://127.0.0.1:1080
 * @param {string} [token] - 可选，覆盖环境变量
 * @param {object} [opts] - polling 等选项
 * @returns {TelegramBot}
 */
export function initBot(token = BOT_TOKEN, opts = {}) {
  if (!token) throw new Error('请设置 TELEGRAM_BOT_TOKEN');
  const requestOpts = getRequestOptions();
  const defaultOpts = {
    polling: opts.polling !== false,
    ...(requestOpts && { request: { ...requestOpts, timeout: 60000 } }),
  };
  bot = new TelegramBot(token, { ...defaultOpts, ...opts });
  bot.on('polling_error', (err) => {
    logError('polling_error', { message: String(err?.message || err) });
    if (err.code === 'EFATAL' && !PROXY_URL) {
      logWarn('proxy_hint', { hint: '若处于无法直连 Telegram 的网络，请设置 TELEGRAM_PROXY（如 http://127.0.0.1:7890）' });
    }
    if (String(err.message || '').includes('401') || String(err.message || '').includes('Unauthorized')) {
      logWarn('token_hint', { hint: '401 表示 Token 无效。请检查 .env 中 TELEGRAM_BOT_TOKEN 是否正确，或到 @BotFather 重新生成 token。' });
    }
  });
  registerHandlers(bot);
  return bot;
}

/**
 * 获取已初始化的 bot 实例
 */
export function getBot() {
  if (!bot) throw new Error('请先调用 initBot(token)');
  return bot;
}

// ---------- 回复 ----------

/**
 * 回复某条消息
 * @param {string|number} chatId - 会话 ID
 * @param {number} messageId - 被回复的消息 ID
 * @param {string} text - 回复内容（支持 HTML/Markdown）
 * @param {object} [options] - parse_mode, disable_web_page_preview 等
 */
export async function reply(chatId, messageId, text, options = {}) {
  const b = getBot();
  return withTelegramRetry(
    'sendMessage_reply',
    { chatId },
    () =>
      b.sendMessage(chatId, text, {
        reply_to_message_id: messageId,
        parse_mode: options.parse_mode || 'HTML',
        disable_web_page_preview: options.disable_web_page_preview ?? true,
        ...options,
      }),
    { maxAttempts: 3 }
  );
}

// ---------- 自动评论 ----------

/**
 * 对某条消息自动评论（即在该消息下回复一条评论）
 * @param {string|number} chatId - 会话/频道讨论组 ID
 * @param {number} messageId - 被评论的消息 ID
 * @param {string} commentText - 评论文案
 * @param {object} [options] - 同 reply 的 options
 */
export async function autoComment(chatId, messageId, commentText, options = {}) {
  return reply(chatId, messageId, commentText, options);
}

// ---------- 转发 ----------

/**
 * 转发一条消息到目标会话
 * @param {string|number} targetChatId - 目标会话 ID（群/频道/用户）
 * @param {string|number} fromChatId - 来源会话 ID
 * @param {number} messageId - 要转发的消息 ID
 * @param {object} [options] - disable_notification 等
 */
export async function forwardMessage(targetChatId, fromChatId, messageId, options = {}) {
  const b = getBot();
  return withTelegramRetry(
    'forwardMessage',
    { targetChatId, fromChatId, messageId },
    () => b.forwardMessage(targetChatId, fromChatId, messageId, options),
    { maxAttempts: 3 }
  );
}

/**
 * 批量转发多条消息
 */
export async function forwardMessages(targetChatId, fromChatId, messageIds, options = {}) {
  const b = getBot();
  const results = [];
  for (const mid of messageIds) {
    try {
      const msg = await withTelegramRetry(
        'forwardMessage_batch',
        { targetChatId, fromChatId, messageId: mid },
        () => b.forwardMessage(targetChatId, fromChatId, mid, options),
        { maxAttempts: 3 }
      );
      results.push({ messageId: mid, success: true, result: msg });
    } catch (err) {
      results.push({ messageId: mid, success: false, error: err.message });
    }
  }
  return results;
}

// ---------- 推送（供外部 API 调用） ----------

/**
 * 推送一条资讯到指定会话（文本 + 可选图片）
 * 后续由外部 API 获取资讯后调用此方法
 * @param {string|number} chatId - 目标会话 ID
 * @param {object} content - 资讯内容
 * @param {string} content.title - 标题
 * @param {string} [content.link] - 链接
 * @param {string} [content.description] - 摘要/描述
 * @param {string} [content.image] - 图片 URL
 * @param {string} [content.pubDate] - 发布时间
 * @param {string} [content.author] - 作者
 * @param {object} [options] - 额外 sendMessage 选项
 */
export async function pushToChat(chatId, content, options = {}) {
  const b = getBot();
  const text = formatPushMessage(content);
  const sendOpts = {
    parse_mode: 'HTML',
    disable_web_page_preview: false,
    ...options,
  };
  if (content.image) {
    try {
      return await withTelegramRetry(
        'sendPhoto_push',
        { chatId },
        () =>
          b.sendPhoto(chatId, content.image, {
            caption: text,
            parse_mode: sendOpts.parse_mode,
            ...sendOpts,
          }),
        { maxAttempts: 3 }
      );
    } catch (e) {
      // 图片发送失败时 fallback 为纯文本
      return withTelegramRetry('sendMessage_push_fallback', { chatId }, () => b.sendMessage(chatId, text, sendOpts), {
        maxAttempts: 3,
      });
    }
  }
  return withTelegramRetry('sendMessage_push', { chatId }, () => b.sendMessage(chatId, text, sendOpts), { maxAttempts: 3 });
}

/**
 * 推送到配置的所有 TELEGRAM_PUSH_CHAT_IDS
 * @param {object} content - 同 pushToChat 的 content
 * @returns {Promise<Array<{ chatId, success: boolean, result?: object, error?: string }>>}
 */
export async function pushNews(content) {
  if (!PUSH_CHAT_IDS.length) {
    logWarn('push_skipped_no_chat_ids', {});
    return [];
  }
  /**
   * 有限并发推送：避免 chatId 很多时“串行太慢”，同时也避免并发过高触发 429
   * 默认每批 5 个（可用环境变量 TELEGRAM_PUSH_CONCURRENCY 调整）
   */
  const concurrency = Math.max(1, Number(process.env.TELEGRAM_PUSH_CONCURRENCY || 5));
  const results = new Array(PUSH_CHAT_IDS.length);
  let idx = 0;
  const worker = async () => {
    while (idx < PUSH_CHAT_IDS.length) {
      const i = idx++;
      const chatId = PUSH_CHAT_IDS[i];
      try {
        const result = await pushToChat(chatId, content);
        results[i] = { chatId, success: true, result };
      } catch (err) {
        results[i] = { chatId, success: false, error: err.message };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, PUSH_CHAT_IDS.length) }, () => worker()));
  return results;
}

/** 向会话发送单条 RSS（有图发图+caption，无图发纯文案） */
async function sendOneRssItem(b, chatId, item) {
  const caption = formatRssItemCaption(item);
  const opts = { parse_mode: 'HTML', disable_web_page_preview: false };
  if (item.image) {
    await withTelegramRetry('sendPhoto_rss', { chatId }, () => b.sendPhoto(chatId, item.image, { caption, ...opts }), {
      maxAttempts: 3,
    });
  } else {
    await withTelegramRetry('sendMessage_rss', { chatId }, () => b.sendMessage(chatId, caption, opts), { maxAttempts: 3 });
  }
}

/**
 * 统一处理「拉取一条 RSS 并发送」类命令（/news、/flash）
 * @param {object} b - TelegramBot 实例
 * @param {object} msg - 消息对象
 * @param {object} opts - { loadingText, emptyText, logLabel, url }
 */
async function handleRssCommand(b, msg, opts) {
  const { loadingText, emptyText, logLabel, url } = opts;
  const chatId = msg.chat.id;
  try {
    await withTelegramRetry('sendMessage_rss_loading', { chatId, command: logLabel }, () => b.sendMessage(chatId, loadingText, { parse_mode: 'HTML' }), {
      maxAttempts: 3,
    });
    const { items } = await fetchRssCached(url);
    if (!items || items.length === 0) {
      await withTelegramRetry('sendMessage_rss_empty', { chatId, command: logLabel }, () => b.sendMessage(chatId, emptyText, { parse_mode: 'HTML' }), {
        maxAttempts: 3,
      });
      return;
    }
    await sendOneRssItem(b, chatId, items[0]);
  } catch (e) {
    const reason = e.message || String(e);
    logError('rss_command_failed', { command: logLabel, chatId, message: reason });
    const friendly = reason.includes('aborted') || reason.includes('AbortError') || reason.includes('timeout')
      ? '服务暂时繁忙（请求超时），请稍后再试。'
      : '服务暂时繁忙，请稍后再试。';
    await withTelegramRetry('sendMessage_rss_error', { chatId, command: logLabel }, () => b.sendMessage(chatId, '❌ ' + friendly, { parse_mode: 'HTML' }), {
      maxAttempts: 3,
    });
  }
}

/** 处理两步命令的第二步：用户输入参数后调用 API，校验失败或 API 失败均返回错误信息 */
async function handlePendingParam(b, chatId, text) {
  const command = getPending(chatId);
  if (!command) return false;
  clearPending(chatId);

  const send = (msg) => b.sendMessage(chatId, msg, { parse_mode: 'HTML', disable_web_page_preview: true });
  const sendErr = (msg) => b.sendMessage(chatId, '❌ ' + msg, { parse_mode: 'HTML' });

  try {
    if (command === 'protocol_tvl') {
      const slug = text.replace(/\s+/g, '').slice(0, 80);
      if (!slug) {
        await sendErr('协议 slug 不能为空。请重新发送 /protocol_tvl 后输入，例如: aave');
        return true;
      }
      const tvl = await getProtocolTvl(slug);
      const str = formatTvlShort(tvl);
      await send(`<b>协议 TVL</b>\n\n<code>${escapeHtml(slug)}</code>\n当前 TVL: <b>$${str}</b>`);
      return true;
    }
    if (command === 'protocol') {
      const slug = text.replace(/\s+/g, '').slice(0, 80);
      if (!slug) {
        await sendErr('协议 slug 不能为空。请重新发送 /protocol 后输入，例如: aave');
        return true;
      }
      const p = await getProtocol(slug);
      const name = p?.name || slug;
      const tvl = p?.tvl;
      const currentTvl = Array.isArray(tvl) && tvl.length ? tvl[tvl.length - 1]?.totalLiquidityUSD : (p?.currentChainTvls && Object.values(p.currentChainTvls).reduce((a, b) => a + (b || 0), 0));
      const chains = p?.chains?.length ? p.chains.slice(0, 8).join(', ') : '-';
      const cat = p?.category || '-';
      const lines = [
        `<b>${escapeHtml(name)}</b>`,
        `分类: ${escapeHtml(cat)}`,
        `当前 TVL: $${formatTvlShort(currentTvl)}`,
        `链: ${escapeHtml(chains)}${p?.chains?.length > 8 ? '…' : ''}`,
      ];
      await send(lines.join('\n'));
      return true;
    }
    if (command === 'compare_protocols') {
      const slugs = text.split(/[\s,，、]+/).map((s) => s.trim()).filter(Boolean).slice(0, 5);
      if (slugs.length === 0) {
        await sendErr('请至少输入一个协议 slug，用逗号或空格分隔。例如: aave, uniswap, lido');
        return true;
      }
      const list = await compareProtocols(slugs);
      if (list.length === 0) {
        await sendErr('未能获取到任何协议数据，请检查 slug 是否正确。例: aave, uniswap');
        return true;
      }
      const lines = list.map((p, i) => {
        const name = p?.name || slugs[i] || '?';
        const cur = p?.currentChainTvls ? Object.values(p.currentChainTvls).reduce((a, b) => a + (b || 0), 0) : (Array.isArray(p?.tvl) && p.tvl.length ? p.tvl[p.tvl.length - 1]?.totalLiquidityUSD : 0);
        return `${i + 1}. ${escapeHtml(name)} · $${formatTvlShort(cur)}`;
      });
      await send('<b>协议对比</b>\n\n' + lines.join('\n'));
      return true;
    }

    // ---------- DEXScreener ----------
    if (command === 'dex_token') {
      // 期望输入: chainId tokenAddress
      const parts = text.split(/\s+/).map((s) => s.trim()).filter(Boolean);
      if (parts.length < 2) {
        await sendErr('参数不足。格式: <code>chainId tokenAddress</code>\n例如: <code>ethereum 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48</code>');
        return true;
      }
      const [chainId, tokenAddress] = parts;
      const data = await getTokenLiquidityAndVolume(chainId, tokenAddress, { limit: 20 });
      const topPairs = (data.usedPairs || []).slice(0, 3);
      const pairLines = topPairs.map((p, i) => {
        const sym = `${escapeHtml(p.baseSymbol || '?')}/${escapeHtml(p.quoteSymbol || '?')}`;
        const liq = formatUsdShort(p.liquidityUsd);
        const vol = formatUsdShort(p.volume?.h24);
        const url = p.url ? ` <a href="${p.url}">link</a>` : '';
        return `${i + 1}. ${sym} · LP $${liq} · V24 $${vol}${url}`;
      });
      await send(
        `<b>🧪 DEXScreener Token</b>\n` +
          `<code>${escapeHtml(chainId)}</code>  <code>${escapeHtml(tokenAddress)}</code>\n\n` +
          `总流动性(LP): <b>$${formatUsdShort(data.totalLiquidityUsd)}</b>\n` +
          `总成交量(24h): <b>$${formatUsdShort(data.totalVolume?.h24)}</b>\n` +
          `Pairs: <b>${data.pairsCount}</b>（统计前 ${Math.min(20, (data.usedPairs || []).length)} 个）\n\n` +
          (pairLines.length ? `<b>Top Pairs</b>\n${pairLines.join('\n')}` : '无 pairs 数据')
      );
      return true;
    }

    if (command === 'dex_pair') {
      // 期望输入: chainId pairAddress
      const parts = text.split(/\s+/).map((s) => s.trim()).filter(Boolean);
      if (parts.length < 2) {
        await sendErr('参数不足。格式: <code>chainId pairAddress</code>\n例如: <code>ethereum 0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc</code>');
        return true;
      }
      const [chainId, pairAddress] = parts;
      const p = await dexGetPair(chainId, pairAddress);
      if (!p) {
        await sendErr('未找到该 pair，请检查 chainId/pairAddress 是否正确。');
        return true;
      }
      const sym = `${escapeHtml(p.baseSymbol || '?')}/${escapeHtml(p.quoteSymbol || '?')}`;
      const url = p.url ? `\n🔗 <a href="${p.url}">打开 DEXScreener</a>` : '';
      await send(
        `<b>🧪 DEXScreener Pair</b>\n` +
          `<code>${escapeHtml(chainId)}</code>  <code>${escapeHtml(pairAddress)}</code>\n\n` +
          `${sym} · <i>${escapeHtml(p.dexId || '')}</i>\n` +
          `流动性(LP): <b>$${formatUsdShort(p.liquidityUsd)}</b>\n` +
          `成交量(24h): <b>$${formatUsdShort(p.volume?.h24)}</b>\n` +
          `成交量(6h): <b>$${formatUsdShort(p.volume?.h6)}</b>\n` +
          `成交量(1h): <b>$${formatUsdShort(p.volume?.h1)}</b>` +
          url
      );
      return true;
    }

    if (command === 'dex_search') {
      const q = text.trim();
      if (!q) {
        await sendErr('请输入关键词或合约地址。例如: <code>PEPE</code> 或 <code>0x...</code>');
        return true;
      }
      const data = await searchDex(q);
      const pairs = (data.pairs || []);
      if (!pairs.length) {
        await sendErr('未搜索到结果，请换个关键词再试。');
        return true;
      }

      // 若用户输入形如 ETH/USDT，则优先返回该交易对的最佳匹配（按流动性排序）
      const m = q.match(/^([A-Za-z0-9]{2,12})\s*\/\s*([A-Za-z0-9]{2,12})$/);
      if (m) {
        const a = m[1].toUpperCase();
        const b2 = m[2].toUpperCase();
        const matched = pairs.filter((p) => {
          const base = String(p.baseSymbol || '').toUpperCase();
          const quote = String(p.quoteSymbol || '').toUpperCase();
          return (base === a && quote === b2) || (base === b2 && quote === a);
        });
        if (matched.length) {
          const best = matched.slice().sort((x, y) => (y.liquidityUsd || 0) - (x.liquidityUsd || 0))[0];
          const sym = `${escapeHtml(best.baseSymbol || '?')}/${escapeHtml(best.quoteSymbol || '?')}`;
          const url = best.url ? `\n🔗 <a href="${best.url}">打开 DEXScreener</a>` : '';
          await send(
            `<b>🧪 DEXScreener Pair（精确匹配）</b>\n` +
              `${sym} · <code>${escapeHtml(best.chainId || '')}</code> · <i>${escapeHtml(best.dexId || '')}</i>\n\n` +
              `流动性(LP): <b>$${formatUsdShort(best.liquidityUsd)}</b>\n` +
              `成交量(24h): <b>$${formatUsdShort(best.volume?.h24)}</b>\n` +
              `成交量(6h): <b>$${formatUsdShort(best.volume?.h6)}</b>\n` +
              `成交量(1h): <b>$${formatUsdShort(best.volume?.h1)}</b>` +
              url
          );
          return true;
        }
        // 未匹配到则回退分页列表
      }

      startDexSessionCleaner();
      const { text: msgText, reply_markup } = buildDexSearchMessage(q, pairs, 0);
      const sent = await b.sendMessage(chatId, msgText, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup,
      });
      dexSearchSessions.set(`${chatId}:${sent.message_id}`, { q, pairs, page: 0, at: Date.now() });
      return true;
    }

    // ---------- GoPlus Token Security ----------
    if (command === 'token_security') {
      // 支持：链名 + 合约 或 chain_id + 合约，如 "Ethereum 0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc"
      const parts = text.split(/\s+/).map((s) => s.trim()).filter(Boolean);
      if (parts.length < 2) {
        await sendErr('参数不足。格式: <code>链名或 chain_id</code> + 空格 + <code>token_address</code>\n例: <code>Ethereum 0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc</code>');
        return true;
      }
      const chainIdOrName = parts[0];
      const tokenAddress = parts.slice(1).join(' ').trim();
      const chainId = resolveChainId(chainIdOrName);
      if (chainId == null) {
        await sendErr(`未识别的链: <code>${escapeHtml(chainIdOrName)}</code>。请输入链名（如 Ethereum、BSC）或 chain_id（如 1、56），参见 /help。`);
        return true;
      }
      const { raw, token } = await getTokenSecurity(chainId, tokenAddress);
      if (!token) {
        const code = raw?.code != null ? String(raw.code) : '';
        const msg = raw?.message ? String(raw.message) : '无返回结果';
        await sendErr(`未获取到该 token 的安全数据。${code ? `code=${escapeHtml(code)} ` : ''}${escapeHtml(msg)}`);
        return true;
      }

      const v = (x) => (x === '1' || x === 1 ? '✅' : x === '0' || x === 0 ? '❌' : '❓');
      const pct = (x) => (x == null || x === '' ? '-' : `${Number(x).toFixed(2)}%`);

      const honeypot = token.is_honeypot;
      const openSource = token.is_open_source;
      const buyTax = token.buy_tax;
      const sellTax = token.sell_tax;
      const isProxy = token.is_proxy;
      const mintable = token.is_mintable;
      const blacklist = token.is_blacklisted;
      const whitelisted = token.is_whitelisted;
      const canPause = token.transfer_pausable;
      const hiddenOwner = token.hidden_owner;
      const owner = token.owner_address || '-';

      const riskFlags = [];
      if (honeypot === '1' || honeypot === 1) riskFlags.push('⚠️ Honeypot');
      if (openSource === '0' || openSource === 0) riskFlags.push('⚠️ 未开源');
      if (Number(buyTax) > 10 || Number(sellTax) > 10) riskFlags.push('⚠️ 高税');
      if (mintable === '1' || mintable === 1) riskFlags.push('⚠️ 可增发');
      if (blacklist === '1' || blacklist === 1) riskFlags.push('⚠️ 黑名单');
      if (canPause === '1' || canPause === 1) riskFlags.push('⚠️ 可暂停转账');
      if (hiddenOwner === '1' || hiddenOwner === 1) riskFlags.push('⚠️ 隐藏 owner');

      const chainLabel = chainIdOrName !== chainId ? `${chainIdOrName} (${chainId})` : chainId;
      const lines = [
        '🛡 <b>Token 安全检查（GoPlus）</b>',
        `链: <code>${escapeHtml(chainLabel)}</code>`,
        `合约: <code>${escapeHtml(tokenAddress)}</code>`,
        '',
        riskFlags.length ? `<b>风险提示</b>: ${riskFlags.join(' · ')}` : '<b>风险提示</b>: 暂无明显高风险标记（仅供参考）',
        '',
        '──────────────────',
        `Honeypot: ${v(honeypot)}`,
        `开源: ${v(openSource)}`,
        `买税/卖税: <code>${escapeHtml(pct(buyTax))}</code> / <code>${escapeHtml(pct(sellTax))}</code>`,
        `代理合约: ${v(isProxy)}`,
        `可增发: ${v(mintable)}`,
        `黑名单: ${v(blacklist)}`,
        `白名单: ${v(whitelisted)}`,
        `可暂停转账: ${v(canPause)}`,
        `隐藏 Owner: ${v(hiddenOwner)}`,
        `Owner: <code>${escapeHtml(owner)}</code>`,
      ];
      await send(lines.join('\n'));
      return true;
    }

    // ---------- GoPlus NFT Security ----------
    if (command === 'nft_security') {
      const parts = text.split(/\s+/).map((s) => s.trim()).filter(Boolean);
      if (parts.length < 2) {
        await sendErr('参数不足。格式: <code>链名或 chain_id</code> + 空格 + <code>NFT 合约地址</code>（可选再跟 token_id）\n例: <code>Ethereum 0x57f1887a8BF19b14fC0dF6Fd9B2acc9Af147eA85</code>');
        return true;
      }
      const chainIdOrName = parts[0];
      const contractAddress = parts[1];
      const tokenId = parts.length > 2 ? parts[2] : undefined;
      const chainId = resolveChainId(chainIdOrName);
      if (chainId == null) {
        await sendErr(`未识别的链: <code>${escapeHtml(chainIdOrName)}</code>。请输入链名或 chain_id，参见 /help。`);
        return true;
      }
      const { raw, nft } = await getNftSecurity(chainId, contractAddress, tokenId);
      if (!nft) {
        const code = raw?.code != null ? String(raw.code) : '';
        const msg = raw?.message ? String(raw.message) : '无返回结果';
        await sendErr(`未获取到该 NFT 的安全数据。${code ? `code=${escapeHtml(code)} ` : ''}${escapeHtml(msg)}`);
        return true;
      }
      const v = (x) => (x === '1' || x === 1 ? '✅' : x === '0' || x === 0 ? '❌' : '❓');
      const riskFlags = [];
      if (nft.malicious_nft_contract === 1 || nft.malicious_nft_contract === '1') riskFlags.push('⚠️ 恶意合约');
      if (nft.nft_open_source === 0 || nft.nft_open_source === '0') riskFlags.push('⚠️ 未开源');
      if (nft.nft_proxy === 1 || nft.nft_proxy === '1') riskFlags.push('⚠️ 代理合约');
      if (nft.restricted_approval === 1 || nft.restricted_approval === '1') riskFlags.push('⚠️ 限制授权');
      const privMint = nft.privileged_minting;
      if (privMint && (privMint.value === 1 || privMint.value === 2 || privMint.value === 3)) riskFlags.push('⚠️ 特权铸造');
      const chainLabel = chainIdOrName !== chainId ? `${chainIdOrName} (${chainId})` : chainId;
      const lines = [
        '🖼 <b>NFT 安全检查（GoPlus）</b>',
        `链: <code>${escapeHtml(chainLabel)}</code>`,
        `合约: <code>${escapeHtml(contractAddress)}</code>`,
        '',
        riskFlags.length ? `<b>风险提示</b>: ${riskFlags.join(' · ')}` : '<b>风险提示</b>: 暂无明显高风险标记（仅供参考）',
        '',
        '──────────────────',
        `名称: ${escapeHtml(String(nft.nft_name ?? '-'))}`,
        `符号: ${escapeHtml(String(nft.nft_symbol ?? '-'))}`,
        `恶意合约: ${v(nft.malicious_nft_contract)}`,
        `开源: ${v(nft.nft_open_source)}`,
        `代理合约: ${v(nft.nft_proxy)}`,
        `已验证: ${v(nft.nft_verified)}`,
        `限制授权: ${v(nft.restricted_approval)}`,
        `持有数: <code>${escapeHtml(String(nft.nft_owner_number ?? '-'))}</code>`,
      ];
      await send(lines.join('\n'));
      return true;
    }

    // ---------- GoPlus Address Security（仅需地址，API 不要求 chain_id）----------
    if (command === 'address_security') {
      const address = text.trim();
      if (!address) {
        await sendErr('请输入要检测的 钱包/合约地址。\n例: <code>0x16Af29b7eFbf019ef30aae9023A5140c012374A5</code>');
        return true;
      }
      const { raw, result: addrResult } = await getAddressSecurity(address);
      if (!addrResult) {
        const code = raw?.code != null ? String(raw.code) : '';
        const msg = raw?.message ? String(raw.message) : '无返回结果';
        await sendErr(`未获取到该地址的安全数据。${code ? `code=${escapeHtml(code)} ` : ''}${escapeHtml(msg)}`);
        return true;
      }
      const v = (x) => (x === '1' || x === 'true' || x === 1 ? '⚠️ 是' : x === '0' || x === 'false' || x === 0 ? '✅ 否' : '❓');
      const riskFlags = [];
      const fields = [
        'blacklist_doubt', 'phishing_activities', 'honeypot_related_address', 'contract_address',
        'stealing_attack', 'fake_token', 'blackmail_activities', 'sanctioned', 'malicious_mining_activities',
        'money_laundering', 'cybercrime', 'gas_abuse', 'mixer', 'fake_kyc', 'darkweb_transactions', 'financial_crime', 'reinit',
      ];
      const labels = {
        blacklist_doubt: '涉黑名单', phishing_activities: '钓鱼', honeypot_related_address: '蜜罐相关',
        contract_address: '合约地址', stealing_attack: '窃取攻击', fake_token: '假币', blackmail_activities: '勒索',
        sanctioned: '制裁地址', malicious_mining_activities: '恶意挖矿', money_laundering: '洗钱',
        cybercrime: '网络犯罪', gas_abuse: 'Gas 滥用', mixer: '混币', fake_kyc: '假 KYC',
        darkweb_transactions: '暗网交易', financial_crime: '金融犯罪', reinit: '可重初始化',
      };
      for (const f of fields) {
        const val = addrResult[f];
        if (val === '1' || val === 1 || val === 'true') riskFlags.push(labels[f] || f);
      }
      const lines = [
        '🔐 <b>地址安全检查（GoPlus）</b>',
        `地址: <code>${escapeHtml(address)}</code>`,
        '',
        riskFlags.length ? `<b>风险项</b>: ${riskFlags.join(' · ')}` : '<b>风险项</b>: 暂未检出上述风险（仅供参考）',
        '',
        '──────────────────',
        `涉黑名单: ${v(addrResult.blacklist_doubt)}`,
        `钓鱼: ${v(addrResult.phishing_activities)}`,
        `蜜罐相关: ${v(addrResult.honeypot_related_address)}`,
        `合约地址: ${v(addrResult.contract_address)}`,
        `制裁地址: ${v(addrResult.sanctioned)}`,
        `洗钱: ${v(addrResult.money_laundering)}`,
        `数据来源: ${escapeHtml(String(addrResult.data_source ?? '-'))}`,
      ];
      await send(lines.join('\n'));
      return true;
    }

  } catch (e) {
    const reason = e.message || String(e);
    logError('pending_command_failed', { command, chatId, message: reason });
    await sendErr('获取失败: ' + reason);
    return true;
  }
  return true;
}

// ---------- 命令与自动回复 ----------

function registerHandlers(b) {
  if (!b) return;

  // 内联按钮：DEXScreener 搜索翻页
  b.on('callback_query', wrapWithRateLimit('callback_query', async (cq) => {
    try {
      const data = cq.data || '';
      if (!data.startsWith('dexs:')) return;
      const chatId = cq.message?.chat?.id;
      const messageId = cq.message?.message_id;
      if (!chatId || !messageId) return;
      const key = `${chatId}:${messageId}`;
      const session = dexSearchSessions.get(key);
      if (!session) {
        await withTelegramRetry('answerCallbackQuery_expired', { chatId, messageId }, () => b.answerCallbackQuery(cq.id, { text: '已过期，请重新 /dex_search', show_alert: false }), {
          maxAttempts: 3,
        });
        return;
      }

      const action = data.slice('dexs:'.length);
      if (action === 'noop') {
        await withTelegramRetry('answerCallbackQuery_noop', { chatId, messageId }, () => b.answerCallbackQuery(cq.id), { maxAttempts: 3 });
        return;
      }

      const totalPages = Math.max(1, Math.ceil(session.pairs.length / DEX_PAGE_SIZE));
      let nextPage = session.page;
      if (action === 'prev') nextPage = session.page - 1;
      if (action === 'next') nextPage = session.page + 1;
      if (nextPage < 0) {
        await withTelegramRetry('answerCallbackQuery_first', { chatId, messageId }, () => b.answerCallbackQuery(cq.id, { text: '已经是第一页', show_alert: false }), {
          maxAttempts: 3,
        });
        return;
      }
      if (nextPage > totalPages - 1) {
        await withTelegramRetry('answerCallbackQuery_last', { chatId, messageId }, () => b.answerCallbackQuery(cq.id, { text: '已经是最后一页', show_alert: false }), {
          maxAttempts: 3,
        });
        return;
      }

      session.page = nextPage;
      session.at = Date.now();
      dexSearchSessions.set(key, session);

      const { text: newText, reply_markup } = buildDexSearchMessage(session.q, session.pairs, session.page);
      await withTelegramRetry(
        'editMessageText_dex_page',
        { chatId, messageId, page: session.page },
        () =>
          b.editMessageText(newText, {
            chat_id: chatId,
            message_id: messageId,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup,
          }),
        { maxAttempts: 3 }
      );
      await withTelegramRetry('answerCallbackQuery_ok', { chatId, messageId }, () => b.answerCallbackQuery(cq.id), { maxAttempts: 3 });
    } catch (e) {
      logError('callback_query_dex_search_failed', { message: String(e?.message || e) });
      try {
        await withTelegramRetry('answerCallbackQuery_failed', {}, () => b.answerCallbackQuery(cq.id, { text: '操作失败', show_alert: false }), { maxAttempts: 2 });
      } catch {}
    }
  }));

  // /^\/start(?:\s|$)/
  b.onText("/start", wrapWithRateLimit('/start', (msg) => {
    const chatId = msg.chat.id;
    return withTelegramRetry(
      'sendMessage_start',
      { chatId },
      () =>
        b.sendMessage(
          chatId,
          '👋 <b>Techub News</b>\n\n' +
            '边看资讯边抽盲盒，定制周边等你赢！\n\n' +
            '前有比特币，今有 OpenClaw\n\n' +
            '发送 /help 查看全部命令。',
          { parse_mode: 'HTML' }
        ),
      { maxAttempts: 3 }
    );
  }));
// /^\/help(?:\s|$)/
  b.onText("/help", wrapWithRateLimit('/help', (msg) => {
    const chatId = msg.chat.id;
    return withTelegramRetry(
      'sendMessage_help',
      { chatId },
      () => b.sendMessage(
        chatId,
        '📌 命令说明：\n' +
        '/start - 欢迎语\n' +
        '/help - 本帮助\n\n' +
        '📰 Techub RSS\n' +
        '/news - 最新文章（1条）\n' +
        '/flash - 最新快讯（1条）\n\n' +
        '📊 DefiLlama\n' +
        '/protocols - 协议 TVL 列表（前15）\n' +
        '/chains - 链 TVL 排名（前15）\n' +
        '/protocol_tvl - 单协议 TVL（两步：输入 slug）\n' +
        '/protocol - 协议详情（两步：输入 slug）\n' +
        '/compare_protocols - 多协议对比（两步：输入多个 slug）\n\n' +
        '🧪 DEXScreener\n' +
        '/dex_token - Token 流动性/成交量（两步：输入 chainId + tokenAddress）\n' +
        '/dex_pair - Pair 流动性/成交量（两步：输入 chainId + pairAddress）\n' +
        '/dex_search - 搜索 pairs（两步：输入关键词或地址；支持 ETH/USDT 精确匹配）\n\n' +
        '🛡 GoPlus\n' +
        '/token_security - Token 安全检查（两步：链名/chain_id + token_address）\n' +
        '/nft_security - NFT 安全检查（两步：链名/chain_id + NFT 合约地址）\n' +
        '/address_security - 地址安全检查（两步：仅输入地址）\n\n' +
        '🧰 其它\n' +
        '/test - 测试 Redis\n' +
        '/push 标题|链接|描述 - 测试推送',
        { parse_mode: 'HTML' }
      ),
      { maxAttempts: 3 }
    );
  }));

  // /news：拉取一条文章（走 Redis 缓存）
  b.onText(/^\/news(?:\s|$)/, wrapWithRateLimit('/news', (msg) =>
    handleRssCommand(b, msg, {
      loadingText: '正在获取文章…',
      emptyText: '暂无文章。',
      logLabel: '/news',
      url: RSS_URLS.articles,
    })
  ));

  // /flash：拉取一条快讯（走 Redis 缓存）
  b.onText(/^\/flash(?:\s|$)/, wrapWithRateLimit('/flash', (msg) =>
    handleRssCommand(b, msg, {
      loadingText: '正在获取快讯…',
      emptyText: '暂无快讯。',
      logLabel: '/flash',
      url: RSS_URLS.newsFlashes,
    })
  ));

  // /protocols：DeFi 协议 TVL 列表（DefiLlama，用 utils/telegramDefiFormat 美化）
  b.onText(/^\/protocols(?:\s|$)/, wrapWithRateLimit('/protocols', async (msg) => {
    const chatId = msg.chat.id;
    try {
      await withTelegramRetry('sendMessage_loading_protocols', { chatId }, () => b.sendMessage(chatId, '⏳ 正在拉取协议列表…', { parse_mode: 'HTML' }), { maxAttempts: 3 });
      const list = await getProtocols();
      const text = formatProtocolsMessage(list, 15);
      await withTelegramRetry('sendMessage_protocols', { chatId }, () => b.sendMessage(chatId, text, { parse_mode: 'HTML', disable_web_page_preview: true }), { maxAttempts: 3 });
    } catch (e) {
      const reason = e.message || String(e);
      logError('protocols_failed', { chatId, message: reason });
      const friendly = reason.includes('aborted') || reason.includes('AbortError') || reason.includes('timeout')
        ? '服务暂时繁忙（请求超时），请稍后再试。'
        : '服务暂时繁忙，请稍后再试。';
      await withTelegramRetry('sendMessage_protocols_error', { chatId }, () => b.sendMessage(chatId, '❌ ' + friendly, { parse_mode: 'HTML' }), { maxAttempts: 3 });
    }
  }));

  // /chains：链 TVL 排名（DefiLlama，用 utils/telegramDefiFormat 美化）
  b.onText(/^\/chains(?:\s|$)/, wrapWithRateLimit('/chains', async (msg) => {
    const chatId = msg.chat.id;
    try {
      await withTelegramRetry('sendMessage_loading_chains', { chatId }, () => b.sendMessage(chatId, '⏳ 正在拉取链排名…', { parse_mode: 'HTML' }), { maxAttempts: 3 });
      const list = await getChainsRanking();
      const text = formatChainsMessage(list, 15);
      await withTelegramRetry('sendMessage_chains', { chatId }, () => b.sendMessage(chatId, text, { parse_mode: 'HTML', disable_web_page_preview: true }), { maxAttempts: 3 });
    } catch (e) {
      const reason = e.message || String(e);
      logError('chains_failed', { chatId, message: reason });
      const friendly = reason.includes('aborted') || reason.includes('AbortError') || reason.includes('timeout')
        ? '服务暂时繁忙（请求超时），请稍后再试。'
        : '服务暂时繁忙，请稍后再试。';
      await withTelegramRetry('sendMessage_chains_error', { chatId }, () => b.sendMessage(chatId, '❌ ' + friendly, { parse_mode: 'HTML' }), { maxAttempts: 3 });
    }
  }));

  // ---------- 两步命令：第一次返回提示与 example，用户再次发参数后才调 API ----------
  const twoStep = (cmd, question, example) => (msg) => {
    setPending(msg.chat.id, cmd);
    return withTelegramRetry(
      'sendMessage_two_step_prompt',
      { chatId: msg.chat.id, command: cmd },
      () => b.sendMessage(msg.chat.id, question + '\n\n<code>' + example + '</code>', { parse_mode: 'HTML' }),
      { maxAttempts: 3 }
    );
  };

  b.onText(/^\/protocol_tvl(?:\s|$)/, wrapWithRateLimit('/protocol_tvl', twoStep('protocol_tvl', '📌 请输入要查询的<b>协议 slug</b>（仅英文标识），发送一条消息即可。', 'aave')));
  b.onText(/^\/protocol(?:\s|$)/, wrapWithRateLimit('/protocol', twoStep('protocol', '📌 请输入要查询的<b>协议 slug</b>，获取该协议详情。', 'aave')));
  b.onText(/^\/compare_protocols(?:\s|$)/, wrapWithRateLimit('/compare_protocols', twoStep('compare_protocols', '📌 请输入多个<b>协议 slug</b>，用逗号或空格分隔，最多 5 个。', 'aave, uniswap, lido')));

  // DEXScreener（两步）
  b.onText(
    /^\/dex_token(?:\s|$)/,
    wrapWithRateLimit('/dex_token', twoStep(
      'dex_token',
      '📌 请输入 <b>chainId</b> 和 <b>tokenAddress</b>（空格分隔），查询 Token 总流动性与 24h 成交量。',
      'ethereum 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
    ))
  );
  b.onText(
    /^\/dex_pair(?:\s|$)/,
    wrapWithRateLimit('/dex_pair', twoStep(
      'dex_pair',
      '📌 请输入 <b>chainId</b> 和 <b>pairAddress</b>（空格分隔），查询该 Pair 的流动性与成交量。',
      'ethereum 0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc'
    ))
  );
  b.onText(
    /^\/dex_search(?:\s|$)/,
    wrapWithRateLimit('/dex_search', twoStep(
      'dex_search',
      '📌 请输入关键词/符号/合约地址，搜索交易对（返回前 5 条）。',
      '例：PEPE / ETH/USDT'
    ))
  );

  // GoPlus Token Security（两步）
  b.onText(
    /^\/token_security(?:\s|$)/,
    wrapWithRateLimit('/token_security', twoStep(
      'token_security',
      '📌 请输入 <b>链名</b> 或 <b>chain_id</b> + 空格 + <b>token_address</b>，进行安全检查。',
      '例：Ethereum 0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc\n例：1 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
    ))
  );
  // GoPlus NFT Security（两步）
  b.onText(
    /^\/nft_security(?:\s|$)/,
    wrapWithRateLimit('/nft_security', twoStep(
      'nft_security',
      '📌 请输入 <b>链名</b> 或 <b>chain_id</b> + 空格 + <b>NFT 合约地址</b>（可选再跟 token_id）。',
      '例：Ethereum 0x57f1887a8BF19b14fC0dF6Fd9B2acc9Af147eA85'
    ))
  );
  // GoPlus Address Security（两步）
  b.onText(
    /^\/address_security(?:\s|$)/,
    wrapWithRateLimit('/address_security', twoStep(
      'address_security',
      '📌 请输入要检测的 <b>钱包/合约地址</b>（仅地址即可，无需 chain_id）。',
      '例：0x16Af29b7eFbf019ef30aae9023A5140c012374A5'
    ))
  );

  // /test：测 Redis
  b.onText(/^\/test(?:\s|$)/, wrapWithRateLimit('/test', async (msg) => {
    const chatId = msg.chat.id;
    try {
      const text = await getTestRedisMessage();
      await withTelegramRetry('sendMessage_test', { chatId }, () => b.sendMessage(chatId, text, { parse_mode: 'HTML' }), { maxAttempts: 3 });
    } catch (e) {
      const reason = e.message || String(e);
      logError('test_failed', { chatId, message: reason });
      await withTelegramRetry('sendMessage_test_error', { chatId }, () => b.sendMessage(chatId, '❌ 服务暂时繁忙，请稍后再试。', { parse_mode: 'HTML' }), { maxAttempts: 3 });
    }
  }));

  // 测试推送：/push 标题|链接|描述
  b.onText(/^\/push\s+(.+)/, wrapWithRateLimit('/push', async (msg, match) => {
    const chatId = msg.chat.id;
    const raw = match[1].trim();
    const [title = '测试', link = '', description = ''] = raw.split('|').map((s) => s.trim());
    try {
      await pushToChat(chatId, { title, link: link || undefined, description });
      await withTelegramRetry('sendMessage_push_ack', { chatId }, () => b.sendMessage(chatId, '✅ 推送测试已发送。'), { maxAttempts: 3 });
    } catch (e) {
      const reason = e.message || String(e);
      logError('push_test_failed', { chatId, message: reason });
      await withTelegramRetry('sendMessage_push_ack_error', { chatId }, () => b.sendMessage(chatId, '❌ 服务暂时繁忙，请稍后再试。'), { maxAttempts: 3 });
    }
  }));

  // 任意消息：先检查是否为两步命令的参数，再考虑自动回复「收到」
  b.on('message', wrapWithRateLimit('message', async (msg) => {
    const text = msg.text;
    const chatId = msg.chat.id;
    if (text && !text.startsWith('/')) {
      const handled = await handlePendingParam(b, chatId, text.trim());
      if (handled) return;
    }
    if (!DEFAULT_REPLY_MODE) return;
    if (!text || text.startsWith('/')) return;
    await withTelegramRetry(
      'sendMessage_auto_reply',
      { chatId, userId: msg?.from?.id ? String(msg.from.id) : '' },
      () => b.sendMessage(chatId, '测试自动回复，后续可调用AI模型/自建数据库', { reply_to_message_id: msg.message_id }),
      { maxAttempts: 3 }
    );
  }));
}
