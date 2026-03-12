/**
 * 主入口：可选启用 Redis，启动 Telegram Bot
 * 环境变量：
 *   TELEGRAM_BOT_TOKEN - 必填，Bot 令牌
 *   REDIS_URL          - 可选，配置则启用 RSS 等缓存
 *   ENABLE_REDIS       - 可选，设为 0 或 false 时即使有 REDIS_URL 也不连接（用于仅跑 Bot 不跑缓存）
 */

import 'dotenv/config';
import { getRedisClient } from './redis.js';
import { initBot } from './telegrambot.js';

const BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const REDIS_URL = (process.env.REDIS_URL || '').trim();
const ENABLE_REDIS = process.env.ENABLE_REDIS !== '0' && process.env.ENABLE_REDIS !== 'false';

/** Telegram Bot Token 格式大致为 123456789:ABCdef... ，仅做简单校验 */
function isLikelyValidToken(token) {
  return token.length > 20 && /^\d+:[A-Za-z0-9_-]+$/.test(token);
}

async function main() {
  if (!BOT_TOKEN) {
    console.error('请设置环境变量 TELEGRAM_BOT_TOKEN（在 .env 中填写）');
    process.exit(1);
  }
  if (!isLikelyValidToken(BOT_TOKEN)) {
    console.error('TELEGRAM_BOT_TOKEN 格式不正确。');
    console.error('请到 Telegram 找 @BotFather 创建/查看 Bot，复制完整 token（形如 123456789:ABCdef...），不要带引号或多余空格。');
    process.exit(1);
  }

  if (REDIS_URL && ENABLE_REDIS) {
    try {
      const redis = await getRedisClient();
      if (redis) console.log('[App] Redis 已启用，RSS 等将使用缓存');
    } catch (e) {
      console.warn('[App] Redis 未连接，将直连 API:', e.message);
    }
  } else {
    if (!REDIS_URL) console.log('[App] 未配置 REDIS_URL，不启用 Redis');
    else console.log('[App] ENABLE_REDIS 已关闭，不连接 Redis');
  }

  initBot(BOT_TOKEN, { polling: true });
  console.log('[App] Telegram Bot 已启动（polling），按 Ctrl+C 退出。');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
