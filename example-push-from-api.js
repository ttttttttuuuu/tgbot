/**
 * 示例：从外部 API 获取资讯并推送到 Telegram
 * 后续可把 fetchRss 换成你们的其它 API，只要组好 content 对象即可
 */

import { initBot, pushNews } from './telegrambot.js';
import { fetchRss, RSS_URLS } from './index.js';

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  console.log('未设置 TELEGRAM_BOT_TOKEN，仅演示 content 结构');
}

// 将 RSS item 转成推送用的 content（你们的 API 也按此格式返回即可）
function itemToPushContent(item) {
  const content = item.content;
  const description =
    typeof content === 'string' ? content.replace(/<[^>]+>/g, '').slice(0, 300) : (content?.['#text'] || '').slice(0, 300);
  return {
    title: item.title || '无标题',
    link: item.link,
    description,
    image: item.image || undefined,
    pubDate: item.pubDate,
    author: item.author,
  };
}

async function main() {
  const { items } = await fetchRss(RSS_URLS.articles);
  const latest = items[0];
  if (!latest) return;

  const content = itemToPushContent(latest);
  console.log('推送 content:', content);

  if (token) {
    initBot(token, { polling: false });
    const results = await pushNews(content);
    console.log('推送结果:', results);
  }
}

main().catch(console.error);
