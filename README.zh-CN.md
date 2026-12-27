# Felix HomeLab

[English](README.md) | **简体中文**

面向自托管 Linux 主机的 HomeLab 运维技术栈，围绕公开/私有边界隔离、轻量可观测与可验证灾备设计。

项目整合了零依赖 Node.js 公开状态页与私有运维门户、源站 Cloudflare Access JWT 验签、Uptime Kuma、Prometheus + Grafana、TeamSpeak 3、离机心跳与飞书告警，以及带隔离冷恢复演练的 GPG 加密异机备份流水线。

> **脱敏参考仓库**：文中所有域名、路径与隧道配置均采用 RFC 2606 示例域名（`*.example.com`）与环境变量默认值；systemd 单元与监控面板中的 `x99` 为示例主机代号。

---

## 核心特性

- **严格的公开 / 私有边界**（`server.mjs`、`access.mjs`、`metrics.mjs`、`history.mjs`）
  - 基于 Node.js 24（`>=24.22.1 <25`），**零运行时 npm 依赖**；使用内置 `node:sqlite` 保留 7 天资源历史（`1h` / `6h` / `24h` / `7d`），图表按真实采样断线并支持键盘方向键查看。
  - 公开状态域名只暴露 Uptime Kuma 已发布的服务可用性、故障与维护公告，不泄露主机指标、内部端口或发布记录。
  - 私有运维门户与源站 `auth_request` 鉴权端点默认 fail-closed，按独立 Cloudflare Access Audience（`CF_PORTAL_ACCESS_AUD`、`CF_ACCESS_AUD`、`CF_DOCKER_ACCESS_AUD`）分别验签。
- **原生 systemd 与 Docker Compose 双模式**
  - 所有后端服务仅监听 `127.0.0.1`，统一通过 OpenResty / 1Panel 及可选 SakuraFrp TCP/UDP 隧道对外提供访问（`infra/web.json`、`infra/voice.json`）。
  - 支持无 root 用户级 `systemd` 原生部署（`scripts/install.py`），也可按服务逐个迁移至 Docker Compose（`infra/portal`、`infra/kuma`、`infra/teamspeak`、`infra/portainer`、`infra/grafana`、`infra/feishu`）。
- **轻量可观测与离机告警**
  - 包含 Prometheus + Grafana 仪表盘（`infra/grafana`）、主机/容器/磁盘巡检（`scripts/watch-x99-health.mjs`、`infra/ops-guard`），以及带 Grafana 深链的签名飞书交互卡片（`scripts/notify-ops.mjs`）。
  - 独立部署于 Cloudflare Worker 的心跳中继与静态故障处置手册（`infra/healthchecks-feishu`），即使 HomeLab 整机失联也能正常告警并查看 Runbook。
- **加密异机备份与冷恢复演练**（`infra/backup`）
  - 对 SQLite、PostgreSQL 与服务配置生成 GPG 加密归档和 SHA-256 校验回执。
  - 提供 Windows 异机拉取、CNG OAEP 恢复密钥封装，以及无网络隔离环境下的冷恢复演练脚本。
- **版本锁与离线验收**
  - Node.js（`24.22.2`）、TeamSpeak 3（`3.13.9`）与 Uptime Kuma（`2.5.9` + `patches/kuma` 审计后安全依赖锁）均在 [`versions.json`](versions.json) 中固定 SHA-256 校验和。
  - 通过 `sh scripts/verify-release.sh` 一键完成离线校验（Node 单测、Python `unittest`、Shell 语法检查与 6 份 Docker Compose 清单）。

---

## 系统架构

```mermaid
flowchart LR
    Users["公开访客 / TS3 客户端"] --> CF["Cloudflare 边缘与 Access"]
    Ops["运维人员"] --> CF

    CF -->|"HTTPS 隧道 / Origin Rule"| Proxy["OpenResty / 1Panel (443)"]
    Users -->|"UDP 9987 (DNS SRV)"| TS3["TeamSpeak 3 (127.0.0.1:9987)"]

    Proxy -->|"status.* (公开只读)"| Portal["门户与状态服务 (:3190)"]
    Proxy -->|"根域与 auth_request (Access JWT)"| Portal
    Proxy -->|"kuma.* (Access + 源站 JWT)"| Kuma["Uptime Kuma (:3001)"]
    Proxy -->|"monitor.* (Access + OAuth)"| Grafana["Grafana (:13000) & Prometheus"]
    Proxy -->|"docker.* (独立 Access)"| Portainer["Portainer (HTTPS :19443)"]
    Proxy -->|"panel.* (Access + 源站 JWT)"| Panel["1Panel (:1337)"]

    Portal --> Kuma
    Watchers["主机 / 容器 / 存储巡检"] -->|"指标与发布注释"| Grafana
    Watchers -->|"签名告警卡片"| Feishu["飞书运维机器人与告警"]
    Watchers -->|"心跳上报"| Worker["Healthchecks 与 CF Worker Runbook"]
    Worker -->|"整机失联告警"| Feishu
    Backup["GPG 加密备份流水线"] -->|"SHA-256 校验拉取"| Offsite["异机归档与冷恢复演练"]
```

