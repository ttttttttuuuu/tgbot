/**
 * 兼容入口：从 api/techhub 与 redis 重新导出，供旧脚本或测试使用
 * 主程序请运行 app.js
 */

export { fetchRss, fetchRssCached, RSS_URLS } from './api/techhub.js';
export { getTestRedisMessage } from './redis.js';
