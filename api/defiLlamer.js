/**
 * DefiLlama REST API 调用
 * - DeFi TVL：全协议 TVL、单协议 TVL
 * - 协议对比：多协议详情并排
 * - 链排名：全链 TVL 排名
 * 文档: https://api-docs.defillama.com/
 * 免费 Base: https://api.llama.fi（protocols, protocol/{id}, tvl/{id}, chains）
 * 若 fetch failed，可设置 DEFILLAMA_PROXY 或 TELEGRAM_PROXY（如 http://127.0.0.1:7890）走代理
 */

const BASE_URL = process.env.DEFILLAMA_API_BASE || 'https://api.llama.fi';
const API_KEY = process.env.DEFILLAMA_API_KEY || '';
const PROXY_URL = (process.env.DEFILLAMA_PROXY || process.env.TELEGRAM_PROXY || '').trim();
const REQUEST_TIMEOUT_MS = 25000;

function getBaseUrl() {
  if (API_KEY) return `${BASE_URL}/${API_KEY}`;
  return BASE_URL.replace(/\/$/, '');
}

/** 使用可选的代理发起 fetch（Node 内置 fetch 不走代理，需用 undici） */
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
      console.warn('[DefiLlama] 代理未生效，使用直连:', e.message);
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

async function request(path, options = {}) {
  const base = getBaseUrl();
  const url = path.startsWith('http') ? path : `${base}${path.startsWith('/') ? '' : '/'}${path}`;
  const res = await fetchWithOptionalProxy(url, {
    headers: { Accept: 'application/json', ...options.headers },
    ...options,
  });
  if (!res.ok) throw new Error(`DefiLlama API ${res.status}: ${url}`);
  return res.json();
}

async function requestText(path) {
  const base = getBaseUrl();
  const url = path.startsWith('http') ? path : `${base}${path.startsWith('/') ? '' : '/'}${path}`;
  const res = await fetchWithOptionalProxy(url);
  if (!res.ok) throw new Error(`DefiLlama API ${res.status}: ${url}`);
  return res.text();
}

// ---------- DeFi TVL ----------

/**
 * 获取所有协议列表（含当前 TVL、链、涨跌幅等）
 * GET /protocols
 */
export async function getProtocols() {
  return request('/protocols');
}

/**
 * 获取指定协议当前 TVL（仅数字）
 * GET /tvl/{protocol} 返回纯文本数字
 */
export async function getProtocolTvl(protocol) {
  const slug = encodeURIComponent(String(protocol));
  const text = await requestText(`/tvl/${slug}`);
  return parseFloat(text, 10) || 0;
}

/**
 * 获取指定协议详情（含历史 TVL、链 TVL、费用等）
 * GET /protocol/{protocol}
 */
export async function getProtocol(protocol) {
  const slug = encodeURIComponent(String(protocol));
  return request(`/protocol/${slug}`);
}

// ---------- 协议对比 ----------

/**
 * 协议对比：按协议 slug 拉取多个协议详情，返回数组便于并排对比
 * @param {string[]} slugs - 协议 slug 列表，如 ['aave', 'uniswap', 'lido']
 * @returns {Promise<object[]>} 各协议详情
 */
export async function compareProtocols(slugs) {
  if (!Array.isArray(slugs) || slugs.length === 0) return [];
  const list = slugs.map((s) => String(s).trim()).filter(Boolean);
  const results = await Promise.allSettled(list.map((slug) => getProtocol(slug)));
  return results.map((r, i) => {
    if (r.status === 'fulfilled') return r.value;
    console.warn(`[DefiLlama] 协议 "${list[i]}" 获取失败:`, r.reason?.message);
    return null;
  }).filter(Boolean);
}

// ---------- 链排名 ----------

/**
 * 链排名：获取所有链的当前 TVL，按 TVL 降序
 * GET /chains（api.llama.fi 使用 /chains，非 /v2/chains）
 */
export async function getChainsRanking() {
  let data;
  try {
    data = await request('/chains');
  } catch (e) {
    data = await request('/v2/chains');
  }
  const list = Array.isArray(data) ? data : (data?.chains || []);
  return list
    .map((c) => ({
      name: c.name ?? c.chain,
      tvl: c.tvl ?? c.totalLiquidityUSD ?? 0,
      gecko_id: c.gecko_id,
      tokenSymbol: c.tokenSymbol,
      chainId: c.chainId,
    }))
    .sort((a, b) => (b.tvl || 0) - (a.tvl || 0));
}
