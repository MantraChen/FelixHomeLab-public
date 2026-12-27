# 飞书运维查询

查询机器人通过飞书长连接接收指定运维群的消息。名单内的成员可在群内发送 `@机器人 状态` 或 `@机器人 入口`。状态回复只包含公开服务名称和可用性，入口链接仍由各自的访问策略保护。飞书告警通知和受控发布使用清单中的独立验收项。

1. 在飞书开放平台启用企业自建应用的机器人能力。授权接收群聊中提及机器人的事件，以及以应用身份回复消息。
2. 在仓库外创建运行环境文件，权限 `0600`。填写 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_BOT_OPEN_ID`、`FEISHU_OPS_CHAT_ID` 和 `FEISHU_OPS_USER_IDS`。最后一项是同一应用下获准操作的用户 `open_id`，以逗号分隔。
3. 从指定提交构建镜像。将 `FEISHU_OPS_IMAGE` 设为构建的固定标签，将 `FEISHU_OPS_ENV` 设为受保护环境文件的绝对路径。Compose 要求支持 `env_file.format: raw`。

```sh
docker build -f infra/feishu/Containerfile -t felix-feishu-ops:<commit> infra/feishu
docker compose -f infra/feishu/compose.yaml up -d
```

日志出现 `Feishu event connection ready.` 后，在开放平台保存长连接订阅方式，添加 `im.message.receive_v1` 并发布应用。将机器人加入测试群并确保它有发言权限。运行时需要出站 HTTPS 和 WebSocket。容器通过普通 Docker 网络出站，无需反向代理入口。

在飞书测试群验证两条命令。另用未授权账号、另一个群、非提及消息和写操作文字验证均无回复。检查断开重连完成后仍可查询，并确认失败日志只记录固定错误消息。用 `docker compose -f infra/feishu/compose.yaml stop` 停止该查询服务。
