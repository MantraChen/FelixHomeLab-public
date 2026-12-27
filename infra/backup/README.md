# X99 生产备份候选

当前生产每天北京时间 02:17 由用户级 systemd 任务生成加密备份，Windows 02:27 通过 SSH 接收。X99 保留未被 Windows 确认的归档。每周一执行清理，保留最近 72 小时内的全部归档和至少三份已校验归档。Windows 接收与清理需要用户登录。现有归档已经覆盖六个 SQLite 库和原有服务文件。

本分支保存完整备份和还原的候选实现，供离线验证。它增加 PostgreSQL 数据与角色、EXAMBIA Bot SQLite、1Panel SQLite、服务配置、证书和运行中的 Compose 元数据。生产 Redis 当前关闭了持久化，备份收录其配置。生成前从容器读取现有连接配置。不要向仓库添加实际配置、数据库、凭据、证书私钥、归档或恢复密钥。

## 文件和运行顺序

- `collect-x99-production.py` 由系统服务以 root 读取受保护的生产数据，生成内层归档，并可用相同 PostgreSQL 镜像执行一次隔离恢复。
- `backup-x99-sqlite.py` 由现有普通用户读取内层归档，组合 SQLite 快照和服务文件、加密、重新解包校验，然后原子发布校验回执。空的生产归档会使备份失败。
- 检查点收录 Portal、Kuma、TeamSpeak 和 EXAOS 的部署标记与现行容器配置。TeamSpeak 同时收录启动脚本和许可标记。已标记为容器模式的服务若缺少必需文件，归档校验失败。已有归档可沿用原校验和恢复流程。
- Portainer 就绪后，root 收集器将其 Compose、环境配置和 TLS 文件放入加密归档。在 Portainer 停止期间制作的管理数据快照可保存在 root 私有路径 `/var/lib/x99-backup/portainer/control-plane.tar.gz`，后续加密归档会收录最新保存的快照。
- `run` 使用 `systemd-run` 触发候选备份，任务可以在 1Panel 终端断开后继续。入口脚本由管理员在本机 Chrome 的 1Panel 终端执行。
- Windows 脚本接收并复核 SHA-256，写入当前用户 CNG 私钥保护的恢复
  凭据后才确认。重试使用已验证的本地归档，并解密复核已有恢复记录
  与该归档密钥一致。缺失或校验失败的旧项继续留在待接收队列，后续
  项仍可接收。生产默认使用 `C:\Backups\homelab` 和原 CNG 密钥。
- 从 Windows 的 `C:\Backups\homelab` 取回完整包后，
  `enable-x99-production-backup.sh` 核对该副本的校验回执，验证
  加密包的 SQLite 与配置清单，再做隔离 PostgreSQL 恢复。正式系统
  服务试跑成功后切换北京时间 02:17 定时器。如果试跑或切换失败，
  恢复旧备份助手和旧定时器。Windows 02:27 接收及每周清理沿用原计划。

## 当前验收状态

最初的候选使用了默认 PostgreSQL socket，已改用生产健康检查使用的容器内回环地址和端口。随后确认运行中容器的 Compose 标签可能留有旧路径，候选现同时收录已知的当前配置和运行时元数据。修订运行已到加密阶段，终端断开导致中止。后台执行入口已准备，完整归档尚需生成、接收到 Windows 并从该副本隔离恢复。现行用户级备份定时器仍在运行。

## 离线测试范围

只使用合成数据，验证 manifest 缺项、归档截断、损坏 SQLite 和错误 SHA-256 时拒绝确认，已有归档仍可验证，生产收集器失败时旧定时器可继续。用与部署匹配的 PostgreSQL 18 容器验证数据库、角色与授权恢复，可用模拟文件树验证 Compose、存储和目录权限。没有 Windows CNG 或 systemd 时，应明确哪些步骤只完成了静态检查。运行 PowerShell 解析、Python 编译、Bash 语法和 systemd 单元检查后提交结果。

```sh
python3 -m unittest discover -s infra/backup -p test_rehearsal.py -v
docker pull postgres:18
X99_TEST_POSTGRES_IMAGE=postgres:18 python3 -m unittest discover -s infra/backup -p test_rehearsal.py -v
bash -n infra/backup/enable-x99-production-backup.sh
bash -n infra/backup/run
systemd-analyze verify infra/backup/x99-backup-production.{service,timer}
systemd-analyze calendar '*-*-* 02:17:00 Asia/Shanghai'
```

```powershell
pwsh -NoProfile -File infra/backup/Test-X99BackupReceiver.ps1
```

Linux 演练以隔离容器恢复 PostgreSQL 合成库，检查角色成员关系、
数据和授权。定时器失败路径通过命令夹具注入错误，不切换本机备份。
Windows 演练替代 SSH/SCP 传输，用临时 CNG 密钥走真实 OAEP 解密。
正式切换前需确认旧任务活动且保留可恢复脚本，对比 Windows 02:27
计划、收件回执和完整恢复结果。任一校验不匹配时继续运行旧任务。

