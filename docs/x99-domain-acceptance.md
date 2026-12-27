# X99 域名验收与回退

## 入口和监控

| 主机 | 当前用途 | 验收 |
| --- | --- | --- |
| homelab.example.com | 私有运维门户 | 无凭据拒绝，使用独立 Portal Access audience 后可查看资源和发布记录 |
| panel.homelab.example.com | 私有 1Panel | 边缘 Access 和源站 JWT 均生效，保留原 LAN 管理入口 |
| docker.homelab.example.com | 预留私有 Portainer | 使用独立 Docker Access audience，上游证书验证成功，非授权用户及其他 audience 拒绝 |
| monitor.homelab.example.com | 私有 Grafana | 根路径进入 Grafana，原 `/grafana/` 深链和自动登录可用 |
| kuma.homelab.example.com | 私有 Uptime Kuma | 边缘 Access、源站 JWT、Kuma 自身登录及实时连接可用，旧 `/dashboard` 书签跳转到此 |
| status.homelab.example.com | 公开运维状态 | 无登录可读，公开 API 只提供服务状态、事故及维护，资源、内部端口、发布记录和鉴权子请求不可见 |
| status.app.example.com | 公开 EXAMBIA 产品状态 | 维持独立域名和组件视角，复核 server、database 和 bot 及新鲜度 |
| app.example.com | EXAMBIA 主站 | 确认网站、健康检查及 `/status` 跳转仍可用 |
| platform.example.com | ExaOS 独立主域 | 根域 HTTPS、www 跳转保留路径和查询、授权与下载验收按 ExaOS 清单 |

应用层测试可在开发机运行 `npm test`。变更边缘规则前保存 Cloudflare
配置，变更网站前保存 1Panel vhost、证书绑定和当前后端。现场验证
匿名、正确 audience、错误 audience 和绕过边缘直连源站四组请求。
任一私有入口可匿名访问、公开状态出现私有字段、TLS 验证失败或原
服务回归时，恢复该域的旧绑定和转发规则，复测原入口。

## Grafana 并行验证

按现有只读监控权限在隔离环境部署 Grafana 候选，使用独立访问策略
并避免共用 Kuma 的写权限。比较同一窗口的 HTTP、证书、历史数据
和故障／恢复通知。先验证 Grafana 数据源权限、用户角色和匿名拒绝，
再用两套监控同时观察至少一个约定窗口。保留 Kuma 的检查、状态页和
通知，切换只涉及私有入口。若存在时间线缺口、误告警、权限扩大或
不能复核恢复事件，继续使用 Kuma。若切换后失败，恢复 1Panel 原
上游及 Cloudflare 原 Access 绑定，再验证两套独立公开状态。

## NBCALC 下线

1. 用 `git grep -inE 'nbcalc|os\.app\.example\.com'` 盘点导航、监控及运维脚本。
   本分支的主页和 Kuma 初始检查没有 NBCALC 项；其中的 1Panel
   文档和主机安全脚本仍引用 NBCALC。主机补丁流程含原生服务
   restart，停服后暂停该现有脚本的运行并检查定时任务和回滚钩子。
2. 现场导出 NBCALC 的 DNS／证书／1Panel／SakuraFRP 配置及监控条目，
   核认该站是否共用隧道或证书。留存最后一份可恢复的 SQLite、源码、
   单元与配置。备份助手当前仍需要 NBCALC 归档输入。保留这些文件
   和备份脚本所需的已停用代理配置副本，停服后再跑完整备份。
3. 清除网站导航、搜索入口及对外状态页中的 NBCALC 项，核对浏览器
   链接和 Kuma 实际配置。停用专用任务、1Panel 网站和服务，撤除
   NBCALC 专用 DNS 与入口规则。检查 HTTP/HTTPS 的返回符合选定
   下线方式，原监听已关闭，且 EXAMBIA、ExaOS、Blog 和两套
   状态页通过回归。恢复时按归档配置还原该站专用站点、任务和入口。

## 独立外部观察节点

使用外部只读探测 CLI（`external-monitor-cli.js`）。
在与 X99 不同的故障域准备 Node 24、仓库源码及其固定依赖。运行
`git submodule update --init`、`pnpm install --frozen-lockfile`、
`pnpm build:core` 和 `pnpm build:server`。
先用 EXAMBIA CLI 的 `--mode once` 检查各目标及地址族。正式运行使用
`infra/external-monitor/x99-observer.service` 和 `.timer`。这两份配置预期
HomeLab 位于 `/opt/x99-observer/homelab`，编译后的 EXAMBIA checkout 位于
`/opt/x99-observer/exambia`，Node 24 位于 `/usr/bin/node`。使用独立的系统
服务，代码和配置由管理员保管。systemd 每分钟运行一轮，持久状态目录内的
`history.sqlite` 和 `alerts.sqlite` 分别保存探测样本和告警记录。只启用一份
定时器，并让调试命令使用各自独立的状态目录。

先使用没有接收方的单元观察日志。确认接收配置后，在观察机的 systemd
drop-in 按需接入经批准的测试飞书机器人和独立心跳接收方：

```ini
[Service]
LoadCredential=feishu-alert.json:/etc/x99-observer/feishu-alert.json
Environment=X99_OBSERVER_FEISHU_FILE=%d/feishu-alert.json
LoadCredential=watchdog-url:/etc/x99-observer/watchdog-url
Environment=X99_OBSERVER_WATCHDOG_FILE=%d/watchdog-url
```

飞书 JSON 复用 [运维通知格式](release-checks.md#send-an-operations-alert)。
心跳文件只放批准的 HTTPS Ping URL。接收方应独立于 X99 和观察机，
可使用支持 Healthchecks Ping API 的接收服务，周期设为 1 分钟、宽限期
2 分钟，并绑定测试接收方。发送空正文 POST，精确核对 HTTP 200 和 `OK`
回执。只要观察机交付有效样本就发心跳，X99 的业务故障仍可单独发出
Feishu 通知。凭据由 systemd 读取，URL 和探测原始数据不进入通知。
[Ping API](https://healthchecks.io/docs/http_api/)

三条 HTTPS 可用性探针在连续两个新鲜时间槽的所有适用路径均失败时，
产生失联事件。三个入口都恢复后产生恢复事件。部分地址异常与未知样本
保留在探测记录中，缺口会中断连续故障计数。重复采样槽不重复通知。告警
在本机 SQLite 排队，每轮最多发送一条，按事件先后顺序等待 Feishu 回执。
接收端已送达但回执丢失时，下一轮可能重发。ExaOS 主域和 `www` 由独立
配置检查，单配置最多容纳八个目标。

在观察机复验公开 HTTPS、跳转和 EXAMBIA 产品状态，并在合成服务
关闭时确认产生故障与恢复事件。重启观察单元验证未确认告警续传。
再停止观察机定时器并等待宽限期结束，确认独立接收方发出缺失心跳通知，
恢复定时器后核对恢复回执。接收失败或摘要泄露内部信息时撤下对应接收方的
drop-in 配置，保留 Kuma 告警、观察机采样与待发送记录。

供离线演练，在 HomeLab checkout 运行
`node tests/external-outage-rehearsal.mjs /path/to/dist/server/external-monitor.js`。
命令需要 OpenSSL，在回环地址启动、关闭并恢复同一个合成 TLS
服务。可以用 `OPENSSL` 明确指定二进制路径。
