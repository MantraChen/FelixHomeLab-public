const runbooks = {
  'host-offline': {
    title: 'X99 整机失联',
    check: '先用手机蜂窝网络打开 HomeLab 和 EXAMBIA 的公开状态页，再检查 Healthchecks 最后一次心跳。心跳与站点同时中断时，到现场核对电源、路由器和主机链路。心跳中断但站点仍在线时，优先检查心跳任务和出站网络。若心跳正常而公网入口失败，再查 DNS、TLS 和隧道。',
    rollback: '如果故障紧跟一次入口或网络变更，确认影响范围后回退该项变更。供电或链路故障先恢复供电与网络；主机可达后再处理容器。',
    verify: '确认托管心跳重新收到上报，两张公开状态页及关键业务入口均可用。若心跳先恢复，继续检查仍异常的站点。',
  },
  'disk-space': {
    title: '磁盘空间不足',
    check: '先确认根分区的剩余空间和 inode，再按文件系统定位增长最快的目录。优先核对容器日志、下载缓存和已确认异机接收的备份。',
    rollback: '若空间突增与刚发布的版本或日志配置有关，按该服务的发布记录恢复上一版本或原日志配置。清理时保留数据库、运行卷和未确认异机接收的归档。',
    verify: '确认根分区使用率回到 85% 或以下、可用空间至少 8 GiB，且两次连续采样正常。复核关键容器健康和下一次计划备份。',
  },
  'container-health': {
    title: '关键容器异常',
    check: '先在 Grafana 对照最近发布与重启时间，再检查目标容器状态、健康检查、最近日志和依赖。对照该服务的外部健康检查判断影响。',
    rollback: '如果故障紧跟发布且旧版本与当前数据格式兼容，按发布记录切回已验证的镜像与配置。涉及数据库迁移时，先核对迁移回退或恢复路径。',
    verify: '确认容器持续运行且健康检查通过，外部业务检查恢复，并观察两次连续正常采样。若进行了回滚，核对当前镜像与回退记录。',
  },
  'windows-backup': {
    title: 'Windows 异机备份收件逾期',
    check: '先确认本轮计划归档已在 X99 通过校验，再检查原 Windows 用户是否已登录、收件任务是否运行、目标磁盘空间是否充足。',
    rollback: '若故障紧跟收件脚本或计划任务更新，恢复上一版已验证配置。保留 X99 未确认归档，恢复接收后重跑收件任务。',
    verify: '确认 Windows 实际文件的 SHA-256 与本轮正式归档一致，且 X99 收到对应确认回执。再检查 Windows 能用原用户解封归档。',
  },
};

function safeStatusHref(value, fallback) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch {}
  return fallback;
}

export function serveRunbook(request, path, env = {}) {
  const homelabStatus = safeStatusHref(env?.HOMELAB_STATUS_URL, 'https://status.homelab.example.com/');
  const productStatus = safeStatusHref(env?.PRODUCT_STATUS_URL, 'https://status.app.example.com/');
  const publicStatus = `<nav aria-label="公开状态"><a href="${homelabStatus}">HomeLab 状态</a> · <a href="${productStatus}">EXAMBIA 状态</a></nav>`;
  const slug = path.slice('/runbooks/'.length);
  if (!Object.hasOwn(runbooks, slug)) return new Response(null, { status: 404 });
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const { title, check, rollback, verify } = runbooks[slug];
  // The page body is constructed only from the static allowlist above.
  const html = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Felix HomeLab</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.65; }
  main { max-width: 40rem; margin: 2rem auto; padding: 0 1.25rem 2rem; }
  h1 { line-height: 1.2; } h2 { font-size: 1.1rem; }
  section, nav { margin-top: 1.5rem; }
</style>
<main>
<h1>${title}</h1>
<section><h2>先查什么</h2><p>${check}</p></section>
<section><h2>什么时候回滚</h2><p>${rollback}</p></section>
<section><h2>怎么确认恢复</h2><p>${verify}</p></section>
${publicStatus}
</main></html>`;
  return new Response(request.method === 'HEAD' ? null : html, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=300',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex',
  } });
}
