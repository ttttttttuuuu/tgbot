/**
 * Techub RSS 接口调用
 * - 主 RSS：文章 + 快讯
 * - 仅文章 (type=1)
 * - 仅快讯 (type=2)
 * - 可选 Redis 缓存，每 10 分钟清理，避免重复请求 API
 */

import { XMLParser } from 'fast-xml-parser';

const RSS_URLS = {
  main: 'https://techub.news/server/api/v1/articles/rss.xml',
  articles: 'https://techub.news/server/api/v1/articles/rss.xml?type=1',
  newsFlashes: 'https://techub.news/server/api/v1/articles/rss.xml?type=2',
};

const REDIS_URL = (process.env.REDIS_URL || '').trim();
const CACHE_TTL_SEC = 600; // 10 分钟
const CACHE_CLEAR_INTERVAL_MS = 10 * 60 * 1000; // 10 分钟定期清理
const REDIS_DEBUG = process.env.REDIS_DEBUG === '1' || process.env.REDIS_DEBUG === 'true';

let redisClient = null;
/** 连接失败后本进程内不再使用 Redis，避免反复重连 */
let redisDisabled = false;

function isRedisConnectionError(err) {
  const code = err?.code ?? err?.errno;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ENOTFOUND' || code === 'ETIMEDOUT';
}

async function getRedisClient() {
  if (!REDIS_URL || redisDisabled) return null;
  if (redisClient) return redisClient;
  try {
    const { default: Redis } = await import('ioredis');
    redisClient = new Redis(REDIS_URL, { lazyConnect: true });
    redisClient.on('error', (err) => {
      console.error('[Redis]', err.message);
      if (isRedisConnectionError(err)) {
        redisDisabled = true;
        redisClient = null;
        console.warn('[Redis] 连接异常，本次进程内已禁用缓存，请检查 Redis 是否启动或 REDIS_URL 是否正确');
      }
    });
    if (REDIS_DEBUG) console.log('[Redis] 客户端已创建，首次请求时连接');
    return redisClient;
  } catch (e) {
    console.warn('[Redis] 未安装 ioredis 或初始化失败，将不使用缓存:', e.message);
    return null;
  }
}

// 启动时若用 Redis 则启动定期清理（仅在实际使用 Redis 后初始化）
let cacheClearTimer = null;
function scheduleCacheClear(redis) {
  if (cacheClearTimer || !redis) return;
  cacheClearTimer = setInterval(async () => {
    try {
      const keys = await redis.keys('rss:*');
      if (keys.length) await redis.del(...keys);
    } catch (e) {
      console.error('[Redis] 定期清理失败:', e.message);
    }
  }, CACHE_CLEAR_INTERVAL_MS);
}

function urlToCacheKey(url) {
  if (url === RSS_URLS.articles) return 'rss:articles';
  if (url === RSS_URLS.newsFlashes) return 'rss:newsFlashes';
  if (url === RSS_URLS.main) return 'rss:main';
  return 'rss:' + encodeURIComponent(url).slice(0, 80);
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
});

/**
 * 获取并解析 RSS
 * @param {string} url - RSS 地址
 * @returns {Promise<object>} 解析后的 channel 与 items
 */
