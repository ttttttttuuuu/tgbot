# 基于 Kafka 的订阅队列与分发架构（文档）

本文档描述「订阅内容 → Kafka 队列 → 按规则分发到各平台（如 TG）」的整体架构与约定，**不包含具体代码实现**，仅作方案与接口约定，便于后续开发或与项目方对齐。

---

## 一、为什么用 Kafka 做订阅队列

| 点 | 说明 |
|----|------|
| **解耦** | 内容生产方（网站/爬虫/API）与分发方（推送到 TG 等）通过 Topic 解耦，上游只需投递消息，不关心下游是否在线、是否扩容。 |
| **削峰与背压** | 订阅源突发时，Kafka 缓冲消息，分发侧按自身能力消费，避免把 TG/第三方 API 打爆。 |
| **可靠性与重试** | 消息持久化、可重放；消费失败可重试或进死信，便于排查与补偿。 |
| **水平扩展** | 增加 Consumer 实例即可提高吞吐，由 Consumer Group 做负载均衡。 |
| **与现有分发逻辑兼容** | 下游「分发 Worker」消费到消息后，可复用现有「按 content + targets 推送到 TG」的逻辑（如当前 HTTP 分发服务的推送能力）。 |

---

## 二、整体架构

```
┌─────────────────────────────────────────────────────────────────────────┐
│                           内容生产侧（Producer）                           │
│  网站后台 / RSS 拉取 / 第三方 API 等                                        │
│  有新订阅内容时 → 组装 payload → 写入 Kafka Topic                            │
└─────────────────────────────────────┬───────────────────────────────────┘
                                      │ produce
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                         Kafka Cluster                                    │
│  Topic: subscription-events（或按业务命名）                                │
│  Partition：可按 subscription_id / source 等做 key 分区，保证顺序或均匀   │
└─────────────────────────────────────┬───────────────────────────────────┘
                                      │ consume (Consumer Group)
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    分发 Worker（Consumer）                                │
│  - 从 Topic 拉取消息                                                       │
│  - 解析 content + targets（及可选 rule_id / subscription_id）             │
│  - 按 targets.telegram 等调用推送逻辑（如现有 pushToChat / 分发 HTTP）      │
│  - 可多实例、同 Group，Kafka 自动分配 partition                           │
└─────────────────────────────────────┬───────────────────────────────────┘
                                      │
                    ┌─────────────────┼─────────────────┐
                    ▼                 ▼                 ▼
              ┌──────────┐     ┌──────────┐     ┌──────────┐
              │ Telegram │     │ 其他平台   │     │ 其他平台   │
              │ Bot API  │     │ (预留)    │     │ (预留)    │
              └──────────┘     └──────────┘     └──────────┘
```

- **Producer**：不限于一种实现（网站后端、独立爬虫、RSS 聚合服务等），只要按约定格式往指定 Topic 写消息即可。
- **Kafka**：仅作为「订阅事件」的队列与日志，不关心业务字段含义。
- **Consumer（分发 Worker）**：消费消息后解析出 `content` 与 `targets`，按平台调用现有或未来的推送能力（如 TG 使用当前项目的推送逻辑）。

---

## 三、Kafka 约定（Topic、消息格式、Consumer Group）

### 3.1 Topic 命名建议

| Topic 名称（示例） | 用途 | 说明 |
|--------------------|------|------|
| `subscription-events` | 订阅内容分发事件 | 一条消息 = 一条待分发的内容 + 目标列表；可再按环境拆分为 `subscription-events-dev` / `subscription-events-prod`。 |

若后续有「重试 / 死信」需求，可增加：
- `subscription-events-dlq`：消费失败、超过重试次数后的死信队列，便于人工或脚本排查与补偿。

### 3.2 消息体格式（Value，建议 JSON）

与当前 HTTP 分发接口保持一致，便于 Worker 直接复用推送逻辑：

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

可选扩展字段（便于追踪、去重、规则引擎等）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `event_id` | string | 全局唯一 ID，用于去重、日志与排查。 |
| `subscription_id` | string | 订阅源/配置 ID，便于按订阅维度统计或查配置。 |
| `source` | string | 来源标识（如 rss / api / manual）。 |
| `created_at` | string (ISO8601) | 事件产生时间。 |