---

## 入口与访问隔离

部署时将 `homelab.example.com` 替换为你自己的域名，并通过环境变量覆盖运行时地址：

| 示例域名 | 用途 | 访问控制 | 本机回环上游 | 环境变量 |
| --- | --- | --- | --- | --- |
| `status.homelab.example.com` | 公开服务可用性、故障与维护公告 | 公开（只读） | `http://127.0.0.1:3190` | `STATUS_HOST` |
| `homelab.example.com` | 私有运维门户、主机指标与发布记录 | Cloudflare Access（Portal AUD） | `http://127.0.0.1:3190` | `PORTAL_HOST` |
| `monitor.homelab.example.com` | 私有 Grafana 仪表盘 | Cloudflare Access + OAuth | `http://127.0.0.1:13000` | `HOMELAB_MONITOR_HOST` |
| `kuma.homelab.example.com` | Uptime Kuma 管理后台 | Cloudflare Access + 源站 JWT | `http://127.0.0.1:3001` | `KUMA_ORIGIN` |
| `panel.homelab.example.com` | 1Panel 管理面板 | Cloudflare Access + 源站 JWT | `http://127.0.0.1:1337` | — |
| `docker.homelab.example.com` | Portainer 容器管理 | 独立 Access 应用 + OIDC | `https://127.0.0.1:19443` | `PORTAINER_TRUSTED_ORIGIN` |
| `ts.homelab.example.com` | TeamSpeak 3 语音服务 | UDP 9987（仅 DNS + SRV） | `UDP 127.0.0.1:9987` | `TS_ADDRESS` |

---

## 快速开始

### 环境要求

- **本地开发与校验**：Node.js `>=24.22.1 <25`、Python `3.12+`（校验 Compose 清单需 Docker Compose v2）
- **主机部署**：Linux `x86_64`、Git，以及开启 linger 的用户级 `systemd`（原生模式）或 Docker Engine + Compose v2（容器模式）

### 1. 本地校验

```sh
# Node.js 单元与集成测试
npm test

# Python 测试
python3 -m unittest discover -s tests -p 'test*.py' -v

# 完整离线校验（Node + Python + Shell 语法 + 6 份 Compose 清单）
sh scripts/verify-release.sh
```

### 2. 配置环境变量

将 [`.env.example`](.env.example) 复制到 Git 仓库外的私有文件（`chmod 600`）并填写实际参数：

| 变量 | 说明 |
| --- | --- |
| `PORTAL_HOST`、`STATUS_HOST`、`TS_ADDRESS` | 私有门户、公开状态页与 TS3 域名 |
| `NETWORK_INTERFACE` | `/proc/net/dev` 采样的物理网卡名（默认 `eth0`） |
| `DATA_DIR`、`HOMELAB_ROOT`、`OPS_METADATA_FILE` | 仓库外的运行时数据与部署根目录 |
| `CF_ACCESS_TEAM`、`CF_ACCESS_AUD`、`CF_PORTAL_ACCESS_AUD`、`CF_DOCKER_ACCESS_AUD` | Cloudflare Access 团队域名及各应用独立 Audience |
| `HOMELAB_PORTAL_URL`、`HOMELAB_MONITOR_HOST`、`RUNBOOK_BASE_URL` | 飞书告警卡片与离机 Runbook 链接 |
| `SAKURA_NODE_ID`、`SAKURA_NODE_NAME`、`SAKURA_NODE_HOST` | 可选 SakuraFrp 隧道参数（`infra/web.json`、`infra/voice.json`） |

### 3. 部署服务

**方式 A — 原生用户级 `systemd`（无 root，仅监听本机回环）：**

```sh
export HOMELAB_ROOT=/opt/homelab
export NETWORK_INTERFACE=eth0
export TS_ADDRESS=ts.homelab.example.com
python3 scripts/install.py
systemctl --user status felix-ts3 felix-kuma felix-portal
```

接入反向代理前，先通过 SSH 端口转发在本地初始化与预览：

```sh
ssh -N -L 13001:127.0.0.1:3001 -L 13190:127.0.0.1:3190 <homelab-host>
```

- 访问 `http://localhost:13001` 初始化 Uptime Kuma，并发布 slug 为 `felix` 的状态页（也可运行 `scripts/setup-monitoring.mjs` 初始化监控项）。
- 访问 `http://localhost:13190/status` 预览公开状态页。
- 从 `$HOMELAB_ROOT/shared/ts3/startup.log` 获取 TS3 初始权限密钥，领取后可运行 `python3 scripts/setup-teamspeak.py` 配置服务器名称与欢迎语。

