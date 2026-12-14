/**
 * Generates Nginx reverse-proxy configuration dynamically for Evernode's
 * assigned General Purpose TCP ports (gp_tcp_port_1 & gp_tcp_port_2).
 *
 * Routing layout:
 *   gp_tcp_port_1 (Unified Public Gateway):
 *     - GET  /health               -> Aggregated JSON health (200 healthy, 503 starting/degraded)
 *     - GET  /status               -> Detailed Midnight Node + Indexer telemetry JSON
 *     - GET  /live                 -> Midnight Indexer /live
 *     - GET  /ready                -> Midnight Indexer /ready (200 only when caught up)
 *     - ALL  /api/v4/graphql*      -> Midnight Indexer GraphQL HTTP & WebSocket (127.0.0.1:8088)
 *     - ALL  /api/v3/graphql*      -> Midnight Indexer GraphQL alias (127.0.0.1:8088)
 *     - ALL  /graphql*             -> Convenience alias -> /api/v4/graphql
 *     - ALL  /rpc                  -> Midnight Node JSON-RPC HTTP & WebSocket (127.0.0.1:9944 or upstream)
 *
 *   gp_tcp_port_2:
 *     - When gp_port2_mode === "rpc": Direct Midnight JSON-RPC HTTP/WS proxy on `/`
 *       (useful for wallets/SDKs expecting `ws://<host>:<port>` without a path prefix).
 *     - When gp_port2_mode === "p2p": Left unbound by Nginx so `midnight-node` binds
 *       libp2p directly on `gp_tcp_port_2` for inbound peer connectivity.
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

export function generateNginxConfig({
  gpTcpPort1,
  gpTcpPort2,
  gpPort2Mode = "rpc",
  internalStatusPort = 18080,
  internalIndexerPort = 8088,
  internalRpcPort = 9944,
  enableNode = true,
  upstreamNodeUrl = "",
  rpcApiKey = "",
  corsOrigin = "*",
  maxBodySize = "2m",
}) {
  const port1 = Number(gpTcpPort1);
  const port2 = Number(gpTcpPort2);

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

  // Optional API-key enforcement via header `X-API-Key` or query `?api_key=`
  const escapedKey = rpcApiKey.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const authGuardBlock = rpcApiKey
    ? `
        set $auth_ok 0;
        if ($http_x_api_key = "${escapedKey}") { set $auth_ok 1; }
        if ($arg_api_key = "${escapedKey}") { set $auth_ok 1; }
        if ($request_method = OPTIONS) { set $auth_ok 1; }
        if ($auth_ok = 0) {
            return 401 '{"error":"unauthorized","message":"Valid X-API-Key header or api_key query param required"}';
        }
`
    : "";

  const corsHeaders = `
        add_header Access-Control-Allow-Origin "${corsOrigin}" always;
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
${authGuardBlock}${corsHeaders}${makeRpcProxy(true)}
    }

    location /rpc/ {
${authGuardBlock}${corsHeaders}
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

    location = /health {
        proxy_pass http://supervisor_status/health;
        proxy_http_version 1.1;
    }

    location / {
${authGuardBlock}${corsHeaders}${makeRpcProxy(false)}
    }
}
`
      : "";

  return `worker_processes auto;
pid /tmp/nginx/nginx.pid;
error_log /contract/midnight/logs/nginx-error.log warn;

events {
    worker_connections 1024;
}

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;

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

        location = /live {
            proxy_pass http://midnight_indexer_api/live;
            proxy_http_version 1.1;
        }

        location = /ready {
            proxy_pass http://midnight_indexer_api/ready;
            proxy_http_version 1.1;
        }

        location /api/ {
${authGuardBlock}${corsHeaders}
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
${authGuardBlock}${corsHeaders}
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
${authGuardBlock}${corsHeaders}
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
