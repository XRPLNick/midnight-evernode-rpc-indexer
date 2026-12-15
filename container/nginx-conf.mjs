/**
 * Generates hardened production Nginx reverse-proxy configuration dynamically
 * for Evernode's assigned General Purpose TCP ports (gp_tcp_port_1 & gp_tcp_port_2).
 *
 * Production hardening features:
 *   - Per-IP request rate limiting (`limit_req_zone`) with clean JSON 429 responses
 *   - Per-IP concurrent connection caps (`limit_conn_zone`) protecting WS & SQLite pools
 *   - Security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`)
 *   - Gzip compression for JSON & GraphQL payloads
 *   - Prometheus `/metrics` endpoint (with optional Bearer/API-key auth)
 *   - Full HTTP + WebSocket proxying for both local `midnight-node` and external HTTPS/WSS RPC
 */

function buildUpstreamProxyConfig(upstreamNodeUrl) {
  if (!upstreamNodeUrl) return null;
  const normalized = upstreamNodeUrl.replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://");
  const u = new URL(normalized);
  const isTls = u.protocol === "https:";
  const baseOrigin = `${u.protocol}//${u.host}`;
  const pathAndQuery = `${u.pathname && u.pathname !== "/" ? u.pathname : "/"}${u.search || ""}`;
  return {
    isTls,
    hostHeader: u.host,
    proxyTarget: `${baseOrigin}${pathAndQuery}`,
  };
}

