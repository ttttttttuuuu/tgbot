/**
 * Redis 封装：连接、缓存读写、定期清理、/test 用测活
 * 未配置 REDIS_URL 或连接失败后本进程内不再使用 Redis
 */

const REDIS_URL = (process.env.REDIS_URL || '').trim();
const CACHE_TTL_SEC = 600; // 10 分钟
const CACHE_CLEAR_INTERVAL_MS = 10 * 60 * 1000; // 10 分钟定期清理
const REDIS_DEBUG = process.env.REDIS_DEBUG === '1' || process.env.REDIS_DEBUG === 'true';
const TEST_REDIS_KEY = 'rss:test:hi';

let redisClient = null;
let redisDisabled = false;
let cacheClearTimer = null;

function isRedisConnectionError(err) {
  const code = err?.code ?? err?.errno;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ENOTFOUND' || code === 'ETIMEDOUT';
}

/**
 * 获取 Redis 客户端（懒连接）。未配置或已禁用时返回 null
 * 注意：Redis 仅用于缓存/加速，不应影响 Bot 正常运行。
 * 因此所有 Redis 异常都只记录日志并降级为“直连 API / 不使用缓存”。
 */
export async function getRedisClient() {
  if (!REDIS_URL || redisDisabled) return null;
  if (redisClient) return redisClient;
  try {
    const { default: Redis } = await import('ioredis');
    redisClient = new Redis(REDIS_URL, { lazyConnect: true });
    redisClient.on('error', (err) => {
      // 不要让 Redis 报错影响主流程：仅记录日志并在本进程内禁用缓存
      console.log('[Redis]', err?.message || String(err));
      if (isRedisConnectionError(err)) {
        redisDisabled = true;
        redisClient = null;
        console.warn('[Redis] 连接异常，本次进程内已禁用缓存');
      }
    });
    if (REDIS_DEBUG) console.log('[Redis] 客户端已创建');
    return redisClient;
  } catch (e) {
    console.warn('[Redis] 未安装 ioredis 或初始化失败:', e.message);
    return null;
  }
}

function scheduleCacheClear(redis, keyPrefix = 'rss:') {
  if (cacheClearTimer || !redis) return;
  cacheClearTimer = setInterval(async () => {
    try {
      const keys = await redis.keys(keyPrefix + '*');
      if (keys.length) await redis.del(...keys);
    } catch (e) {
      // 定期清理失败不影响缓存读写与 Bot 主流程
      console.log('[Redis] 定期清理失败:', e?.message || String(e));
    }
  }, CACHE_CLEAR_INTERVAL_MS);
}

/**
 * 读取缓存，返回原始字符串，无则返回 null
 */
export async function getCache(key) {
  const redis = await getRedisClient();
  if (!redis) return null;
  try {
    return await redis.get(key);
  } catch (e) {
    if (isRedisConnectionError(e)) {
      redisDisabled = true;
      redisClient = null;
      console.warn('[Redis] 读缓存失败，已禁用:', e.message);
    }
    return null;
  }
}

/**
 * 写入缓存，ttlSec 默认 10 分钟。若 key 以 rss: 开头会启动定期清理定时器
 */
export async function setCache(key, value, ttlSec = CACHE_TTL_SEC) {
  const redis = await getRedisClient();
  if (!redis) return;
  try {
    await redis.setex(key, ttlSec, value);
    if (key.startsWith('rss:')) scheduleCacheClear(redis, 'rss:');
    if (REDIS_DEBUG) console.log('[Redis] 已写入缓存:', key);
  } catch (e) {
    if (e instanceof TypeError && e.message?.includes('circular')) {
      console.warn('[Redis] 数据无法序列化，跳过缓存');
    } else if (isRedisConnectionError(e)) {
      redisDisabled = true;
      redisClient = null;
      console.warn('[Redis] 写缓存失败，已禁用:', e.message);
    } else {
      // 其它异常同样只降级，不影响主流程
      console.log('[Redis] 写缓存异常(已忽略):', e?.message || String(e));
    }
  }
}

/**
 * 用于 /test 命令：首次返回 "hi" 并写入 "hi redis"，之后返回 "hi redis"
 */
export async function getTestRedisMessage() {
  const redis = await getRedisClient();
  if (!redis) return 'hi (Redis 未配置或不可用)';
  try {
    const val = await getCache(TEST_REDIS_KEY);
    if (val === 'hi redis') return val;
    await setCache(TEST_REDIS_KEY, 'hi redis', CACHE_TTL_SEC);
    return 'hi';
  } catch (e) {
    return 'hi (Redis 异常: ' + (e.message || String(e)) + ')';
  }
}

export { CACHE_TTL_SEC, REDIS_DEBUG };
