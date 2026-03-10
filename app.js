import { fetchRss, RSS_URLS, printItems } from './index.js';
// 推送可配合 telegrambot：initBot(token); pushNews({ title, link, description, image, pubDate, author })

const { channel, items } = await fetchRss(RSS_URLS.articles);
printItems(items, 1);
// channel: { title, link, description, ... }
// items: [{ title, link, image, content, pubDate, author, guid }, ...]