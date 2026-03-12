/**
 * Telegram 消息格式化工具：escape、数字缩写、RSS 文案、推送文案、DEX 搜索卡片
 */

export function escapeHtml(s) {
  if (s == null || s === '') return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatTvlShort(v) {
  if (v == null || Number.isNaN(Number(v))) return '-';
  const n = Number(v);
  return n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : (n / 1e6).toFixed(2) + 'M';
}

export function formatUsdShort(v) {
  if (v == null || Number.isNaN(Number(v))) return '-';
  const n = Number(v);
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(2) + 'K';
  return n.toFixed(2);
}

/** 清理 RSS 内容：去标签、解码实体、合并空白、截断 */
export function cleanRssContent(raw, maxLen = 60) {
  if (raw == null || raw === '') return '';
  let s = typeof raw === 'string' ? raw : (raw['#text'] ?? '');
  s = s.replace(/<[^>]+>/g, '');
  s = s
    .replace(/&#x0?A;?/gi, '\n')
    .replace(/&#x0?9;?/gi, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCharCode(parseInt(n, 16)));
  s = s.replace(/\s+/g, ' ').trim();
  return s.length <= maxLen ? s : s.slice(0, maxLen) + '…';
}

/** 单条 RSS item 格式化为 TG 文案（标题 + 链接） */
export function formatRssItemCaption(item) {
  const title = (cleanRssContent(item.title, 500) || '无标题').trim();
  const link = item.link || '';
  const lines = [
    `<b>${escapeHtml(title)}</b>`,
    '',
    link ? `🔗 <a href="${link}">阅读全文</a>` : '',
  ].filter(Boolean);
  return lines.join('\n');
}

/** 推送资讯对象格式化为 HTML 文案 */
export function formatPushMessage(content) {
  const title = content.title || '无标题';
  const link = content.link ? `\n🔗 <a href="${content.link}">阅读全文</a>` : '';
  const desc = content.description
    ? `\n\n${escapeHtml(String(content.description).slice(0, 300))}${content.description.length > 300 ? '...' : ''}`
    : '';
  const meta = [content.pubDate, content.author].filter(Boolean).join(' · ');
  const metaLine = meta ? `\n\n<em>${escapeHtml(meta)}</em>` : '';
  return `<b>${escapeHtml(title)}</b>${link}${desc}${metaLine}`;
}

const DEX_PAGE_SIZE = 5;

/**
 * 构建 DEX 搜索分页消息与键盘
 * @returns {{ text: string, reply_markup: object }}
 */
export function buildDexSearchMessage(q, pairs, page) {
  const total = pairs.length;
  const totalPages = Math.max(1, Math.ceil(total / DEX_PAGE_SIZE));
  const p = Math.min(Math.max(0, page), totalPages - 1);
  const start = p * DEX_PAGE_SIZE;
  const slice = pairs.slice(start, start + DEX_PAGE_SIZE);
  const lines = slice.map((it, idx) => {
    const i = start + idx + 1;
    const sym = `${escapeHtml(it.baseSymbol || '?')}/${escapeHtml(it.quoteSymbol || '?')}`;
    const liq = formatUsdShort(it.liquidityUsd);
    const vol = formatUsdShort(it.volume?.h24);
    const chain = escapeHtml(it.chainId || '');
    const url = it.url ? `<a href="${it.url}">打开</a>` : '';
    return (
      `${i}. <b>${sym}</b> · <code>${chain}</code>\n` +
      `   LP <code>$${liq}</code>  ·  V24 <code>$${vol}</code>  ${url}`
    );
  });
  const text =
    `<b>🔎 DEXScreener Search</b>\n` +
    `关键词：<code>${escapeHtml(q)}</code>\n` +
    `<i>第 ${p + 1}/${totalPages} 页 · 共 ${total} 条</i>\n\n` +
    (lines.length ? lines.join('\n\n') : '暂无数据');

  const keyboard = {
    inline_keyboard: [
      [
        { text: '⬅️ 上一页', callback_data: 'dexs:prev' },
        { text: `第 ${p + 1}/${totalPages} 页`, callback_data: 'dexs:noop' },
        { text: '下一页 ➡️', callback_data: 'dexs:next' },
      ],
    ],
  };
  return { text, reply_markup: keyboard };
}

export { DEX_PAGE_SIZE };