**方式 B — Docker Compose 容器化部署：**

各服务均在 `infra/` 与 `docs/` 中提供独立 Compose 清单和迁移手册，详见 [`docs/portal-container.md`](docs/portal-container.md)、[`docs/kuma-container.md`](docs/kuma-container.md)、[`docs/teamspeak-container.md`](docs/teamspeak-container.md)、[`docs/grafana.md`](docs/grafana.md) 与 [`docs/portainer.md`](docs/portainer.md)。

---

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `server.mjs`、`access.mjs`、`metrics.mjs`、`history.mjs`、`status.mjs` | 零依赖 Node.js 门户、Cloudflare Access JWT 验签、主机指标采集、SQLite 历史存储与 Kuma 状态适配 |
| `public/` | 私有运维门户（`index.html`、`app.js`、`charts.mjs`）与公开状态页（`status.html`、`status.js`）静态资源 |
| `scripts/` | 主机安装脚本、Compose 发布记录、健康巡检、飞书告警、SakuraFrp 隧道模板与 `verify-release.sh` |
| `infra/portal`、`kuma`、`teamspeak`、`portainer`、`grafana`、`feishu` | 各服务 Docker Compose 清单、Containerfile 与 OpenResty 反向代理配置片段 |
| `infra/healthchecks-feishu/` | Cloudflare Worker 心跳中继与静态离机故障处置手册 |
| `infra/backup/` | GPG 加密备份流水线、Windows 异机接收脚本与隔离冷恢复演练工具 |
| `infra/ops-guard/` | 磁盘/SMART/内核异常守护与异机归档定期校验演练 |
| `infra/external-monitor/` | 外部只读探测配置与 systemd 定时器 |
| `patches/kuma/` | 经审计的 Uptime Kuma 生产安全依赖锁 |
| `docs/` | 部署手册、安全维护记录与验收清单 |
| `tests/` | Node（`node:test`）与 Python（`unittest`）自动化测试套件 |

---

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [`docs/cloudflare.md`](docs/cloudflare.md) | 源站 TLS CSR、DNS/SRV 记录、Origin Rules 与 Cloudflare Access 配置 |
| [`docs/1panel.md`](docs/1panel.md) | 1Panel / OpenResty 反向代理站点清单与请求头透传 |
| [`docs/portal-container.md`](docs/portal-container.md) | 门户容器化部署与 Access 配置更新 |
| [`docs/kuma-container.md`](docs/kuma-container.md) | Uptime Kuma 容器化部署与 JSONata 状态检查 |
| [`docs/teamspeak-container.md`](docs/teamspeak-container.md) | TeamSpeak 3 容器化迁移与快照备份 |
| [`docs/grafana.md`](docs/grafana.md) | Prometheus + Grafana 可观测、OAuth 代理与 Cloudflare Worker 心跳 |
| [`docs/portainer.md`](docs/portainer.md) | 独立 Cloudflare Access + OIDC 保护下的 Portainer 部署 |
| [`docs/feishu-ops.md`](docs/feishu-ops.md) | 飞书交互式运维查询机器人 |
| [`docs/security-patches.md`](docs/security-patches.md) | 运行时安全补丁、UFW 管理网段规则与验证 |
| [`docs/release-checks.md`](docs/release-checks.md) | Linux 发布前综合校验与发布回执记录 |
| [`docs/x99-domain-acceptance.md`](docs/x99-domain-acceptance.md) | 多域名验收清单与外部只读观察节点 |
| [`infra/backup/README.md`](infra/backup/README.md) | GPG 加密备份架构、Windows 接收端与冷恢复演练 |
| [`infra/ops-guard/README.md`](infra/ops-guard/README.md) | 磁盘/SMART/内核守护与定期归档校验 |

---

## 安全与变更原则

- **仓库零密钥**：禁止提交 `.env`、数据库、证书私钥、Webhook、签名密钥或 TS3 权限密钥；运行时状态统一保存在仓库外并设为 `0600` 权限。
- **Fail-closed 源站鉴权**：源站接口拒绝缺失、过期或 Audience 不匹配的 Cloudflare Access JWT，不同管理应用之间不复用同一 Audience。
- **最小公开暴露面**：公开状态接口仅返回聚合可用性与公开公告，不暴露主机资源、内部端口、发布记录或上游报错细节。
- **先验收再发布**：在 `feat/...` 或 `fix/...` 分支修改并通过 `sh scripts/verify-release.sh`，升级依赖时在 [`versions.json`](versions.json) 显式更新哈希，仅部署已合并且通过验证的提交。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