**Key（可选）**：  
- 不设 Key：分区随机，吞吐均匀。  
- 设 Key（如 `subscription_id` 或 `event_id`）：同 Key 落同一分区，便于按订阅顺序消费或按 Key 做顺序处理。

### 3.3 Consumer Group

- **Group ID 示例**：`distribution-worker-tg`（或按环境/项目命名）。  
- **语义**：同一 Group 下多个实例共同消费 `subscription-events`，Kafka 将 partition 分配给不同实例，实现水平扩展与负载均衡。  
- **注意**：若同一份消息需要被「TG 分发」与「其它平台分发」两套逻辑各自消费，可使用两个 Group 订阅同一 Topic，即「发一份消息、多类消费者」的广播语义。

---

## 四、数据流简述

1. **生产**  
   网站/上游在「有新订阅内容」时，将 `content` 与 `targets`（及可选 `event_id`、`subscription_id` 等）组装成 JSON，发往 Kafka Topic `subscription-events`（可选带 Key）。

2. **消费**  
   分发 Worker（一个或多个实例）以同一 Consumer Group 订阅该 Topic，拉取消息后：
   - 解析 JSON；
   - 校验必填字段（如 `content.title`、`targets.telegram`）；
   - 按 `targets.telegram` 调用现有 TG 推送逻辑（与当前 HTTP 分发服务中的「按 chatId 推送」一致）；
   - 根据业务需求做 ack（成功才 commit offset）、重试或写入 DLQ。

3. **与现有 HTTP 分发服务的关系**  
   - **方式 A**：分发 Worker 进程内直接复用「按 content + targets 推送到 TG」的代码（如 `pushToChat`），不再经 HTTP。  
   - **方式 B**：Worker 只负责从 Kafka 取消息并转成 HTTP 请求，调用现有「分发微服务」的 `POST /api/distribute`，由该服务再调用 TG。  
   两种方式在「消息格式」上可与上文保持一致，仅部署与调用链不同。

---

## 五、运维与部署要点（文档层面）

| 项 | 建议 |
|----|------|
| **Kafka 集群** | 由基础设施/运维提供；需确认版本、Broker 地址、认证方式（如 SASL）、是否 TLS。 |
| **Topic 创建** | 建议分区数预留一定扩展空间（如 6～12）；复制因子按集群规范设置（如 2 或 3）。 |
| **Consumer** | 实例数 ≤ 分区数时，每个实例可独占若干分区；超过分区数时，多出的实例会空闲。 |
| **监控与告警** | Lag、消费速率、失败重试与 DLQ 堆积；业务侧可对 `event_id` 做端到端追踪。 |
| **顺序与幂等** | 若需「同一订阅下顺序分发」，可用 `subscription_id` 作 Key；若需幂等，可在业务层用 `event_id` 去重。 |

---

## 六、与现有文档/实现的关系

- **本文档（KAFKA_DISTRIBUTION.md）**：只描述「Kafka 订阅队列 + 分发」的架构与消息约定，**不包含具体代码**。  
- **DISTRIBUTION.md**：描述当前「HTTP 入口」的分发微服务（请求体格式、`content` / `targets`、TG 接入流程）。  
- **关系**：Kafka 方案中的消息体与 HTTP 的 `POST /api/distribute` body 保持一致，便于：  
  - 上游先写 Kafka，由 Worker 消费后要么内联调用推送逻辑，要么请求现有 HTTP 分发服务；  
  - 现有「网站直连 HTTP 分发」仍可保留，作为非队列的快捷路径或与 Kafka 并行存在。

---

## 七、后续可补充的文档内容

- Topic 的创建脚本或 Terraform/Helm 片段（仅配置，不写业务代码）。  
- 消息示例与 curl/kafka-console 的投递示例（仅示例命令）。  
- 死信与重试策略（重试次数、退避、DLQ 消费方式）。  
- 与项目方（如 AiToolkit）的对接约定：谁负责建 Topic、谁负责 Producer、Consumer 由哪边实现等。
