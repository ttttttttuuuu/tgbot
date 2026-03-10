---
name: telegram-message-ui
description: Optimize Telegram bot messages for readability and interactive navigation. Use when formatting Telegram messages, adding inline keyboards, pagination, previews, or improving bot UX (commands like /protocols, /chains, /dex_search, RSS pushes).
---

# Telegram Message UI

## Quick rules (default)

- Use **Telegram HTML** (`parse_mode: 'HTML'`) for styling.
- Prefer **short, scannable blocks**:
  - Title line with an icon + `<b>...</b>`
  - 1 line meta (page, count, source)
  - List items (max 5–15 per message)
- Keep message length under **~4000 chars** (hard limit ≈4096).
- Avoid “too cute” visuals:
  - No medal emojis for ranking (🥇🥈🥉) unless user explicitly wants them
  - Emoji only as section markers (1–3 per message)

## Formatting patterns

### A) Ranked list (protocols/chains)

例：Template:

```text
📊 <b>[Title]</b>
<i>[Meta: page / total / source]</i>
──────────────────
 1. Name
    <code>$12.34B</code>  24h 📈 <code>+1.2%</code>
 2. Name
    <code>$ 1.23B</code>  24h 📉 <code>-0.5%</code>
```

Guidelines:
- Use `<code>` for numeric alignment (TVL, %).
- Use `escapeHtml()` on any untrusted fields (names, categories).

### B) Search results with pagination (single message)

例：Use **inline keyboard** and update same message via `editMessageText()`:

- First response: page 1 (5 items) + buttons `Prev / Page / Next`
- On callback: update message text and keyboard; keep same `message_id`

Callback data style:
- `dexs:prev`, `dexs:next`, `dexs:noop`

### C) Security card (Token / NFT / Address)

例：GoPlus 安全类结果统一用「卡片」式：标题行图标 + `<b>XXX 安全检查（GoPlus）</b>`；链与合约/地址用 `<code>`；先「风险提示」汇总，分隔线后逐项 ✅/❌/❓；所有用户/API 文本用 `escapeHtml()`。

### D) Link previews

- When you include many links in a list: set `disable_web_page_preview: true`
- When message is “single item card” (one link): allow preview (`false`) if it helps.

## Validation checklist

- [ ] Commands use **strict regex** (`^/cmd(?:\\s|$)`) to prevent prefix collisions.
- [ ] Inputs sanitized (trim, remove control chars, escape HTML).
- [ ] Long content truncated (append `…(已截断)`).
- [ ] Pagination session has TTL and cleanup (avoid memory leak).
- [ ] For callback queries: always `answerCallbackQuery()`.