## 备份服务的飞书通知

用有签名的测试机器人先验收。准备 root 私有的
`/etc/x99-backup/feishu-alert.json`（权限 0600），包含
`webhook` 和 `signingSecret`，沿用飞书发布通知的配置格式。
在仓库根目录执行以下安装命令。

```sh
sudo test -s /etc/x99-backup/feishu-alert.json
sudo install -d -m 0755 /usr/local/libexec/x99-backup/alerts
sudo install -m 0644 scripts/notify-ops.mjs scripts/notify-backup.mjs /usr/local/libexec/x99-backup/alerts/
sudo install -m 0644 infra/backup/x99-backup-notify@.service /etc/systemd/system/
sudo install -d -m 0755 /etc/systemd/system/x99-backup-production.service.d
sudo install -m 0644 infra/backup/x99-backup-feishu.conf /etc/systemd/system/x99-backup-production.service.d/feishu.conf
sudo systemctl daemon-reload
```

备份单元终止后，独立通知单元才运行。首次失败会通知，连续失败合并，
下一次备份成功会通知恢复。投递失败保留本地状态，后续通知触发时重试。
通知反映 X99 归档生成与校验，Windows 实际接收回执仍独立核对。

## 从 Windows 副本做空白恢复

在原备份电脑的原 Windows 账号执行。在专用空白 VMware Linux 来宾或 WSL 2
实例预先安装 Python 3.12+、GnuPG、OpenSSL 和 Docker，并预载与 EXAMBIA
仓库一致的 PostgreSQL 18 镜像。选用最新已收件的正式归档时间。
`C:\Backups\homelab\x99-<Stamp>` 必须有归档与 `verification.json`，当前
Windows 用户须能访问同时间的 OAEP 文件及原 CNG 私钥。

VMware 完成工具准备后切换到仅主机网络。将同一份恢复 ZIP 原样解压到
Windows 与虚拟机，避免因为 Git 换行设置导致脚本校验不一致。把
Windows 备份目录作为只读共享，或只复制选中的加密归档及其目录结构。
核对来宾控制台显示的 SSH 主机指纹，建立原 Windows 用户到来宾的密钥登录。
来宾账号须能通过本机 `/var/run/docker.sock` 运行 Docker，并能读取共享中的
加密文件。
在 Windows 上可以按目录名倒序查看近期归档。将选中的目录名去掉 `x99-`
前缀后填入 `$Stamp`。

```powershell
Get-ChildItem 'C:\Backups\homelab' -Directory -Filter 'x99-*' |
    Sort-Object Name -Descending | Select-Object -First 5 -ExpandProperty Name
```

```powershell
$vm = @{
    Stamp = $Stamp
    GuestHost = $VMAddress
    GuestUser = $LinuxUser
    GuestRepository = $LinuxRepo
    GuestBackupDirectory = $LinuxBackup
}
.\infra\backup\Invoke-X99ColdRestore.ps1 @vm -Preflight
.\infra\backup\Invoke-X99ColdRestore.ps1 @vm
```

预检核对 Windows 收件回执、原 CNG 密钥和封装记录、来宾源码、预载镜像和
来宾读到的归档。预检报告为 `ready` 后再执行第二条命令解封并恢复。

也可以在空白 WSL 2 实例中运行。

```powershell
wsl --list --verbose
pwsh -File .\infra\backup\Invoke-X99ColdRestore.ps1 -Distribution $Distro -Stamp $Stamp
```

脚本复核 Windows 收件回执和 Linux 侧读取的 SHA-256。CNG 私钥留在原
Windows 用户，归档口令仅通过虚拟机的 SSH 标准输入或本机 WSL 子进程传入。
无需连接 X99。
PostgreSQL 使用无网络、无发布端口的空卷，恢复原角色、授权和数据库并验证
EXAMBIA 应用表。EXAOS 核对 SQLite 引用、已有授权与绑定，以及两个私钥
能派生出客户端信任的公钥。结果仅包含计数、SHA-256 和耗时，也记录缺失
或无法通过的材料。演练后临时数据库与解包目录回收。

首次演练可以用合成数据执行现有 `test_rehearsal.py`。实际接管还需逐服务
启动和业务验收。生产授权账号的登录、专属 EXE 下载与实际设备挑战需用
隔离实例及获准账号复核。
凭据只加载到通知单元。投递异常不会改变备份服务自身的结果。

用隔离单元及测试接收方模拟失败和恢复，核对两个回执及脱敏消息。
本地测试运行 `node --test tests/notify-backup.test.mjs`。生产回滚时，
移除该服务的 `feishu.conf`、重载 systemd，保留备份计时器和
`/var/lib/x99-backup-alert` 的未发送状态以便排查。