function escapeNginxString(val) {
  return String(val || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function generateNginxConfig({
  gpTcpPort1,
  gpTcpPort2,
  gpPort2Mode = "rpc",
  internalStatusPort = 48080,
  internalIndexerPort = 48088,
  internalRpcPort = 49944,
  enableNode = true,
  upstreamNodeUrl = "",
  rpcApiKey = "",
  metricsToken = "",
  corsOrigin = "*",
  maxBodySize = "1m",
  rateLimitRps = 30,
  rateLimitBurst = 60,
  maxConnsPerIp = 40,
}) {
  const port1 = Number(gpTcpPort1);
  const port2 = Number(gpTcpPort2);
  const rps = Number(rateLimitRps);
  const burst = Number(rateLimitBurst);
  const maxConns = Number(maxConnsPerIp);

  if (!Number.isInteger(port1) || port1 < 1 || port1 > 65535) {
    throw new Error(`Invalid gpTcpPort1: ${gpTcpPort1}`);
  }
  if (gpPort2Mode === "rpc" && (!Number.isInteger(port2) || port2 < 1 || port2 > 65535)) {
    throw new Error(`Invalid gpTcpPort2: ${gpTcpPort2}`);
  }
  if (gpPort2Mode === "rpc" && port1 === port2) {
    throw new Error(`gpTcpPort1 (${port1}) and gpTcpPort2 (${port2}) must be distinct`);
  }

  const externalRpc = !enableNode ? buildUpstreamProxyConfig(upstreamNodeUrl) : null;
  const hasRpcUpstream = enableNode || Boolean(externalRpc);

  const buildAuthGuard = (secret) => {
    if (!secret) return "";
    const escaped = escapeNginxString(secret);
    return `
        set $auth_ok 0;
        if ($http_x_api_key = "${escaped}") { set $auth_ok 1; }
        if ($http_authorization = "Bearer ${escaped}") { set $auth_ok 1; }
        if ($arg_api_key = "${escaped}") { set $auth_ok 1; }
        if ($request_method = OPTIONS) { set $auth_ok 1; }
        if ($auth_ok = 0) {
            return 401 '{"error":"unauthorized","message":"Valid X-API-Key, Bearer token, or api_key query param required"}';
        }
`;
  };

  const authGuardBlock = buildAuthGuard(rpcApiKey);
  const metricsAuthBlock = buildAuthGuard(metricsToken || rpcApiKey);

  const rateZoneConfig =
    rps > 0
      ? `    limit_req_zone $binary_remote_addr zone=midnight_api:10m rate=${Math.max(1, Math.floor(rps))}r/s;\n    limit_req_status 429;`
      : "";
  const connZoneConfig =
    maxConns > 0
      ? `    limit_conn_zone $binary_remote_addr zone=midnight_conn:10m;\n    limit_conn_status 429;`
      : "";

  const apiLimitDirectives = [
    rps > 0 ? `        limit_req zone=midnight_api burst=${Math.max(1, Math.floor(burst))} nodelay;` : "",
    maxConns > 0 ? `        limit_conn midnight_conn ${Math.max(1, Math.floor(maxConns))};` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const securityHeaders = `
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "DENY" always;
    add_header Referrer-Policy "no-referrer" always;
`;

  const corsHeaders = `
        add_header X-Content-Type-Options "nosniff" always;
        add_header X-Frame-Options "DENY" always;
        add_header Referrer-Policy "no-referrer" always;
        add_header Access-Control-Allow-Origin "${escapeNginxString(corsOrigin)}" always;
        add_header Access-Control-Allow-Methods "GET, POST, OPTIONS" always;
        add_header Access-Control-Allow-Headers "Content-Type, Authorization, X-API-Key" always;
        if ($request_method = OPTIONS) {
            return 204;
        }
`;

  const makeRpcProxy = (exactRoot = false) =>
    enableNode
      ? `
        proxy_pass ${exactRoot ? "http://midnight_node_rpc/" : "http://midnight_node_rpc"};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;`
      : externalRpc
      ? `
        proxy_pass ${exactRoot ? externalRpc.proxyTarget : externalRpc.proxyTarget.replace(/\/$/, "")};
        proxy_http_version 1.1;
        ${externalRpc.isTls ? "proxy_ssl_server_name on;" : ""}
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host ${externalRpc.hostHeader};
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;`
      : "";

  const rpcLocationBlock = hasRpcUpstream
    ? `
    location = /rpc {
${authGuardBlock}${apiLimitDirectives}${corsHeaders}${makeRpcProxy(true)}
    }

    location /rpc/ {
${authGuardBlock}${apiLimitDirectives}${corsHeaders}
        rewrite ^/rpc/(.*)$ /$1 break;${makeRpcProxy(false)}
    }
`
    : `
    location /rpc {
        default_type application/json;
        return 503 '{"error":"local_node_disabled","message":"Running in indexer-only mode without an upstream RPC URL"}';
    }
`;

  const port2ServerBlock =
    gpPort2Mode === "rpc" && hasRpcUpstream
      ? `
server {
    listen 0.0.0.0:${port2};
    server_name _;
${securityHeaders}
    error_page 429 = @rate_limited;
    location @rate_limited {
        default_type application/json;
        return 429 '{"error":"rate_limited","message":"Too many requests or concurrent connections"}';
    }

    location = /health {
        proxy_pass http://supervisor_status/health;
        proxy_http_version 1.1;
    }

    location / {
${authGuardBlock}${apiLimitDirectives}${corsHeaders}${makeRpcProxy(false)}
    }
}
`
      : "";

  return `worker_processes auto;
pid /tmp/nginx/nginx.pid;
error_log /contract/midnight/logs/nginx-error.log warn;

events {
    worker_connections 2048;
}

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    server_tokens off;

    access_log /contract/midnight/logs/nginx-access.log;
    client_body_temp_path /tmp/nginx/body;
    proxy_temp_path /tmp/nginx/proxy;
    fastcgi_temp_path /tmp/nginx/fastcgi;
    uwsgi_temp_path /tmp/nginx/uwsgi;
    scgi_temp_path /tmp/nginx/scgi;

    sendfile on;
    tcp_nopush on;
    tcp_nodelay on;
    keepalive_timeout 65;
    client_max_body_size ${maxBodySize};

    gzip on;
    gzip_min_length 512;
    gzip_types application/json application/graphql+json text/plain;

${rateZoneConfig}
${connZoneConfig}

    map $http_upgrade $connection_upgrade {
        default upgrade;
        ''      close;
    }

    upstream supervisor_status {
        server 127.0.0.1:${internalStatusPort};
    }

    upstream midnight_indexer_api {
        server 127.0.0.1:${internalIndexerPort};
    }

    upstream midnight_node_rpc {
        server 127.0.0.1:${internalRpcPort};
    }

    server {
        listen 0.0.0.0:${port1};
        server_name _;
${securityHeaders}
        error_page 429 = @rate_limited;
        location @rate_limited {
            default_type application/json;
            return 429 '{"error":"rate_limited","message":"Too many requests or concurrent connections"}';
        }

        location = / {
            proxy_pass http://supervisor_status/status;
            proxy_http_version 1.1;
        }

        location = /health {
            proxy_pass http://supervisor_status/health;
            proxy_http_version 1.1;
        }

        location = /status {
            proxy_pass http://supervisor_status/status;
            proxy_http_version 1.1;
        }

        location = /metrics {
${metricsAuthBlock}
            proxy_pass http://supervisor_status/metrics;
            proxy_http_version 1.1;
        }

        location = /live {
            proxy_pass http://midnight_indexer_api/live;
            proxy_http_version 1.1;
        }

        location = /ready {
            proxy_pass http://midnight_indexer_api/ready;
            proxy_http_version 1.1;
        }

        location /api/ {
${authGuardBlock}${apiLimitDirectives}${corsHeaders}
            proxy_pass http://midnight_indexer_api;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection $connection_upgrade;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_read_timeout 3600s;
            proxy_send_timeout 3600s;
            proxy_buffering off;
        }

        location = /graphql {
${authGuardBlock}${apiLimitDirectives}${corsHeaders}
            proxy_pass http://midnight_indexer_api/api/v4/graphql;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection $connection_upgrade;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_read_timeout 3600s;
            proxy_send_timeout 3600s;
            proxy_buffering off;
        }

        location = /graphql/ws {
${authGuardBlock}${apiLimitDirectives}${corsHeaders}
            proxy_pass http://midnight_indexer_api/api/v4/graphql/ws;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection $connection_upgrade;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_read_timeout 3600s;
            proxy_send_timeout 3600s;
            proxy_buffering off;
        }
${rpcLocationBlock}
    }
${port2ServerBlock}
}
`;
}
