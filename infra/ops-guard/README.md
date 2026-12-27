# X99 运维补充组件

在合并提交的 infra/ops-guard 目录操作。仓库不存运行数据。无需开放端口、容器权限和机器人凭据。

- 服务器以原 SSH 普通用户执行 sh install.sh。首次安装拒绝覆盖。已管理的组件可以用 ansible-playbook -i x99, guard.yml 重建。固定监控 sda 和 sda2，换盘需重新评估。依赖用户 systemd、linger、adm 日志访问和现有指标文件。
- Windows 原接收用户在 Windows PowerShell 运行 .\register.ps1。登录时及每 10 分钟拉取汇总，状态变化和持续异常每 24 小时本机提醒。每周日 13 点演练，错过后补跑。首次用 Start-ScheduledTask -TaskName 'X99 Guard - Weekly Drill' 验证，再启动 'X99 Guard - Observe'。不改接收或清理任务。
- 结果位于 %LOCALAPPDATA%\X99Guard 下的 latest.json、verified.json 和 history。历史只保留约 30 天的摘要和每日资产清单。清单基于缓存模拟 apt 升级，容器范围限于现有指标。不要提交清单。比较升级前后的包版本、活动告警和接收时间，有异常时暂缓更新。
- 本次开机内核事件最多统计最近 500 条匹配行。UNC 和 I/O 记录可能描述同一次故障。SMART 取 90 分钟内最近警告，缺失标记未知。延迟取磁盘统计区间均值，至少 10 次请求且连续三个区间达到 100 ms 才告警。慢采集或无连接需检查用户定时器和 SSH。硬盘异常先确认备份，避免在线修复和重启。
- Windows 检查最近副本与回执、解封原 CNG 凭据、校验固定版本的服务器验证程序，仅在 tmpfs 演练。归档超过 1 GiB 或内存不足时拒绝。校验 SQLite、文件及 PostgreSQL 归档头。完整 PostgreSQL 导入仍走原隔离恢复程序。断线后检查 /dev/shm/x99-drill.* 是否有遗留，确认没有进行中的演练再清理。CNG 依赖原用户与电脑。
- 演练超过 9 天、接收超过 36 小时、采集超过 6 分钟触发提醒。只重试本扩展。原有服务、告警、网络、数据和数据库均不变。
- 回滚时先确认两项 Windows 任务空闲，用 Unregister-ScheduledTask 逐项注销上述两个完整名称。X99 执行 systemctl --user disable --now x99-guard.timer，确认服务结束后仅移除 ~/.config/systemd/user/x99-guard.service 和 x99-guard.timer 以及 ~/.local/libexec/x99-guard/guard.py，执行 systemctl --user daemon-reload。历史可保留。

## 管理员可选扩展

仅在已获允许运维群接收通知后，由管理员在可信的合并版本目录执行 sh install-export.sh。读取现有凭据和 SMART 属性 197、198，独立采集内核记录，输出 x99-guard.prom。x99_guard_io 只计 I/O error 行，普通用户 io 也计 UNC 等关联记录，二者不可相加。通知只含固定标签与数字，十分钟冷却，重启后重新评估。历史错误在本次启动内保留。指标 x99_guard_sample_timestamp_seconds 可识别过期，x99_guard_notification_pending 在下次采样时刷新。Grafana 使用已有 Prometheus 数据源，不改原面板。若需回滚，停止并禁用 x99-guard-export.timer，等待同名服务退出，仅移除本扩展的两个系统单元、/usr/local/libexec/x99-guard-export/export.py 与 /var/lib/x99-observability/metrics/x99-guard.prom，再 systemctl daemon-reload。原凭据与原指标不变。

告警沿用原 notifyOps 卡片和签名，详情进入独立 X99 存储与内核面板。根挂载标记读取 PID 1 所在命名空间。回滚本版时还应移除本扩展的 card.mjs、x99-storage-guard.json。原 Grafana provider 禁止自动删除，已加载的独立面板可能仍需在 Grafana 中单独移除。
