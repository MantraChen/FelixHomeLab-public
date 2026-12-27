# X99 私有监控

Grafana 使用 Prometheus 数据源。三个端口仅绑定回环，Grafana 为 13000，
Prometheus 为 19090，Node Exporter 为 19100。关闭 Grafana 匿名访问、
自助注册和重复的 Grafana 告警。Kuma 继续提供可用性与两套公开状态的
既有数据。私有 Grafana 可通过 SSH 查看，也可使用现有监控域名的
`/grafana/` 路径，或使用启用 TLS 的 Tailscale Serve。

- `x99-host` 显示 CPU、内存、根分区可用空间、增长预测、磁盘 I/O 延迟、
  网卡丢包和 SMART。预测至少使用 24 小时的采样。休眠或不可读的磁盘
  显示为缺失采样。
- `x99-services` 显示 Kuma 已完成的探测延迟、关键容器重启和三阶段备份。
  容器重建时 Docker 重启计数归零。发布统计仅使用已有的健康验收回执。
  Grafana 注释保留验收的实际时间，并去重。
- 备份时间来自实际文件和回执。Windows 只有在回执与正式归档 SHA 对应时
  显示已接收。隔离恢复只有在同一个 Windows 归档的文件及 SQLite 报告和
  隔离 PostgreSQL 报告均存在且通过时才显示。报告可保留在
  `~/.local/state/x99-offsite-restore/`，文件名为
  `windows-<stamp>-verified-<id>.json` 和
  `windows-<stamp>-postgres-<id>.json`。
- Prometheus 保留 15 天或 2 GiB 的数据块，先触及者为准。WAL 和压缩
  峰值需要额外空间。并行运行一周后再评估新增告警。
- 在 X99 运行 `python3 infra/grafana/verify-runtime.py --week` 获取
  七天采集总量、磁盘容量预测、SMART、I/O 和站点延迟统计。未满一周
  时报告最早复核时间。用统计结果对照现有飞书告警，确认需要的新规则。

## 安装与验证

在 X99 校验 Git 源码归档的 SHA-256 和 Git 提交 ID 后，从解出的源码执行
`sudo bash infra/grafana/install.sh COMMIT PRIVATE_URL`。
镜像固定到 OCI 摘要。安装器建立独立 Compose 项目和采样定时器。
初始 Grafana 管理员密码只写入服务器的
`/etc/x99-observability/grafana-admin`。

用 `sudo python3 infra/grafana/provision-annotations.py` 在 Grafana
私有组织创建专用于发布注释的 Editor 服务账号。
将 API 令牌用 0600 模式保存在
`/etc/x99-observability/grafana-annotation-token`，通过仅有
`LoadCredential=grafana-token:/etc/x99-observability/grafana-annotation-token`
的 `x99-observability.service` drop-in 提供给采样器。重新加载 systemd，
运行两次服务，再运行 `sudo python3 infra/grafana/verify-runtime.py`。
该脚本核对匿名拒绝、两张仪表盘的查询、三阶段备份和发布注释去重。

首次在共享监控域名上并行启用 Grafana 时，从验过的源码执行
`sudo bash infra/grafana/activate-monitor-route.sh`。脚本在 1Panel 已管理
的监控站点加入 `/grafana/` 路径，并使用既有源站 JWT 校验。Grafana
使用该阶段的应用登录。Kuma 仍在同一域名根路径。脚本核验匿名拒绝和边缘
登录跳转，失败时恢复 OpenResty 配置和原 Grafana URL。

通过管理员会话或受保护的内部代理验收后，把私有 URL 写入
`/etc/x99-observability/grafana-url`，或在单个发送器设置
`X99_GRAFANA_URL`。可用
`https://monitor.homelab.example.com/grafana/` 或
`https://<private-host>:8443/`。卡片按事件选择相应面板，
时间窗为观测时间前后 30 分钟。Kuma 和两个公开状态页继续运行。

## 私有 Grafana 单点登录

使用同一个 Cloudflare Access 团队的原生 Passkeys 和 SaaS OIDC 应用。
OIDC 应用复用 `AdminOnly` 策略，回调地址为
`https://monitor.homelab.example.com/grafana/login/generic_oauth`，范围为
`openid email`，启用 PKCE。OpenResty 继续验证私有监控入口的 Access JWT。

在 Grafana 的 Generic OAuth 中填入 OIDC 发现文档公布的授权、令牌、
用户信息和 JWKS 地址，开启 `use_pkce` 与 `validate_id_token`。仅将获准
的运维身份映射为组织管理员，开启 `role_attribute_strict`。客户端密钥
保存在 Grafana 的 SSO 设置中。保留本地实例管理员作为应急入口。

先验证已有 Access 会话能通过手动点击完成 OAuth，再开启 `auto_login`。
使用 `PUT /api/v1/sso-settings/generic_oauth` 保存完整设置。测试私有面板
深链的 `viewPanel` 与 `from`、`to`，后者可由 Grafana 转成等价 ISO 时间。
用 `/grafana/login?disableAutoLogin=true` 检查本地登录表单。回退时通过
回环上的 Grafana 管理 API 关闭自动登录，或在确认没有旧数据库覆盖项
时移除本次创建的 Generic OAuth 设置。

