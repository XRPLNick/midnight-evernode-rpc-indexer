/**
 * Cloudflare Worker: Multi-Host HA Edge Failover Gateway for Midnight RPC + Indexer on Evernode.
 *
 * Features:
 *   - Ordered multi-origin HTTP & WebSocket failover across independent Evernode hosts
 *   - Streaming response pass-through (never buffers unbounded upstream responses)
 *   - Constant-time edge API key authentication (`EDGE_API_KEY` via `wrangler secret put`)
 *   - Parallel `/edge-health` cluster aggregator across all configured Evernode replicas
 *   - Structured JSON observability logs & zero module-level mutable request state
 */

const MAX_REPLAYABLE_BODY_BYTES = 1024 * 1024; // 1 MiB (matches midnight-indexer request_body_limit)
const RETRYABLE_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524]);

export function parseOrigins(rawOrigins) {
  return String(rawOrigins || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter((s) => /^https?:\/\//i.test(s));
}

export function isRetryableStatus(status) {
  return RETRYABLE_STATUSES.has(Number(status));
}

/**
 * Constant-time SHA-256 + timingSafeEqual check (prevents secret length & timing side channels).
 */
export async function verifyEdgeApiKey(provided, expected) {
  if (!expected) return true;
  if (!provided) return false;
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(provided))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(expected))),
  ]);
  const a = new Uint8Array(providedHash);
  const b = new Uint8Array(expectedHash);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  // Fallback constant-time comparison for Node.js unit tests without subtle.timingSafeEqual
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function extractRequestApiKey(request, url) {
  const headerKey = request.headers.get("X-API-Key");
  if (headerKey) return headerKey.trim();
  const auth = request.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return (url.searchParams.get("api_key") || "").trim();
}

function buildForwardHeaders(request, targetHost) {
  const headers = new Headers(request.headers);
  headers.set("Host", targetHost);
  headers.delete("cf-connecting-ip");
  headers.delete("cf-ray");
  return headers;
}

