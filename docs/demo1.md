Telegram Bot 订阅分发系统整体架构（整合版 v1.0）
目标
构建一个稳定、可扩展的 Telegram Bot 系统，主要功能是：

接收后台（网站/爬虫/其他服务）产生的订阅内容
通过 Kafka 可靠地队列化、分发这些内容到 Telegram 群组/私聊
支持用户交互（命令 + 关键字自动回复）
实现用户使用限制、状态反馈、崩溃恢复
为未来扩展（RSS、其他平台、自动拉群等）预留空间

核心原则

解耦：内容生产 ↔ 分发消费
可靠性：消息不丢失、可重试、可追踪
动态性：关键字、规则、配置支持热更新（尽量不重启 Bot）
稳定性优先：避免频繁部署，优先使用配置驱动 + 缓存

1. 整体架构图（文本版）
内容来源
  ├─ PostgreSQL（轮询新记录）
  ├─ 外部 API（Webhook 或 定时拉取）
  └─ 网站后台（手动触发 / 事件驱动）

          ↓ 生产消息 (JSON)
          Producer(s) ───────► Kafka Cluster
                                 Topic: subscription-events (主分发)
                                 Topic: distribution-acks    (可选，反馈确认)
                                 Topic: subscription-events-dlq (死信)

                                 │
                                 ▼ consume (Consumer Group: tg-distribution-workers)
                          Distribution Worker / Bot Service
                                 │
          ┌──────────────────────┼──────────────────────┐
          │                      │                      │
   Telegram推送逻辑       状态反馈逻辑           用户交互逻辑
   (sendMessage 等)     → API / Kafka acks       (polling + keyword reply)
          │                                             │
          ▼                                             ▼
   Telegram (群/私聊)                           Telegram 用户消息
          │                                             │
          └─────────────── 自动拉群邀请逻辑 ────────────┘
                                 (approve join request)

辅助组件：
- Redis：用户限流计数、会话状态、动态关键字缓存、配置快照
- PostgreSQL（后端）：订阅配置、关键字列表、用户限额规则、日志追踪
- Prometheus / 日志系统：监控 lag、消费速率、错误率、限流命中

2. 核心组件与职责

组件,语言建议,主要职责,是否多实例
Producer(s),Node.js / Go / Python,从 PG、API 等拉取/接收新内容，组装消息，写入 Kafka subscription-events,可多个
Kafka Cluster,—,消息持久化、顺序保障（可选按 subscription_id 分区）、削峰、死信队列,集群
Distribution Consumer,Node.js / Python,消费 Kafka 消息 → 调用 TG Bot API 推送 → 记录状态 → 反馈给后端,多实例
Telegram Bot (交互),Node.js (telegraf) 或 Python (python-telegram-bot),polling 接收用户消息 → 命令处理 + 关键字自动回复 → 自动拉群逻辑,可多实例（需协调 token）
Redis,—,限流桶、关键字缓存（TTL + 定期刷新）、用户状态、配置快照,单/集群
Backend API,现有后端,提供关键字列表、用户限额规则、订阅配置查询；接收分发状态回调,—

3. 消息格式（统一，兼容原有文档）
主消息（subscription-events）：
JSON
{
  "event_id": "uuid-v4",
  "subscription_id": "sub-123",
  "source": "rss" | "api" | "manual",
  "created_at": "2026-03-12T10:14:00Z",
  "content": {
    "title": "...",
    "link": "...",
    "description": "...",
    "image": "...",
    "pubDate": "...",
    "author": "..."
  },
  "targets": {
    "telegram": ["-1001234567890", "@channelname", "123456789"]
  }
}

状态反馈消息（distribution-acks，可选 Topic）：
JSON
{
  "event_id": "uuid-v4",
  "status": "success" | "partial" | "failed",
  "timestamp": "...",
  "details": [
    { "chat_id": "-1001234567890", "success": true, "message_id": 12345 },
    { "chat_id": "987654321", "success": false, "error": "FloodWaitError: retry after 45s" }
  ]
}

4 关键需求实现要点

    1.Kafka 管理订阅
        Producer 负责从 PG / API 拉取 → 写入 Kafka
        Consumer Group 实现负载均衡与水平扩展
        建议分区 Key = subscription_id，保证同一订阅内容顺序消费

    2.分发 + 状态反馈
        推送成功/失败后，汇总结果
        优先方式：直接 HTTP POST 回调到后端（最简单）
        备选方式：写入 distribution-acks Topic，后端另起 Consumer 消费

    3.用户限制 & 崩溃处理
        Redis 限流：user:<user_id>:msg_count + sliding window / token bucket
        崩溃恢复：Docker + restart: always 或 K8s liveness probe
        重试：指数退避 + 最大重试次数 → DLQ
        监控：Kafka lag、推送错误率、限流触发率

    4.消息来源多样
        PG Producer：定时任务（每 1-5min）查询 WHERE updated_at > last_checked
        API Producer：Webhook 接收 或 定时 polling
        统一格式后写入 Kafka

    5.关键字自动回复
        Redis 缓存关键字列表（key: keywords:latest，TTL 5-10min）
        Bot 收到非命令消息 → 查 Redis → 匹配成功则回复
        后端修改关键字 → 发布事件（可选 Kafka topic: config-updated）或 Bot 定时刷新

    6.Redis 使用建议
        必须用：用户限流、关键字缓存
        推荐用：Bot 会话状态、订阅配置快照、最近推送记录（防重复）

    7.高级功能预留
        自动拉群：监听 chat_join_request → 根据规则 approve（需 Bot 有权限）
        未来 RSS：新增 Consumer 从 Kafka 消费 → 生成 RSS feed 文件/服务
        多平台：targets 增加 "rss"、"discord" 等字段

    8.稳定性 & 长期维护
        配置驱动：关键字、限额规则、推送模板均从后端动态拉取
        热更新：Bot 定时（每 3-10min）刷新 Redis 配置
        模块化：推送逻辑、限流中间件、关键字匹配器独立模块
        日志结构化 + Trace ID（event_id）贯穿全程


5. 技术选型建议（2026 年主流稳定方案）

Telegram Bot：Node.js + telegraf（生态好、TypeScript 支持好） 或 Python + python-telegram-bot v21+
Kafka 客户端：Node.js → kafkajs；Python → confluent-kafka
Redis 客户端：ioredis (Node) / redis-py (Python)
部署：Docker Compose（开发） → Kubernetes（生产）
