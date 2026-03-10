/**
 * Telegram DeFi 类消息展示工具（可复用）
 * 用于 /protocols、/chains 等，让列表更清晰、有层次、带 emoji
 */

const SEP = '──────────────────';
const MAX_MESSAGE_LENGTH = 4080;

function escapeHtml(s) {
  if (s == null || s === '') return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 只保留安全可打印字符，避免 API 返回异常字符导致 Telegram 报错 */
function safeStr(s, maxLen = 50) {
  if (s == null || s === '') return '';
  const str = String(s)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim();
  return str.slice(0, maxLen);
}

/** TVL 转简短显示：27.1B / 1.2M，数字用 <code> 对齐 */
export function formatTvl(v) {
  const num = Number(v);
  if (v == null || v === '' || Number.isNaN(num)) return '<code>  -  </code>';
  const s = num >= 1e9 ? (num / 1e9).toFixed(2) + 'B' : (num / 1e6).toFixed(2) + 'M';
  return `<code>$${s.padStart(7)}</code>`;
}

/** 排名前缀：统一使用数字序号 */
export function rankBadge(i) {
  return ` ${i + 1}.`;
}

/** 24h 涨跌：带方向 emoji（change 可能是 string/number） */
export function changeBadge(change) {
  const num = Number(change);
  if (change == null || change === '' || Number.isNaN(num)) return '<code>  -  </code>';
  const emoji = num >= 0 ? '📈' : '📉';
  const sign = num >= 0 ? '+' : '';
  return `${emoji} <code>${sign}${num.toFixed(1)}%</code>`;
}

/** 简易比例条（0~1），用于视觉对比 */
export function bar(ratio, width = 8) {
  const n = Number(ratio);
  if (Number.isNaN(n) || n <= 0) return '░'.repeat(width);
  const filled = Math.min(width, Math.max(0, Math.round(n * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

/**
 * 组装协议 TVL 列表消息（前 N 条，带奖牌、24h、分类）
 */
export function formatProtocolsMessage(protocols, limit = 15) {
  try {
    const arr = Array.isArray(protocols) ? protocols : [];
    const top = arr
      .filter((p) => {
        const t = Number(p?.tvl);
        return !Number.isNaN(t) && t > 0;
      })
      .sort((a, b) => (Number(b.tvl) || 0) - (Number(a.tvl) || 0))
      .slice(0, limit);
    const maxTvl = Number(top[0]?.tvl) || 1;

    const lines = top.map((p, i) => {
      const rank = rankBadge(i);
      const name = escapeHtml(safeStr(p.name || p.slug || '?', 22));
      const tvlStr = formatTvl(p.tvl);
      const ch = changeBadge(p.change_1d);
      const cat = p.category ? ` · <i>${escapeHtml(safeStr(p.category, 10))}</i>` : '';
      const barStr = maxTvl > 0 ? ' ' + bar(Number(p.tvl) / maxTvl, 6) : '';
      return `${rank} ${name}${barStr}\n   ${tvlStr}  24h ${ch}${cat}`;
    });

    const header = '📊 <b>DeFi 协议 TVL</b> · 前' + limit + '名\n' + SEP;
    const footer = '\n<i>数据来源 DefiLlama · 回复 /chains 看链排名</i>';
    let text = lines.length ? header + '\n\n' + lines.join('\n\n') + footer : header + '\n\n暂无数据';
    if (text.length > MAX_MESSAGE_LENGTH) text = text.slice(0, MAX_MESSAGE_LENGTH - 20) + '\n\n…(已截断)';
    return text;
  } catch (e) {
    console.error('[formatProtocolsMessage]', e.message || e);
    return '📊 <b>DeFi 协议 TVL</b>\n\n⚠️ 列表生成失败，请稍后再试。';
  }
}

/**
 * 组装链 TVL 排名消息（前 N 条，带奖牌、比例条）
 */
export function formatChainsMessage(chains, limit = 15) {
  try {
    const arr = Array.isArray(chains) ? chains : [];
    const top = arr.slice(0, limit);
    const maxTvl = Number(top[0]?.tvl) || 1;

    const lines = top.map((c, i) => {
      const rank = rankBadge(i);
      const name = escapeHtml(safeStr(c.name || '?', 18));
      const tvlStr = formatTvl(c.tvl);
      const barStr = maxTvl > 0 ? ' ' + bar(Number(c.tvl || 0) / maxTvl, 8) : '';
      return `${rank} ${name}${barStr}\n   ${tvlStr}`;
    });

    const header = '⛓ <b>链 TVL 排名</b> · 前' + limit + '名\n' + SEP;
    const footer = '\n<i>数据来源 DefiLlama · 回复 /protocols 看协议列表</i>';
    let text = lines.length ? header + '\n\n' + lines.join('\n\n') + footer : header + '\n\n暂无数据';
    if (text.length > MAX_MESSAGE_LENGTH) text = text.slice(0, MAX_MESSAGE_LENGTH - 20) + '\n\n…(已截断)';
    return text;
  } catch (e) {
    console.error('[formatChainsMessage]', e.message || e);
    return '⛓ <b>链 TVL 排名</b>\n\n⚠️ 列表生成失败，请稍后再试。';
  }
}
