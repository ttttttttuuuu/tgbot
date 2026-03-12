/**
 * 分发微服务：独立 HTTP 服务，按请求体中的 content + targets 将订阅内容推送到 TG 等平台
 *
 * 场景：网站在后台保存订阅与接入配置后，有新内容时调用本服务，由本服务按规则分发到指定 TG 群/频道/用户。
 * 与交互式 Bot（app.js）分离：本服务仅做推送，不拉取 update（polling: false），可与 Bot 共用同一 Token。
 *
 * 环境变量：
 *   TELEGRAM_BOT_TOKEN - 必填，用于推送
 *   DISTRIBUTION_PORT  - 可选，HTTP 端口，默认 3090
 *   TELEGRAM_PROXY     - 可选，与 telegrambot 一致
 */

import 'dotenv/config';
import http from 'http';
import { initBot, pushToChat } from '../telegrambot.js';
import { logInfo, logWarn, logError } from '../utils/logger.js';

const PORT = Number(process.env.DISTRIBUTION_PORT || 3090);
const BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();

/** 读取请求 body 为 JSON，限制 512KB */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const max = 512 * 1024;
    let buf = '';
    req.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > max) {
        req.destroy();
        reject(new Error('body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(buf ? JSON.parse(buf) : {});
      } catch (e) {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

/** 发送 JSON 响应 */
function sendJson(res, statusCode, data) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(JSON.stringify(data));
}

/** 校验 content 最少需有 title */
function normalizeContent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = raw.title != null ? String(raw.title).trim() : '';
  if (!title) return null;
  return {
    title,
    link: raw.link != null ? String(raw.link).trim() : undefined,
    description: raw.description != null ? String(raw.description) : undefined,
    image: raw.image != null ? String(raw.image).trim() : undefined,
    pubDate: raw.pubDate != null ? String(raw.pubDate) : undefined,
    author: raw.author != null ? String(raw.author) : undefined,
  };
}

/** 分发到 Telegram：对 targets.telegram 中每个 chatId 调用 pushToChat，有限并发 */
async function distributeToTelegram(content, chatIds) {
  const list = Array.isArray(chatIds) ? chatIds.filter((id) => id != null && String(id).trim() !== '') : [];
  const uniq = [...new Set(list.map((id) => String(id).trim()))];
  const results = [];
  const concurrency = Math.min(5, Math.max(1, uniq.length));
  let idx = 0;
  const worker = async () => {
    while (idx < uniq.length) {
      const i = idx++;
      const chatId = uniq[i];
      try {
        await pushToChat(chatId, content);
        results.push({ chatId, success: true });
      } catch (err) {
        results.push({ chatId, success: false, error: err?.message || String(err) });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return {
    sent: results.filter((r) => r.success).length,
    failed: results.filter((r) => !r.success).length,
    results,
  };
}

const server = http.createServer(async (req, res) => {
  const url = req.url || '/';
  const method = req.method || 'GET';

  // GET /health：存活探测，便于运维/负载均衡
  if (method === 'GET' && (url === '/health' || url === '/api/health')) {
    sendJson(res, 200, { status: 'ok', service: 'distribution' });
    return;
  }

  // POST /api/distribute：接收 content + targets，按规则分发（目前仅 TG）
  if (method === 'POST' && (url === '/api/distribute' || url === '/distribute')) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      logWarn('distribution_bad_request', { reason: e?.message || 'body parse error' });
      sendJson(res, 400, { ok: false, error: 'invalid body or json' });
      return;
    }

    const content = normalizeContent(body.content);
    if (!content) {
      sendJson(res, 400, { ok: false, error: 'content.title is required' });
      return;
    }

    const targets = body.targets && typeof body.targets === 'object' ? body.targets : {};
    const telegramIds = targets.telegram;

    if (!telegramIds || !Array.isArray(telegramIds) || telegramIds.length === 0) {
      sendJson(res, 200, {
        ok: true,
        telegram: { sent: 0, failed: 0, results: [], message: 'targets.telegram empty or missing' },
      });
      return;
    }

    const t0 = Date.now();
    try {
      const telegram = await distributeToTelegram(content, telegramIds);
      logInfo('distribution_done', {
        durationMs: Date.now() - t0,
        sent: telegram.sent,
        failed: telegram.failed,
        chatCount: telegramIds.length,
      });
      sendJson(res, 200, { ok: true, telegram });
    } catch (e) {
      logError('distribution_error', { durationMs: Date.now() - t0, message: e?.message || String(e) });
      sendJson(res, 500, { ok: false, error: e?.message || 'distribution failed' });
    }
    return;
  }

  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ error: 'not found' }));
});

async function main() {
  if (!BOT_TOKEN) {
    logError('distribution_start_fail', { message: 'TELEGRAM_BOT_TOKEN is required' });
    process.exit(1);
  }

  // 仅推送、不拉取 update，与 app.js 的 polling 互不冲突
  initBot(BOT_TOKEN, { polling: false });
  server.listen(PORT, () => {
    logInfo('distribution_listen', { port: PORT, path: 'POST /api/distribute', health: 'GET /health' });
  });
}

server.on('error', (err) => {
  logError('distribution_server_error', { message: err?.message || String(err) });
  process.exit(1);
});

main().catch((e) => {
  logError('distribution_main_error', { message: e?.message || String(e) });
  process.exit(1);
});
