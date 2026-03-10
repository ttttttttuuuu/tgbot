/**
 * 链名 / chain_id 解析：支持用户输入链名（如 Ethereum）或 chain_id（如 1）
 */

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
let chains = null;
let byName = null;
let byIdSet = null;

function loadChains() {
  if (chains) return;
  try {
    const path = join(__dirname, '..', 'data', 'chains.json');
    const raw = readFileSync(path, 'utf8');
    chains = JSON.parse(raw);
    byName = new Map();
    byIdSet = new Set();
    for (const { id, name } of chains) {
      const idStr = String(id);
      byIdSet.add(idStr);
      if (name) byName.set(String(name).toLowerCase().trim(), idStr);
    }
  } catch (e) {
    console.warn('[chainResolver] 加载 data/chains.json 失败:', e.message);
    chains = [];
    byName = new Map();
    byIdSet = new Set();
  }
}

/**
 * 将用户输入的链标识解析为 GoPlus API 使用的 chain_id
 * @param {string} input - 链名（如 Ethereum）或 chain_id（如 1、tron）
 * @returns {string|null} - 解析后的 chain_id，无法解析时返回 null
 */
export function resolveChainId(input) {
  loadChains();
  const s = (input || '').trim();
  if (!s) return null;
  if (byIdSet.has(s)) return s;
  const byNameId = byName.get(s.toLowerCase());
  if (byNameId != null) return byNameId;
  return null;
}

/**
 * 是否看起来像 chain_id（数字或已知 id），用于提示
 */
export function isKnownChainId(input) {
  loadChains();
  const s = (input || '').trim();
  return s !== '' && (byIdSet.has(s) || byName.has(s.toLowerCase()));
}
