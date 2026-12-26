# OpenDrive

<p align="center">
  <strong>轻量、现代、零成本可部署的个人云盘系统</strong><br/>
  支持 <strong>Cloudflare Serverless（Workers + D1 + R2 + Telegram）</strong> 与 <strong>Docker / Node.js 自部署（SQLite + 本地磁盘 / R2 / Telegram）</strong> 双运行模式
</p>

<p align="center">
  <a href="https://github.com/OpenRealmCn/OpenDrive/actions/workflows/ci.yml"><img src="https://github.com/OpenRealmCn/OpenDrive/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white" alt="Node.js 22+" />
  <img src="https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1%20%2B%20R2-F38020?logo=cloudflare&logoColor=white" alt="Cloudflare" />
  <img src="https://img.shields.io/badge/UI-Material%20UI%20(Cloudreve%20v4%20Style)-007FFF?logo=mui&logoColor=white" alt="Material UI" />
</p>

---

## ✨ 核心特性

| 能力维度 | 说明 |
| --- | --- |
| **双模式部署** | 同一套 Hono 后端代码同时运行在 **Cloudflare Workers + D1** 与 **Docker / Node.js + 内置 SQLite**，零代码重复、零 C++ 原生编译依赖 |
| **多存储驱动 & 自动分流** | 支持 **本地磁盘（自部署默认）**、**Cloudflare R2（预签名直传/分片直传）**、**Telegram 私有频道（19 MiB 分片归档）**，R2 接近免费软上限自动分流至 Telegram |
| **Cloudreve v4 风格 UI** | 基于 **Material UI** 与 **React 19** 构建，支持浅色 / 深色 / 跟随系统、7 套主题配色（默认云海蓝）、可折叠侧栏、列表/网格视图与彩色文件图标 |
| **八标签系统控制台** | `/admin` 内置「系统概览与配额」「站点与外观」「存储与分流策略」「下载加速节点」「分享管理」「账户安全」「审计日志」「备份与告警」八大管理模块，配置持久化即时生效 |
| **零超额配额熔断** | 内置 R2 容量软/硬上限、R2 Class A/B 月度计数、Worker 每日请求数熔断保护与只读开关，防止免费套餐产生意外账单 |
| **多下载加速节点** | 支持配置多个下载入口（如 Cloudflare 默认节点 + 国内备案 EdgeOne / ESA CDN 节点），前端实时测速切换，CDN 达月度 80% 配额自动回退 |
| **并发分片与断点续传** | R2 分片直传（10 MiB × 3 并发）与 Telegram/本地代理并发分片上传（可配并发数 + 流水线 SHA-256 + 全局 429 频控自适应降级 + 多 Bot 池 + 断网自动暂停续传 + 暂停/继续/取消）；下载支持完整 HTTP Range 206 断点续传 |
| **秒传去重 & 后台哈希** | 上传前使用 Web Worker + `hash-wasm` 在后台线程计算 SHA-256（大文件不卡顿），命中同内容即秒传并引用计数去重；所有引用删尽后才清理底层 R2/Telegram 数据 |
| **多格式在线预览** | 支持图片缩放、视频/音频 Range 206 拖动播放（兼容 R2 与 Telegram 多分片）、PDF、Markdown（DOMPurify 净化）与代码高亮；HTML/SVG 等高风险类型强制附件下载防 XSS |
| **WebDAV & 离线下载** | 内置 RFC 4918 WebDAV 服务（`/dav/`，独立应用密码 + 只读模式），支持 rclone/Finder/RaiDrive/Infuse 挂载；内置可断点远程 URL 离线下载与 SSRF 防护 |
| **增强外链分享** | 支持单文件与**文件夹递归浏览分享**、提取码保护（PBKDF2-SHA256）、有效期/最大下载次数、启用/暂停、二维码、每日访问/下载统计，以及分享页内在线预览（不消耗下载次数） |
| **企业级安全与运维** | 支持 **TOTP 两步验证**（含一次性恢复码）、**Passkey 无密码登录**（WebAuthn）、操作**审计日志**与 CSV 导出、**D1 每日自动压缩备份至 R2** 与一键恢复、**Telegram 运维告警** |

---

## 🏗️ 系统架构

