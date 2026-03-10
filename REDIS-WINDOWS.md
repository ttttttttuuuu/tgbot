# 在 Windows 上启动 Redis

## 方式一：不启用 Redis（推荐先试）

项目已支持「无 Redis」运行：不配置或删除 `.env` 里的 `REDIS_URL`，程序会直接请求 RSS API，不缓存。

- 打开 `.env`，注释或删除这一行：`REDIS_URL=redis://127.0.0.1:6379`
- 重启 Telegram Bot 即可

---

## 方式二：用 Docker 跑 Redis（已装 Docker 时）

```powershell
docker run -d --name redis -p 6379:6379 redis
```

之后在 `.env` 中保留：`REDIS_URL=redis://127.0.0.1:6379`

---

## 方式三：安装 Windows 版 Redis

### 1. 用 Winget 安装（需先同意协议）

在 PowerShell 中执行：

```powershell
winget install Redis.Redis --accept-package-agreements
```

安装后从「开始菜单」或命令行运行 **Redis**，或在安装目录下执行：

```powershell
redis-server
```

### 2. 手动下载

- 打开：https://github.com/tporadowski/redis/releases  
- 下载最新版 `Redis-x64-*.zip`，解压  
- 在解压目录打开终端，执行：`redis-server.exe`

### 3. Memurai（Redis 兼容，Windows 原生）

- 打开：https://www.memurai.com/  
- 下载并安装，安装后会以服务形式运行，默认端口 6379

---

## 验证 Redis 是否在跑

```powershell
# 若已安装 redis-cli
redis-cli ping
# 应返回：PONG
```

或在项目中保持 `REDIS_URL=redis://127.0.0.1:6379`，能正常收到 `/news`、`/flash` 即表示连接成功。
