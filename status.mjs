const state = value => value === 1 ? 'up' : value === 0 ? 'down' : 'unknown';
const boundedText = (value, size) => typeof value === 'string' ? value.slice(0, size) : '';

function publicNotice(notice) {
  const title = boundedText(notice?.title, 120);
  if (!title) return null;
  return { title, description: boundedText(notice.content ?? notice.description, 1500) };
}

export function readStatus(config, heartbeat) {
  const services = (config.publicGroupList || []).flatMap(group => group.monitorList || []).map(item => {
    const beats = heartbeat.heartbeatList?.[item.id] || [];
    const last = beats.at(-1);
    const uptime = heartbeat.uptimeList?.[`${item.id}_24`];
    const ratio = typeof uptime === 'string' && uptime.trim() ? Number(uptime) : uptime;
    return {
      name: boundedText(item.name, 80),
      status: state(last?.status),
      responseMs: Number.isFinite(last?.ping) ? last.ping : null,
      uptime24h: Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : null,
      history: beats.slice(-40).map(beat => state(beat.status)),
    };
  }).filter(service => service.name);
  return {
    services,
    incident: publicNotice(config.incident),
    maintenance: (config.maintenanceList || []).slice(0, 10).map(publicNotice).filter(Boolean),
  };
}