async function handleEdgeHealth(origins, healthPath, timeoutMs) {
  const checks = await Promise.all(
    origins.map(async (origin) => {
      const started = Date.now();
      try {
        const res = await fetch(`${origin}${healthPath}`, {
          method: "GET",
          signal: AbortSignal.timeout(Math.min(timeoutMs, 5000)),
        });
        const latencyMs = Date.now() - started;
        let payload = null;
        try {
          payload = await res.json();
        } catch {
          // non-JSON health body
        }
        return {
          origin,
          healthy: res.ok,
          status: res.status,
          latencyMs,
          indexedHeight: payload?.indexedHeight ?? null,
          indexerReady: payload?.indexerReady ?? null,
          diskUsedPct: payload?.diskUsedPct ?? null,
        };
      } catch (err) {
        return {
          origin,
          healthy: false,
          status: 0,
          latencyMs: Date.now() - started,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })
  );

  const healthyCount = checks.filter((c) => c.healthy).length;
  return Response.json(
    {
      service: "midnight-evernode-edge-failover",
      healthy: healthyCount > 0,
      healthyOrigins: healthyCount,
      totalOrigins: origins.length,
      origins: checks,
    },
    {
      status: healthyCount > 0 ? 200 : 503,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    }
  );
}

export default {
  async fetch(request, env, _ctx) {
    try {
      const url = new URL(request.url);
      const origins = parseOrigins(env?.UPSTREAM_ORIGINS);
      const healthPath = String(env?.HEALTH_PATH || "/health");
      const timeoutMs = Math.max(2000, Number(env?.UPSTREAM_TIMEOUT_MS || 12000));

      if (origins.length === 0) {
        console.error(JSON.stringify({ message: "misconfigured_origins", path: url.pathname }));
        return Response.json(
          { error: "misconfigured", message: "UPSTREAM_ORIGINS variable must list at least one Evernode URL" },
          { status: 500 }
        );
      }

      if (url.pathname === "/edge-health") {
        return await handleEdgeHealth(origins, healthPath, timeoutMs);
      }

      // Optional constant-time edge auth for non-health routes
      const isPublicProbe = url.pathname === "/health" || url.pathname === "/status" || request.method === "OPTIONS";
      if (env?.EDGE_API_KEY && !isPublicProbe) {
        const providedKey = extractRequestApiKey(request, url);
        const ok = await verifyEdgeApiKey(providedKey, env.EDGE_API_KEY);
        if (!ok) {
          return Response.json(
            { error: "unauthorized", message: "Valid X-API-Key, Bearer token, or api_key query param required" },
            { status: 401 }
          );
        }
      }

      const isWebSocket = (request.headers.get("Upgrade") || "").toLowerCase() === "websocket";
      const hasBody = !["GET", "HEAD"].includes(request.method.toUpperCase()) && !isWebSocket;
      const hasContentLength = request.headers.has("Content-Length");
      const contentLength = hasContentLength ? Number(request.headers.get("Content-Length")) : NaN;

      // Only buffer bounded small GraphQL/JSON-RPC POST payloads when multiple failover origins exist.
      // Single-origin, chunked, or >1MiB payloads stream zero-copy via request.body.
      let replayableBody = null;
      if (hasBody && origins.length > 1 && Number.isFinite(contentLength) && contentLength >= 0 && contentLength <= MAX_REPLAYABLE_BODY_BYTES) {
        replayableBody = await request.arrayBuffer();
      }

      let lastError = null;
      let lastResponse = null;

      for (let i = 0; i < origins.length; i++) {
        const origin = origins[i];
        const target = new URL(`${url.pathname}${url.search}`, origin);
        const headers = buildForwardHeaders(request, target.host);

        try {
          if (isWebSocket) {
            const wsRes = await fetch(target.toString(), {
              method: "GET",
              headers,
            });
            if (wsRes.status === 101) {
              console.log(
                JSON.stringify({
                  message: "ws_connected",
                  origin,
                  attempt: i + 1,
                  path: url.pathname,
                })
              );
              return wsRes;
            }
            if (!isRetryableStatus(wsRes.status) || i === origins.length - 1) {
              return wsRes;
            }
            lastResponse = wsRes;
            continue;
          }

          const upstreamRes = await fetch(target.toString(), {
            method: request.method,
            headers,
            body: hasBody ? (replayableBody ?? request.body) : undefined,
            redirect: "manual",
            signal: AbortSignal.timeout(timeoutMs),
          });

          if (isRetryableStatus(upstreamRes.status) && i < origins.length - 1 && (!hasBody || replayableBody !== null)) {
            console.warn(
              JSON.stringify({
                message: "upstream_retryable_status",
                origin,
                status: upstreamRes.status,
                attempt: i + 1,
                path: url.pathname,
              })
            );
            // Cancel unused response body before failing over
            await upstreamRes.body?.cancel();
            lastResponse = upstreamRes;
            continue;
          }

          // Stream upstream response body directly without buffering
          const outHeaders = new Headers(upstreamRes.headers);
          outHeaders.set("X-Midnight-Origin", target.host);
          outHeaders.set("X-Midnight-Failover-Attempt", String(i + 1));

          console.log(
            JSON.stringify({
              message: "proxy_ok",
              origin,
              status: upstreamRes.status,
              attempt: i + 1,
              method: request.method,
              path: url.pathname,
            })
          );

          return new Response(upstreamRes.body, {
            status: upstreamRes.status,
            statusText: upstreamRes.statusText,
            headers: outHeaders,
          });
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          console.error(
            JSON.stringify({
              message: "upstream_fetch_failed",
              origin,
              attempt: i + 1,
              error: lastError,
              path: url.pathname,
            })
          );
          if (hasBody && replayableBody === null) {
            break; // Streamed request body cannot be replayed
          }
        }
      }

      if (lastResponse) {
        return new Response(lastResponse.body, {
          status: lastResponse.status,
          statusText: lastResponse.statusText,
          headers: lastResponse.headers,
        });
      }

      return Response.json(
        {
          error: "all_upstreams_unavailable",
          message: "All configured Midnight Evernode origins failed to respond",
          lastError,
        },
        { status: 502 }
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(JSON.stringify({ message: "unhandled_worker_error", error: message }));
      return Response.json({ error: "internal_error", message: "Edge failover gateway error" }, { status: 500 });
    }
  },
};