## 拆分 Grafana 和 Kuma 入口

1. 在现有 `AdminOnly` 管理应用与 TLS 回源规则中加入 `kuma.homelab.example.com`。
   在 1Panel 注册独立 Kuma 站点，使用覆盖该域名的证书与现有源站 JWT 校验。
   保留 Kuma 自身的应用登录，代理沿用现有 WebSocket 设置。
2. 确认源站匿名与错误 JWT 请求均被拒绝后发布代理 DNS。用浏览器检查边缘
   登录、Kuma 登录与实时连接。两套公用状态页的地址与数据来源保持独立。
3. 备份 `monitor.homelab.example.com` 的根代理文件。在当前 OpenResty 镜像运行
   `sudo bash infra/grafana/verify-monitor-proxy.sh OPENRESTY_IMAGE_ID`。
   将 `openresty-monitor-landing.conf` 安装为原根代理文件，运行
   `openresty -t` 后重载。根路径转到 `/grafana/`，旧 Kuma 路径保留路径与
   查询并跳到新域名。现有 Grafana `/grafana/` 代理、OAuth 回调和飞书深链
   继续使用原地址。独立 HTTPS 入口验收后再发布门户导航。
4. 复核两个私有入口均拒绝匿名访问。登录后验证 Grafana 仪表板深链、Kuma
   登录与实时更新，以及两套公开状态。若监控入口或状态页回归，恢复原根
   代理并检查配置后重载，必要时回退门户镜像。关闭新的 Kuma 入口时，先撤
   DNS，再移除仅属于这个主机名的边缘和 1Panel 配置。

## 外部心跳

在 Healthchecks.io 建立独立的 X99 检查，周期 1 分钟，宽限 2 分钟，绑定
可在 X99 整机离线时独立发信的接收方。在服务器运行
`sudo /usr/local/sbin/x99-configure-offhost-heartbeat`，在不回显的提示中
输入该检查的 UUID 型 HTTPS Ping URL。助手以 0600 权限保存地址，确认一次
空正文 POST 已被托管接收方接受后，启用定时器。

验收时只暂停心跳定时器，观察托管接收方的失联通知。启动服务和定时器
后验证恢复通知。日志只输出确认状态。回滚时先在接收方暂停检查，再
停用定时器，以免回滚本身被当作 X99 整机失联。

### 飞书通知

用 `infra/healthchecks-feishu/wrangler.toml` 将签名转发器部署到独立的
Cloudflare Worker。Worker 的 Secret 需要：

- `HEALTHCHECKS_RELAY_TOKEN` 为 32 字节随机数的 Base64URL 编码。
- `FELIX_FEISHU_ALERT_CONFIG` 为现用飞书机器人配置的 JSON，
  包含 `webhook` 和 `signingSecret`。
- 可通过 Worker 环境变量配置 `RUNBOOK_BASE_URL`、`MONITOR_ORIGIN`、
  `HOMELAB_STATUS_URL` 和 `PRODUCT_STATUS_URL`，分别覆盖默认的示例地址。

在 Healthchecks.io 的 Webhook 集成中填写两个 POST 请求，失联和恢复都指向
Worker 的 `/heartbeat`。两份请求均使用 `Content-Type: application/json`，
并在 `Authorization` 中填写 `Bearer <RELAY_TOKEN>`。正文用
`{"state":"$STATUS","at":"$NOW"}`，避免转发 Ping URL、IP 或探测原文。
将渠道只分配给 X99 心跳，邮件渠道继续启用。

在与 X99 独立的 Worker 中校验回调并为现有飞书机器人签名。按原始事件时间
过滤重复和过时事件，飞书确认后保存状态。验收以实际停止心跳并自动恢复
为准，检查飞书失联和恢复各一次。若需要回退，关闭该检查上的 Webhook
集成并保留邮件。

Worker 同时提供四份静态处置手册。心跳、磁盘、关键容器和 Windows 收件卡片
在原有详情旁显示「处理步骤」。纯文本回退包含同一地址。页面不调用 X99，
也不读取 Worker 密钥。发布卡片之前，从外部网络验证四个
`/runbooks/` 地址能返回正文，并确认未授权的 `POST /heartbeat` 仍为 401。
示例地址见 [整机失联处理步骤](https://heartbeat-relay.example.workers.dev/runbooks/host-offline)（部署后通过 `RUNBOOK_BASE_URL` 指向实际 Worker）。

## 回滚

撤下 `grafana-url` 文件和所用的 `X99_GRAFANA_URL` 环境变量。
若使用 1Panel，移出该站点的 `grafana.conf`，检查配置后重载 OpenResty，
并从路由脚本输出的备份目录恢复 Compose 环境。若使用 Tailscale，停止
对应的私有 Grafana Serve 路由。
停止 `x99-observability.timer`，在独立 Compose 项目下停止 Grafana、
Prometheus 和 Node Exporter。保留 Grafana 与 Prometheus 数据卷，可用
`/opt/x99-observability/releases/` 内的已验证版本重新启动。
