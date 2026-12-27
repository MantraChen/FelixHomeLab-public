export const exambiaStatusMonitor = {
  name: 'EXAMBIA 服务状态',
  type: 'json-query',
  url: process.env.EXAMBIA_STATUS_URL || 'https://status.app.example.com/api/status',
  jsonPathOperator: '==',
  expectedValue: 'operational',
  maxredirects: 0,
  jsonPath: `(
    $age := $type(checkedAt) = "number" ? $millis() - checkedAt : 90001;
    $current := $age >= -5000 and $age <= 90000;
    $healthy := $count(components) = 3
      and $count(components[id = "server" and state = "operational"]) = 1
      and $count(components[id = "database" and state = "operational"]) = 1
      and $count(components[id = "bot" and state = "operational"]) = 1;
    status = "operational" and $current and $healthy ? "operational" : "unavailable"
  )`,
};
