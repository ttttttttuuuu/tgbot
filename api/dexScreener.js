/**
 * DEXScreener REST API 调用
 * - 链上流动性（pair.liquidity.usd）
 * - DEX 成交量（pair.volume.h24 等）
 *
 * 端点（公开，无需 key）：
 * - GET https://api.dexscreener.com/latest/dex/pairs/{chainId}/{pairId}
 * - GET https://api.dexscreener.com/latest/dex/search?q=QUERY
 * - GET https://api.dexscreener.com/token-pairs/v1/{chainId}/{tokenAddress}
 *
 * 若 fetch failed，可设置 DEXSCREENER_PROXY 或 TELEGRAM_PROXY（HTTP 代理）：
 * - DEXSCREENER_PROXY=http://127.0.0.1:7890
 */

const BASE_URL = (process.env.DEXSCREENER_API_BASE || 'https://api.dexscreener.com').replace(/\/$/, '');
const PROXY_URL = (process.env.DEXSCREENER_PROXY || process.env.TELEGRAM_PROXY || '').trim();
const REQUEST_TIMEOUT_MS = 25000;

async function fetchWithOptionalProxy(url, options = {}) {
  const controller = new AbortController();
  const to = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const opts = {
    headers: { Accept: 'application/json', ...options.headers },
    signal: controller.signal,
    ...options,
  };
  if (PROXY_URL && (PROXY_URL.startsWith('http://') || PROXY_URL.startsWith('https://'))) {
    try {
      const { fetch: undiciFetch, ProxyAgent } = await import('undici');
      const agent = new ProxyAgent(PROXY_URL);
      const res = await undiciFetch(url, { ...opts, dispatcher: agent });
      clearTimeout(to);
      return res;
    } catch (e) {
      clearTimeout(to);
      console.warn('[DEXScreener] 代理未生效，使用直连:', e.message);
    }
  }
  try {
    const res = await fetch(url, opts);
    clearTimeout(to);
    return res;
  } catch (e) {
    clearTimeout(to);
    throw e;
  }
}

async function requestJson(path) {
  const url = path.startsWith('http') ? path : `${BASE_URL}${path.startsWith('/') ? '' : '/'}${path}`;
  const res = await fetchWithOptionalProxy(url);
  if (!res.ok) throw new Error(`DEXScreener API ${res.status}: ${url}`);
  return res.json();
}

function num(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : 0;
}

function normalizePair(p) {
  if (!p) return null;
  return {
    chainId: p.chainId,
    dexId: p.dexId,
    pairAddress: p.pairAddress,
    url: p.url,
    baseSymbol: p.baseToken?.symbol,
    quoteSymbol: p.quoteToken?.symbol,
    priceUsd: p.priceUsd,
    liquidityUsd: num(p.liquidity?.usd),
    fdv: num(p.fdv),
    marketCap: num(p.marketCap),
    volume: {
      h24: num(p.volume?.h24),
      h6: num(p.volume?.h6),
      h1: num(p.volume?.h1),
      m5: num(p.volume?.m5),
    },
    txns: p.txns,
    priceChange: p.priceChange,
    labels: p.labels,
    boosts: p.boosts,
  };
}

// ---------- 基础 API ----------

/** 搜索 pairs/tokens（返回 pairs 数组） */
export async function searchDex(query) {
  const q = encodeURIComponent(String(query || '').trim());
  if (!q) return { pairs: [] };
  const data = await requestJson(`/latest/dex/search?q=${q}`);
  const pairs = Array.isArray(data?.pairs) ? data.pairs.map(normalizePair).filter(Boolean) : [];
  return { pairs };
}

/** 获取指定 pair 详情 */
export async function getPair(chainId, pairId) {
  const c = encodeURIComponent(String(chainId || '').trim());
  const p = encodeURIComponent(String(pairId || '').trim());
  if (!c || !p) throw new Error('chainId 与 pairId 不能为空');
  const data = await requestJson(`/latest/dex/pairs/${c}/${p}`);
  const pairs = Array.isArray(data?.pairs) ? data.pairs.map(normalizePair).filter(Boolean) : [];
  return pairs[0] || null;
}

/** 获取 token 在某链上的所有交易对（返回数组） */
export async function getTokenPairs(chainId, tokenAddress) {
  const c = encodeURIComponent(String(chainId || '').trim());
  const t = encodeURIComponent(String(tokenAddress || '').trim());
  if (!c || !t) throw new Error('chainId 与 tokenAddress 不能为空');
  const data = await requestJson(`/token-pairs/v1/${c}/${t}`);
  const pairs = Array.isArray(data) ? data.map(normalizePair).filter(Boolean) : [];
  return pairs;
}

// ---------- 聚合：流动性 + 成交量 ----------

/**
 * 聚合某 token 在某链上的流动性与成交量（以 pairs 维度累加）
 * @param {string} chainId
 * @param {string} tokenAddress
 * @param {object} [opts]
 * @param {number} [opts.limit=20] - 参与聚合的 pairs 数量（按 liquidityUsd 降序取前 N）
 */
export async function getTokenLiquidityAndVolume(chainId, tokenAddress, opts = {}) {
  const limit = Math.max(1, Math.min(50, Number(opts.limit ?? 20)));
  const pairs = await getTokenPairs(chainId, tokenAddress);
  const sorted = pairs
    .slice()
    .sort((a, b) => (b.liquidityUsd || 0) - (a.liquidityUsd || 0))
    .slice(0, limit);

  const totalLiquidityUsd = sorted.reduce((s, p) => s + num(p.liquidityUsd), 0);
  const totalVolumeH24Usd = sorted.reduce((s, p) => s + num(p.volume?.h24), 0);
  const totalVolumeH6Usd = sorted.reduce((s, p) => s + num(p.volume?.h6), 0);

  return {
    chainId,
    tokenAddress,
    totalLiquidityUsd,
    totalVolume: { h24: totalVolumeH24Usd, h6: totalVolumeH6Usd },
    pairsCount: pairs.length,
    usedPairs: sorted,
  };
}

