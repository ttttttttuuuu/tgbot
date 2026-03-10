/**
 * GoPlus Token Security (v1)
 * Endpoint:
 *   GET https://api.gopluslabs.io/api/v1/token_security/{chain_id}?contract_addresses=0x...
 *
 * 可选：
 * - GOPLUS_API_KEY: Authorization: Bearer <token>
 * - GOPLUS_PROXY: HTTP 代理；未设置则复用 TELEGRAM_PROXY
 */

const BASE_URL = (process.env.GOPLUS_API_BASE || 'https://api.gopluslabs.io').replace(/\/$/, '');
const API_KEY = (process.env.GOPLUS_API_KEY || '').trim();
const PROXY_URL = (process.env.GOPLUS_PROXY || process.env.TELEGRAM_PROXY || '').trim();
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
      console.warn('[GoPlus] 代理未生效，使用直连:', e.message);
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

function normalizeAddress(addr) {
  return String(addr || '').trim().toLowerCase();
}

/**
 * 获取单个 token 的安全信息
 * @param {string} chainId - GoPlus chain_id（如 "1","56","42161","tron"）
 * @param {string} tokenAddress - 合约地址
 * @returns {Promise<{raw: any, token: any}>}
 */
export async function getTokenSecurity(chainId, tokenAddress) {
  const cid = String(chainId || '').trim();
  const addr = String(tokenAddress || '').trim();
  if (!cid) throw new Error('chain_id 不能为空');
  if (!addr) throw new Error('token 地址不能为空');

  const url = `${BASE_URL}/api/v1/token_security/${encodeURIComponent(cid)}?contract_addresses=${encodeURIComponent(addr)}`;
  const headers = {};
  if (API_KEY) headers.Authorization = `Bearer ${API_KEY}`;

  const res = await fetchWithOptionalProxy(url, { headers });
  if (!res.ok) throw new Error(`GoPlus API ${res.status}: ${url}`);
  const data = await res.json();

  // 通用结构：{ code, message, result: { [addressLower]: {...} } }
  const key = normalizeAddress(addr);
  const token = data?.result?.[key] ?? data?.result?.[addr] ?? null;
  return { raw: data, token };
}

/**
 * 获取 NFT 合约安全信息
 * @param {string} chainId - 链 id（如 "1","56"）
 * @param {string} contractAddress - NFT 合约地址
 * @param {string} [tokenId] - 可选 token_id
 * @returns {Promise<{raw: any, nft: any}>}
 */
export async function getNftSecurity(chainId, contractAddress, tokenId) {
  const cid = String(chainId || '').trim();
  const addr = String(contractAddress || '').trim();
  if (!cid) throw new Error('chain_id 不能为空');
  if (!addr) throw new Error('NFT 合约地址不能为空');

  let url = `${BASE_URL}/api/v1/nft_security/${encodeURIComponent(cid)}?contract_addresses=${encodeURIComponent(addr)}`;
  if (tokenId != null && String(tokenId).trim() !== '') {
    url += `&token_id=${encodeURIComponent(String(tokenId).trim())}`;
  }
  const headers = {};
  if (API_KEY) headers.Authorization = `Bearer ${API_KEY}`;

  const res = await fetchWithOptionalProxy(url, { headers });
  if (!res.ok) throw new Error(`GoPlus API ${res.status}: ${url}`);
  const data = await res.json();

  const key = normalizeAddress(addr);
  const result = data?.result;
  const nft = (result && typeof result === 'object' && (result[key] ?? result[addr]))
    ? (result[key] ?? result[addr])
    : (result && typeof result === 'object' && result.nft_name !== undefined ? result : null);
  return { raw: data, nft };
}

/**
 * 获取地址安全信息（是否恶意地址等）
 * @param {string} address - 钱包/合约地址
 * @param {string} [chainId] - 可选链 id，部分结果依赖链
 * @returns {Promise<{raw: any, result: any}>}
 */
export async function getAddressSecurity(address, chainId) {
  const addr = String(address || '').trim();
  if (!addr) throw new Error('地址不能为空');

  let url = `${BASE_URL}/api/v1/address_security/${encodeURIComponent(addr)}`;
  if (chainId != null && String(chainId).trim() !== '') {
    url += `?chain_id=${encodeURIComponent(String(chainId).trim())}`;
  }
  const headers = {};
  if (API_KEY) headers.Authorization = `Bearer ${API_KEY}`;

  const res = await fetchWithOptionalProxy(url, { headers });
  if (!res.ok) throw new Error(`GoPlus API ${res.status}: ${url}`);
  const data = await res.json();
  const result = data?.result ?? null;
  return { raw: data, result };
}

