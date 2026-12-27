const ALLOWED_HOSTS = new Set([
  "aos.gr",
  "www.aos.gr",
  "eosathinon.gr",
  "www.eosathinon.gr",
  "eosacharnon.xmiddleware.com",
  "eosh.gr",
  "www.eosh.gr",
  "eposfilis.gr",
  "www.eposfilis.gr",
  "poa.gr",
  "www.poa.gr",
  "foni.org.gr",
  "www.foni.org.gr",
  "fop.gr",
  "www.fop.gr",
]);

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function verifyBearerToken(authHeader, expectedSecret) {
  if (!authHeader || !authHeader.startsWith("Bearer ") || !expectedSecret) {
    return false;
  }
  const provided = authHeader.slice(7).trim();
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expectedSecret)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

export default {
  async fetch(request, env) {
    const reqUrl = new URL(request.url);

    if (request.method === "GET" && reqUrl.pathname === "/health") {
      return Response.json({ ok: true, service: "mount-athens-fetch-relay" });
    }

    if (request.method !== "GET" || reqUrl.pathname !== "/fetch") {
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    const authorized = await verifyBearerToken(
      request.headers.get("Authorization"),
      env.RELAY_AUTH_TOKEN
    );
    if (!authorized) {
      console.error(JSON.stringify({ message: "unauthorized_request", path: reqUrl.pathname }));
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rawTarget = reqUrl.searchParams.get("url");
    if (!rawTarget) {
      return Response.json({ error: "Missing url query parameter" }, { status: 400 });
    }

    let targetUrl;
    try {
      targetUrl = new URL(rawTarget);
    } catch {
      return Response.json({ error: "Invalid url parameter" }, { status: 400 });
    }

    if (
      targetUrl.protocol !== "https:" ||
      targetUrl.username ||
      targetUrl.password ||
      targetUrl.port ||
      !ALLOWED_HOSTS.has(targetUrl.hostname.toLowerCase())
    ) {
      console.error(
        JSON.stringify({
          message: "blocked_disallowed_target",
          targetHost: targetUrl.hostname,
          protocol: targetUrl.protocol,
        })
      );
      return Response.json({ error: "Target host not allowlisted" }, { status: 403 });
    }

    const startedAt = Date.now();
    try {
      const upstream = await fetch(targetUrl.toString(), {
        method: "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(20000),
        headers: {
          "User-Agent": USER_AGENT,
          "Accept":
            "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8",
          "Accept-Language": "el-GR,el;q=0.9,en-US;q=0.8,en;q=0.7",
        },
      });

      const durationMs = Date.now() - startedAt;
      console.log(
        JSON.stringify({
          message: "relay_fetch_completed",
          targetHost: targetUrl.hostname,
          targetPath: targetUrl.pathname,
          upstreamStatus: upstream.status,
          durationMs,
        })
      );

      const respHeaders = new Headers();
      const ct = upstream.headers.get("content-type");
      if (ct) respHeaders.set("content-type", ct);
      respHeaders.set("cache-control", "no-store");
      respHeaders.set("x-relay-upstream-status", String(upstream.status));

      return new Response(upstream.body, {
        status: upstream.status,
        headers: respHeaders,
      });
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          message: "relay_fetch_failed",
          targetHost: targetUrl.hostname,
          targetPath: targetUrl.pathname,
          error: message,
          durationMs,
        })
      );
      return Response.json({ error: "Upstream fetch failed", detail: message }, { status: 502 });
    }
  },
};
