/**
 * Techub RSS API：文章、快讯
 * 可选通过 redis.js 缓存，减少重复请求
 */

import { XMLParser } from 'fast-xml-parser';
import { getRedisClient, getCache, setCache, CACHE_TTL_SEC, REDIS_DEBUG } from '../redis.js';

export const RSS_URLS = {
  main: 'https://techub.news/server/api/v1/articles/rss.xml',
  articles: 'https://techub.news/server/api/v1/articles/rss.xml?type=1',
  newsFlashes: 'https://techub.news/server/api/v1/articles/rss.xml?type=2',
};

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
 * 拉取并解析 RSS（不经过缓存）
 */
export async function fetchRss(url) {
  const res = await fetch(url, {
    headers: { Accept: 'application/xml, text/xml' },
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
 * 带 Redis 缓存的 RSS 获取；未配置 Redis 时直接请求 API
 */
export async function fetchRssCached(url) {
  const redis = await getRedisClient();
  if (!redis) {
    const data = await fetchRss(url);
    console.log('资料来源API');
    return data;
  }

  const key = urlToCacheKey(url);
  const raw = await getCache(key);
  if (raw != null && raw !== '') {
    if (REDIS_DEBUG) console.log('[Redis] 缓存命中:', key);
    console.log('资料来源Redis');
    return JSON.parse(raw);
  }
  if (REDIS_DEBUG) console.log('[Redis] 缓存未命中:', key);

  const data = await fetchRss(url);
  console.log('资料来源API');
  try {
    const str = JSON.stringify(data);
    if (str.length < 512 * 1024 * 1024) {
      await setCache(key, str, CACHE_TTL_SEC);
    }
  } catch (e) {
    if (e instanceof TypeError && e.message?.includes('circular')) {
      console.warn('[Techhub] 数据无法序列化，跳过缓存');
    }
  }
  return data;
}