```mermaid
flowchart TB
    User["浏览器 / 客户端<br/>React 19 + Material UI (Cloudreve v4 Style)"]

    subgraph Runtime["统一应用内核 (Hono API + /d/* 数据面)"]
        API["控制面 /api/*<br/>认证 · 目录 · 文件 · 上传会话 · 分享 · 系统设置"]
        DL["数据面 /d/*<br/>HMAC-SHA256 签名校验 · Range 206 流式代理"]
        CRON["定时清理任务 (每 6 小时)<br/>清理过期上传会话与软删除文件"]
    end

    subgraph CFMode["模式一：Cloudflare Serverless"]
        D1[("Cloudflare D1<br/>元数据 / 配额 / 动态配置")]
        R2[("Cloudflare R2<br/>10 GB 免费 · S3v4 预签名直传")]
    end

    subgraph SelfMode["模式二：Docker / Node.js 自部署"]
        SQLite[("SQLite (node:sqlite WAL)<br/>D1 兼容适配层")]
        LocalFS[("本地磁盘存储<br/>DATA_DIR/storage (R2 兼容适配)")]
    end

    TG[("Telegram 私有频道<br/>19 MiB 分片归档 · 无限扩容")]
    CDN["可选多下载节点<br/>EdgeOne / ESA / Cloudflare"]

    User -->|"同源或 CORS API"| API
    User -->|"R2 预签名直传 / 下载"| R2
    User -->|"签名下载 / Range 206"| CDN --> DL

    API --> D1
    API --> SQLite
    API --> R2
    API --> LocalFS
    API --> TG

    DL --> R2
    DL --> LocalFS
    DL --> TG
    CRON --> D1
    CRON --> SQLite
```

---

## 🚀 方案一：Cloudflare Serverless 零成本部署

适合个人长期免费托管，无需购买服务器；Cloudflare 托管的域名均支持直接 DNS 解析与免费 SSL，**不要求 ICP 备案**（如需接入国内 EdgeOne / ESA 加速节点，再绑定已备案子域即可）。

### 前置条件

- Cloudflare 账号（开通 R2）与 Node.js 22+
- 已安装并登录 Wrangler（`npx wrangler login`）
- （可选）一个 Telegram Bot（通过 `@BotFather` 获取 Token）和一个私有频道（将 Bot 设为管理员并授予**发消息**、**删消息**权限，获取 `-100` 开头的频道 ID）

### 1. 克隆并安装依赖

```bash
git clone https://github.com/OpenRealmCn/OpenDrive.git
cd OpenDrive
npm ci
```

### 2. 创建 D1 数据库并执行迁移

```bash
npx wrangler d1 create opendrive-db
```

将返回的 `database_id` 填入 `worker/wrangler.toml` 的 `REPLACE_WITH_D1_DATABASE_ID`，然后执行建表迁移：

```bash
npx wrangler d1 migrations apply opendrive-db --remote --config worker/wrangler.toml
```

### 3. 创建 R2 存储桶、配置 CORS 与 1 天分片清理规则

```bash
npx wrangler r2 bucket create opendrive
```

在 Cloudflare 后台 **R2 → `opendrive` → Settings** 中完成三项配置：

1. **CORS Policy**（允许前端浏览器直传并读取 `ETag`）：
   ```json
   [
     {
       "AllowedOrigins": ["https://drive.example.com"],
       "AllowedMethods": ["GET", "PUT", "HEAD"],
       "AllowedHeaders": ["Content-Type", "Content-Length", "Range"],
       "ExposeHeaders": ["ETag", "Content-Length", "Content-Range"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```
2. **Object Lifecycle Rules**：添加一条规则，自动中止 **1 天**未完成的分片上传（Abort incomplete multipart uploads after 1 day）。
3. **创建 R2 S3 API Token**：进入 **R2 → Manage R2 API Tokens → Create API Token**，授予 `opendrive` 桶 **Object Read & Write** 权限，保存 `Access Key ID` 与 `Secret Access Key`。

### 4. 配置 `worker/wrangler.toml` 与 Secrets

编辑 `worker/wrangler.toml` 中的 `[vars]`：

