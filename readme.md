#DAY 1

- TG BOT NODE-JS  && API DOC <a href="https://techub.news/server/api/v1/articles/rss.xml">

    1. REPLY  ✔
    
    2. GET NEWS FROM API ✔
        a. /flash 快讯
        b. /news 精选

    3. REDIS (TESTING) ✔

#DAY 2

- API RESEARCH ✔ 

    1. defiLlamer ✔ 
    <a href="https://api-docs.defillama.com/">
        a. /protocols 获取协议列表
        b. /chains 获取链排名
        c. /protocol_tvl 获取协议tvl
        d. /compare_protocols 比较多个协议

    2. DEXScreener ✔
    <a href="https://docs.dexscreener.com/api/reference">
        a. /dex_search 获取dexscreener上的交易对
        
    3. GoPlus Security 
    <a href="https://docs.gopluslabs.io/reference">
        a. /nft_security  NFT安全检查
        b. /address_security 地址安全检查
        c. /token_security token安全检查


#DAY 3

因素	          说明
进程模型	      单 Node 进程 + node-telegram-bot-api 长轮询 (polling)，异步 I/O，可同时处理多条消息。
Telegram 限频	  同一聊天：约 1 条/秒；同一 bot 全局约 30 条/秒。超过会 429，需退避。
会话状态	      pendingByChat、dexSearchSessions 存在内存 Map，多实例或重启会丢失；当前是单实例设计。
外部 API	      DefiLlama / DEXScreener / GoPlus 等每次命令都实时请求，约 25s 超时，无重试、无请求级限流


- 应用场景： 
    轻量使用：单进程应付 几十～一两百 用户没问题
    高并发： 问题会是在 Telegram 发消息限频 和 外部 API 延迟/限流。
    后续建议： 改用webhook（需 HTTPS 公网域名 + 证书），多实例、高可用，由反向代理把 POST /webhook 转到一台或多台实例，且会话/限频状态放 Redis，便于水平扩展。

- 优化：
    会话是否要存内存？
    是否要对用户做限流（例如每用户 N 条/分钟）  ✔
    第三方获取的数据是否也要做短期缓存，去防止限流？ 
    结构化日志（带 chatId、command、duration、error），并区分 error / warn / info。

- 代码与可维护性
    推送逻辑：pushNews 里对多个 PUSH_CHAT_IDS 是顺序发送；若列表很长，可改为有限并发（如 Promise.all + 每批 3～5 个），避免一个失败拖很久。
    DEX 会话清理（当前逻辑保持不变）：当前每分钟扫一遍 Map 没问题；若以后会话量很大，可改为按“上次访问时间”懒惰清理或用 Redis TTL 替代。

---

## 分发微服务（订阅 → 按规则分发到 TG）

独立服务：收到订阅消息后，按请求体中的 `targets` 分发给指定 TG 群/频道/用户；与交互式 Bot 解耦，可共用同一 Token。

- **文档**：[docs/DISTRIBUTION.md](docs/DISTRIBUTION.md)（架构、API、接入流程）
- **Kafka 方案（文档）**：[docs/KAFKA_DISTRIBUTION.md](docs/KAFKA_DISTRIBUTION.md)（订阅队列 + 分发架构、Topic/消息格式约定，无代码）
- **启动**：`npm run distribution`（需 `TELEGRAM_BOT_TOKEN`，可选 `DISTRIBUTION_PORT`，默认 3090）
- **接口**：`POST /api/distribute`（content + targets.telegram）、`GET /health`

### 接入 TG Bot 的流程（网站/上游）

1. @BotFather 创建或使用现有 Bot，拿到 `TELEGRAM_BOT_TOKEN`。
2. 网站后台保存推送目标：接收订阅的群组/频道/用户的 chat_id。
3. 有新订阅内容时，网站后端 POST 到分发服务 `/api/distribute`，body 为 `{ content, targets: { telegram: [ chatId, ... ] } }`。

同一 Token 可同时跑：`npm start`（Bot 交互 + polling）与 `npm run distribution`（仅推送、无 polling），两进程互不冲突。