async function fetchRss(url) {
  const res = await fetch(url, {
    headers: { 'Accept': 'application/xml, text/xml' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  const xml = await res.text();
  const doc = parser.parse(xml);
  const channel = doc?.rss?.channel ?? doc?.feed;
  if (!channel) throw new Error('无效的 RSS 结构');
  const rawItems = Array.isArray(channel.item) ? channel.item : (channel.item ? [channel.item] : []);
  return { channel, items: rawItems };
}

/**
 * 带 Redis 缓存的 RSS 获取，避免重复调用 API；缓存每 10 分钟过期并定期清理
 * 未配置 REDIS_URL 时直接调用 fetchRss
 * @param {string} url - RSS 地址
 * @returns {Promise<object>} 解析后的 channel 与 items
 */
async function fetchRssCached(url) {
  const redis = await getRedisClient();
  if (!redis) {
    const data = await fetchRss(url);
    console.log('资料来源API');
    return data;
  }

  const key = urlToCacheKey(url);
  try {
    const raw = await redis.get(key);
    if (raw != null && raw !== '') {
      if (REDIS_DEBUG) console.log('[Redis] 缓存命中:', key);
      console.log('资料来源Redis');
      return JSON.parse(raw);
    }
    if (REDIS_DEBUG) console.log('[Redis] 缓存未命中:', key);
  } catch (e) {
    if (isRedisConnectionError(e)) {
      redisDisabled = true;
      redisClient = null;
      console.warn('[Redis] 连接失败，已禁用缓存:', e.message);
    } else {
      console.warn('[Redis] 读缓存失败，回退到请求 API:', e.message);
    }
    const data = await fetchRss(url);
    console.log('资料来源API');
    return data;
  }

  const data = await fetchRss(url);
  console.log('资料来源API');
  try {
    const str = JSON.stringify(data);
    if (str.length > 512 * 1024 * 1024) {
      console.warn('[Redis] 数据过大，跳过写入缓存');
    } else {
      await redis.setex(key, CACHE_TTL_SEC, str);
      scheduleCacheClear(redis);
      if (REDIS_DEBUG) console.log('[Redis] 已写入缓存:', key);
    }
  } catch (e) {
    if (e instanceof TypeError && e.message && e.message.includes('circular')) {
      console.warn('[Redis] 数据无法序列化（含循环引用），跳过缓存');
    } else if (isRedisConnectionError(e)) {
      redisDisabled = true;
      redisClient = null;
      console.warn('[Redis] 写缓存时连接失败，已禁用缓存:', e.message);
    } else {
      console.warn('[Redis] 写缓存失败:', e.message);
    }
  }
  return data;
}

/**
 * 打印 channel 信息
 */
function printChannel(channel, label) {
  console.log('\n' + '='.repeat(60));
  console.log(`📡 ${label}`);
  console.log('='.repeat(60));
  console.log('Channel:');
  console.log('  title:', channel.title ?? '(无)');
  console.log('  link:', channel.link ?? '(无)');
  console.log('  description:', (channel.description ?? '(无)').slice(0, 80) + '...');
  console.log('  language:', channel.language ?? '(无)');
  console.log('  copyright:', channel.copyright ?? '(无)');
  console.log('  pubDate:', channel.pubDate ?? '(无)');
  console.log('  ttl:', channel.ttl ?? '(无)');
}

/**
 * 打印 items 列表（标题、链接、日期等）
 */
function printItems(items, max = 5) {
  console.log('\nItems (最多显示 ' + max + ' 条):');
  items.slice(0, max).forEach((item, i) => {
    console.log(`  [${i + 1}] ${item.title ?? '(无标题)'}`);
    console.log('      link:', item.link ?? '(无)');
    console.log('      image:', item.image ?? '(无)');
    console.log('      pubDate:', item.pubDate ?? '(无)');
    console.log('      author:', item.author ?? '(无)');
    console.log('      guid:', item.guid ?? '(无)');
    if (item.content) {
      const preview = (typeof item.content === 'string' ? item.content : item.content['#text'] || '').slice(0, 60);
      console.log('      content:', preview + (preview.length >= 60 ? '...' : ''));
    }
    console.log('');
  });
  if (items.length > max) {
    console.log('  ... 共 ' + items.length + ' 条\n');
  }
}

/**
 * 依次请求三个 API 并解析、打印
 */
async function main() {
  const list = [
    { key: 'main', label: '主 RSS（文章 + 快讯）', url: RSS_URLS.main },
    { key: 'articles', label: '仅文章 (type=1)', url: RSS_URLS.articles },
    { key: 'newsFlashes', label: '仅快讯 (type=2)', url: RSS_URLS.newsFlashes },
  ];

  for (const { key, label, url } of list) {
    try {
      const { channel, items ,max=1} = await fetchRss(url);
    //   printChannel(channel, label);
      printItems(items);
    } catch (err) {
      console.error(`\n❌ ${label}\n   URL: ${url}\n   错误:`, err.message);
    }
  }
}

const TEST_REDIS_KEY = 'rss:test:hi';

/**
 * 用于 /test 命令：每次调用先查 Redis。不存在则返回 "hi" 并存入 "hi redis"；存在则返回 Redis 中的值。key 10 分钟后过期。
 * @returns {Promise<string>} "hi" | "hi redis" | "hi (Redis 未配置或不可用)"
 */
async function getTestRedisMessage() {
  const redis = await getRedisClient();
  if (!redis) return 'hi (Redis 未配置或不可用)';
  try {
    const val = await redis.get(TEST_REDIS_KEY);
    if (val === 'hi redis') return val;
    await redis.setex(TEST_REDIS_KEY, CACHE_TTL_SEC, 'hi redis');
    scheduleCacheClear(redis);
    return 'hi';
  } catch (e) {
    return 'hi (Redis 异常: ' + (e.message || String(e)) + ')';
  }
}

// 导出供其他模块使用
export { fetchRss, fetchRssCached, RSS_URLS, printChannel, printItems, getTestRedisMessage };

// main();