```toml
[vars]
APP_ORIGIN = "https://drive.example.com"
DEFAULT_DL_ORIGIN = "https://dl-cf.example.com"
R2_DOWNLOAD_MODE = "presigned"
R2_BUCKET_NAME = "opendrive"
TG_ENABLED = "true"
TG_CHANNEL_ID = "-100xxxxxxxxxx"
```

生成管理员密码哈希与随机密钥，并通过 `wrangler secret put` 注入（切勿写入 `wrangler.toml`）：

```bash
# 生成管理员 PBKDF2 密码哈希
npm run hash-password

# 逐项写入 Worker Secrets
cd worker
npx wrangler secret put ADMIN_PASSWORD_HASH
npx wrangler secret put SESSION_SECRET        # 推荐: openssl rand -hex 32
npx wrangler secret put DOWNLOAD_SIGN_SECRET  # 推荐: openssl rand -hex 32
npx wrangler secret put R2_ACCOUNT_ID         # Cloudflare Account ID
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
npx wrangler secret put TG_BOT_TOKEN          # 可选，启用 Telegram 驱动时必填
npx wrangler secret put TG_BOT_TOKENS         # 可选，多 Bot 并发池（逗号或换行分隔，所有 Bot 均需加入同一私有频道并设为管理员）
```

### 5. 部署后端 Worker 与前端站点

```bash
# 部署 API & 下载节点 Worker
npm --workspace=worker run deploy

# 构建前端（指向你的 API 域名）
VITE_API_BASE="https://api.example.com" npm --workspace=web run build
```

- **前端托管**：可将 `web/dist` 部署至 **Cloudflare Pages**（设置自定义域名 `drive.example.com`，开启 SPA 回退）或 **Cloudflare Workers Static Assets**。
- **自定义域名绑定**：为 `opendrive-worker` 绑定 `api.example.com`（接口）与 `dl-cf.example.com`（下载节点）。
- **可选国内加速**：在 `/admin` 控制台的「下载加速节点」中新增 EdgeOne / ESA CDN 节点（回源指向 `dl-cf.example.com`），并设置月度免费流量配额；系统将在用量达到 80% 时自动切回 Cloudflare 默认节点。

---

## 🐳 方案二：Docker Compose 自部署（VPS / NAS / 本地服务器）

单容器开箱即用：内置 **Node.js 22 原生 `node:sqlite`**（WAL 模式，启动自动迁移）与 **本地磁盘存储驱动**，同源托管前端 SPA 与 `/api/*`、`/d/*` 接口，同时可选挂载 Cloudflare R2 或 Telegram 私有频道作为扩展存储。

### 1. 一键启动

```bash
git clone https://github.com/OpenRealmCn/OpenDrive.git
cd OpenDrive

# 复制环境变量模板并修改 ADMIN_PASSWORD（可选）
cp .env.example .env

# 构建并后台启动
docker compose up -d --build
```

启动后访问 **`http://<服务器IP>:8787`** 即可进入 OpenDrive。

> **首次启动免配置说明**：
> - 若未设置 `ADMIN_PASSWORD` 与 `ADMIN_PASSWORD_HASH`，系统会自动生成高强度随机管理员密码，写入 `./data/admin-password.txt`（权限 `600`）。
> - 若未设置 `SESSION_SECRET` / `DOWNLOAD_SIGN_SECRET`，系统会自动生成并持久化到 `./data/.secrets.json`（权限 `600`），重启不失效。
> - SQLite 数据库位于 `./data/opendrive.db`，本地上传文件位于 `./data/storage/`。

### 2. 非 Docker 原生 Node.js 运行（Node 22+）

```bash
npm ci
VITE_API_BASE="" npm run build
DATA_DIR=./data PORT=8787 ADMIN_PASSWORD="your-strong-password" npm run start:selfhost
```

### 3. 反向代理配置示例

<details>
<summary><strong>Caddy（推荐，自动申请 HTTPS 证书）</strong></summary>

```caddyfile
drive.example.com {
    reverse_proxy 127.0.0.1:8787 {
        flush_interval -1
    }
}
```

</details>

<details>
<summary><strong>Nginx（大文件分片上传 + 流式下载优化）</strong></summary>

