# 分发微服务方案（订阅 → 按规则分发到 TG）

## 一、需求与场景

- **目标**：收到订阅消息后，按规则分发给指定平台（先做 TG）。
- **形态**：网站在后台保存「订阅 + 接入配置」后，由分发服务自动把内容推到对应 TG 群/频道/用户。
- **部署**：分发服务为**独立进程**，可与现有 TG Bot（交互式命令）同机或分机部署；共用同一 Bot Token 时，Bot 负责 polling 与命令，分发服务仅负责「无 polling」的推送。

## 二、架构概览

```
┌─────────────────┐      HTTP POST        ┌──────────────────────────┐
│  网站 / 上游服务  │ ──────────────────►  │  分发微服务 (本服务)       │
│  保存订阅与配置   │   /api/distribute    │  - 接收 content + targets │
│  有新内容时调用   │   body: 内容+目标     │  - 按 targets.telegram[]  │
└─────────────────┘                       │    调用 pushToChat        │
                                           └────────────┬─────────────┘
                                                        │
                                                        ▼
                                           ┌──────────────────────────┐
                                           │  Telegram Bot API         │
                                           │  (sendMessage/sendPhoto)   │
                                           └──────────────────────────┘
```

- **Bot 进程**（现有 `app.js`）：长轮询、处理 /start、/help、/news 等命令，与用户交互。
- **分发进程**（`services/distribution.js`）：只起 HTTP 服务 + 以 `polling: false` 初始化 Bot 客户端，只做推送，不拉取 update。

两进程可共用同一 `TELEGRAM_BOT_TOKEN`：一个做 polling，一个只发消息，互不冲突。

## 三、接入 TG Bot 的流程与交互

### 3.1 在网站侧需要准备的内容

1. **Bot Token**  
   - 由 @BotFather 创建或使用现有 Bot，得到 `TELEGRAM_BOT_TOKEN`。  
   - 分发服务启动时读取该环境变量，仅用于推送，不参与 polling。

2. **推送目标（chat_id）**  
   - 需要推送到的群组、频道或用户的 **chat_id**（数字或字符串，如 `-1001234567890`）。  
   - 可由网站在「接入配置」里保存，在每次分发请求的 `targets.telegram` 中传入。

3. **内容格式**  
   - 与现有 `pushToChat(content)` 一致，见下文「分发 API 约定」。

### 3.2 与分发服务的交互方式

- 网站/上游在「有新订阅内容」时，向分发服务发起 **POST /api/distribute**。
- 请求体为 JSON，包含：
  - `content`：一条订阅内容（标题、链接、描述、可选图片等）。
  - `targets`：本请求要发往的目标；目前仅支持 `targets.telegram`（chat_id 数组）。
- 分发服务按 `targets.telegram` 逐个调用现有 `pushToChat(chatId, content)`，并汇总每个目标的成功/失败结果返回。

### 3.3 安全与运维建议

- 生产环境对 **POST /api/distribute** 做鉴权（如 API Key、JWT 等），避免未授权调用。
- 推送目标建议仅使用网站后台配置的 chat_id 白名单，不要信任未校验的入参（后续可在服务内加校验）。

## 四、分发 API 约定

### 4.1 POST /api/distribute

**请求体示例：**

```json
{
  "content": {
    "title": "文章标题",
    "link": "https://example.com/article/1",
    "description": "摘要或正文前 300 字……",
    "image": "https://example.com/cover.jpg",
    "pubDate": "2025-03-11T12:00:00Z",
    "author": "作者名"
  },
  "targets": {
    "telegram": ["-1001234567890", "12345678"]
  }
}
```

- **content**：与现有 `pushToChat(chatId, content)` 的 `content` 一致；`title` 必填，其余可选。
- **targets.telegram**：本次要推送到的 TG chat_id 列表；为空则本请求不向 TG 推送。

**响应示例：**

- 200 OK，body 为 JSON，例如：
  - `{ "ok": true, "telegram": { "sent": 2, "failed": 0, "results": [ { "chatId": "-1001234567890", "success": true }, ... ] } }`
- 若请求体不合法，返回 400；若服务内部错误，返回 500，并尽量在 body 中给出简要错误信息。

### 4.2 GET /health

- 用于存活探测（如 K8s、负载均衡）。
- 返回 200 + 简单 JSON，如 `{ "status": "ok", "service": "distribution" }`。

## 五、实施步骤（当前仓库内）

| 步骤 | 内容 | 说明 |
|------|------|------|
| 1 | 新增 `services/distribution.js` | 独立 HTTP 服务；只做 `initBot(token, { polling: false })` 与 `pushToChat`，不启动 polling |
| 2 | 实现 POST /api/distribute | 解析 body → 校验 content + targets.telegram → 循环/并发 pushToChat → 汇总结果返回 |
| 3 | 实现 GET /health | 返回 200 + 固定 JSON |
| 4 | 文档与启动方式 | README 中补充：分发服务启动命令、环境变量、与网站/上游的对接说明 |
| 5（可选） | 鉴权 | 对 /api/distribute 增加 API Key 或 JWT 校验 |
| 6（可选） | 配置存储 | 若网站希望只传 subscription_id + content，可由分发服务根据 id 查 Redis/DB 得到 chatIds 再推送 |

当前先完成 1～4，满足「网站保存订阅与接入配置后，自动分发到 TG」的闭环；5、6 按需后续迭代。

---

## 六、与 Kafka 订阅队列方案的关系

若采用 **Kafka 作为订阅队列**，由上游将订阅内容写入 Topic，再由分发 Worker 消费并推送到 TG 等平台，消息体格式与本文「分发 API 约定」保持一致，便于复用同一套推送逻辑。架构与 Topic/消息格式、Consumer Group 等约定见：[KAFKA_DISTRIBUTION.md](KAFKA_DISTRIBUTION.md)（仅文档，无代码实现）。