```nginx
server {
    listen 443 ssl http2;
    server_name drive.example.com;

    # 允许单分片最大 20M（Telegram/本地代理分片上限 19 MiB）
    client_max_body_size 20m;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # 关闭缓冲以支持实时流式下载与 Range 206
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 300s;
    }
}
```

</details>

---

## 🔌 WebDAV 挂载与离线下载

### WebDAV 接口（`/dav/`）
OpenDrive 内置兼容 RFC 4918 Class 1 / 2 的 WebDAV 服务端（含 `LOCK/UNLOCK` 兼容桩，可直接适配 Windows 资源管理器、macOS Finder、RaiDrive、rclone、Infuse 等客户端）：
- **独立应用密码**：在管理后台「存储与分流策略 → WebDAV 挂载」中开启，独立生成/重置应用密码（PBKDF2 哈希存储，与管理员密码隔离），并支持一键切换只读模式；认证失败受与登录相同的防暴力破解锁定保护。
- **支持方法**：`OPTIONS`、`PROPFIND`（Depth 0/1，拒绝 `infinity`）、`PROPPATCH`、`MKCOL`、`GET`/`HEAD`（支持 `Range` 断点续传与视频拖动）、`PUT`、`DELETE`、`COPY`、`MOVE`、`LOCK`/`UNLOCK`。
- **部署限制说明**：
  - **Cloudflare Workers 免费版单次请求体上限为 100 MB**：通过 WebDAV `PUT` 上传超过 100 MB 的大文件在 Cloudflare Workers 上可能被平台拦截，大文件请使用网页端分片上传或切换为 Docker/Node 自部署模式。
  - **Telegram 后端读取**：通过 WebDAV 读取 Telegram 存储的大文件会按 19 MiB 分片流式透传（chunk-by-chunk），无需将整文件缓存在内存中。

### 离线下载（远程 URL 拉取）
在网盘工具栏点击「离线下载」即可提交一个或多个 `http://` / `https://` 链接，将远端文件直接拉取到当前目录（支持 `auto` / `r2` / `telegram` 存储分流）：
- **可断点分步拉取**：先通过 `HEAD`（或 `Range: bytes=0-0`）探测文件大小、`Content-Disposition` 文件名与是否支持 `Accept-Ranges`；支持 Range 的源站会按步分段写入 R2 Multipart（8 MiB/片）或 Telegram（19 MiB/片），并在 D1 中记录进度。
- **零成本自驱动机制**：无需额外付费队列，Cloudflare Workers 上通过 `ctx.waitUntil` + 前端任务面板轮询 `POST /api/offline/:id/tick` + Cron 兜底续传；自部署模式下直接在进程内连续跑完。
- **安全与限额**：仅允许 `http://` / `https://`，内置 SSRF 防护（拦截 `localhost`、私有/回环/链路本地 IPv4/IPv6 及重定向跳转内网），支持单文件大小上限、最大并发任务数、取消、重试与删除。


### WebDAV 客户端挂载示例
- **rclone**：`rclone config create opendrive webdav url https://your-api.example.com/dav/ vendor other user admin pass <应用密码>`，随后即可 `rclone ls opendrive:` 或 `rclone mount`。
- **macOS Finder**：按 `⌘K` → 输入 `https://your-api.example.com/dav/` → 使用独立应用密码连接。
- **Windows / RaiDrive / Infuse**：协议选 WebDAV (HTTPS)，路径填 `/dav/`，账号默认为 `admin`，密码填控制台生成的应用密码。

## 🔐 安全增强与运维保障

- **TOTP 两步验证与恢复码**：在「系统设置 → 账户安全」中扫码绑定 Google Authenticator / 1Password / Bitwarden 等验证器，同时生成 8 个一次性恢复码。
- **Passkey（WebAuthn）无密码登录**：支持 Touch ID、Face ID、Windows Hello 与硬件安全密钥（YubiKey）。跨子域或自定义域名部署时请配置 `WEBAUTHN_RP_ID` 与 `WEBAUTHN_ORIGIN`。
- **审计日志**：自动记录登录成功/失败、上传/秒传、删除、分享创建/撤销、WebDAV 写入与密码重置、离线下载、安全设置与备份恢复等关键操作，支持按动作筛选与 CSV 导出。
- **每日自动备份与一键恢复**：Cloudflare Cron（`0 19 * * *`，即北京时间次日 03:00）与自部署定时任务自动将 D1/SQLite 全库表导出为 gzip JSON 存入 R2 `backups/` 目录并按保留份数自动轮转；后台支持手动触发、下载备份或上传恢复。
- **Telegram 运维告警**：复用 `TG_BOT_TOKEN`，在后台「备份与告警」中配置接收告警的 Chat ID（或设置 `TG_NOTIFY_CHAT_ID`），支持配额预警/严重阈值告警、连续登录失败告警、备份失败告警与一键测试通知。
- **下载并发与频控**：按服务端签发的下载链接 / 分片凭证区分流量类型。站长本人下载单 IP 最多 **128** 路并发、每分钟 **4800** 次请求；分享访客默认单 IP 最多 **32** 路并发（管理后台可调 1–128），每分钟请求上限为该并发数 × **240**（默认 7680）。无效或过期签名仍按每分钟 60 次限制。
- **每日请求熔断（UTC 重置，均低于 Cloudflare Workers Free 的 100,000 次/天）**：计入 `worker_requests` 的是 `/d/:fileId` 与 `/d/chunk` 的 GET、Range、HEAD（含签名失败、416 和熔断 503），以及走配额中间件的 API / WebDAV / CDN 回源请求。`OPTIONS`、`/api/health`、未匹配的 `/d/` 404 不计入。`/d/` 请求同时记入 `download_requests`；已验签的分享下载再记入 `share_download_requests`。下载计数在 isolate 内合并，每 10 次用一次 UPSERT 刷入 D1；若之后没有新请求，该 isolate 会在约 2.5 秒后通过 `waitUntil` 再刷一次，且每个 isolate 同时只保留一个待执行刷写。计数写入失败时，仅分享下载和公开接口返回 503；站长下载与管理接口继续可用，未写入计数会保留并在退避后重试。迁移 `0007_download_quota.sql` 必须只执行一次。分享 `/d/` 在总量 **50,000** 次时先暂停；公开 API 在 **70,000** 次熔断；站长已签名 `/d/` 保留到 **80,000** 次；总量达到 **90,000** 次后，除登录、`/api/auth/me`、`/api/auth/logout` 与 `/api/health` 外全部熔断。

## ⚙️ 环境变量与 Secrets 说明

| 变量名 | 适用模式 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `PORT` | 自部署 | 否 | `8787` | HTTP 监听端口 |
| `HOST` | 自部署 | 否 | `0.0.0.0` | HTTP 监听地址 |
| `DATA_DIR` | 自部署 | 否 | `./data` | SQLite 数据库、本地文件与自动生成密钥存放目录 |
| `LOCAL_STORAGE` | 自部署 | 否 | 自动推断 | `true` 使用本地磁盘存储；若配置了 R2 S3 密钥且未强制开启，则默认使用 R2 |
| `APP_ORIGIN` | 通用 | CF 必填 | `""` | 前端访问源（用于严格 CORS 校验，自部署同源访问可留空） |
| `DEFAULT_DL_ORIGIN` | 通用 | CF 必填 | `""` | 默认下载节点域名（自部署同源可留空） |
| `ADMIN_PASSWORD` | 自部署 | 否 | 自动生成 | 管理员明文密码（启动时自动 PBKDF2 哈希，仅自部署支持） |
### 存储驱动凭据加密与密钥轮换

- 在 `/admin/storages` 中直接录入的凭据以 **AES-256-GCM**（HKDF-SHA-256 派生密钥 + `instanceId:field` AAD 绑定）加密存于 D1 `storage_secrets` 表。
- 优先使用独立 Secret `STORAGE_ENC_KEY`（密文前缀 `v2e:`）；未配置时使用 `SESSION_SECRET` 经独立域分离标签派生（前缀 `v2s:`），并向下兼容旧版 `v1:` 密文。
- **密钥轮换步骤**：将旧密钥写入 `STORAGE_ENC_KEY_PREV`、新密钥写入 `STORAGE_ENC_KEY`，部署后调用或重新保存驱动凭据（写入时自动以新密钥重加密），全部迁移完成后移除 `STORAGE_ENC_KEY_PREV`。
