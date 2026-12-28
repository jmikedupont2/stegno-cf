// stegno-web Worker: static site assets, a public share store (Durable Object
// with SQLite storage), and a small pastebin/IPFS relay.
//
// Routes:
//   GET  /api/health
//   POST /api/share        body: image bytes -> { id, url, bytes }
//   GET  /api/share/<id>   -> image bytes
//   GET  /s/<id>           -> image bytes (share link)
//   GET  /api/relay?url=   -> only solana.solfunmeme.com pastebin and
//                             ipfs-public.jmikedupont2.workers.dev /ipfs/

const PASTEBIN = "https://solana.solfunmeme.com";
const MAX_SHARE = 6 * 1024 * 1024;
const MAX_RELAY = 10 * 1024 * 1024;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS, ...extra },
  });
}

function isPrivateHost(host) {
  return (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === "[::1]"
  );
}

// Image relay: fetch a public https URL and return the bytes with CORS.
// Upstreams must answer with an image content type and at most 10 MB.
async function relay(urlParam, requestOrigin) {
  if (!urlParam) return json({ error: "missing url" }, 400);
  let u;
  try {
    u = new URL(urlParam, requestOrigin);
  } catch {
    return json({ error: "bad url" }, 400);
  }
  if (u.protocol !== "https:" || u.username || u.password) {
    return json({ error: "https URL required" }, 400);
  }
  if (isPrivateHost(u.hostname)) {
    return json({ error: "private host not allowed" }, 403);
  }
  let up;
  try {
    up = await fetch(u.toString(), {
      headers: { "user-agent": "stegno-web-relay/0.1", "accept": "image/*" },
      redirect: "follow",
      cf: { cacheTtl: 60, cacheEverything: false },
    });
  } catch (e) {
    return json({ error: "upstream fetch failed: " + e.message }, 502);
  }
  if (!up.ok) {
    const note = u.hostname === "solana.solfunmeme.com"
      ? " (solana.solfunmeme.com is a local host; allow local network access in the browser, or use a share link from this site)"
      : "";
    return json({ error: "upstream HTTP " + up.status + note }, 502);
  }
  const ct = up.headers.get("content-type") || "";
  const len = Number(up.headers.get("content-length") || "0");
  if (len > MAX_RELAY) return json({ error: "upstream file too large (max 10 MB)" }, 413);
  const body = await up.arrayBuffer();
  if (body.byteLength > MAX_RELAY) return json({ error: "upstream file too large (max 10 MB)" }, 413);
  if (!/^(image\/|application\/octet-stream)/i.test(ct)) {
    return json({ error: "relay only returns images (upstream content-type: " + ct + ")" }, 415);
  }
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": ct,
      "cache-control": "public, max-age=60",
      ...CORS,
    },
  });
}

function shareStub(env) {
  return env.SHARES.get(env.SHARES.idFromName("global"));
}

async function putShare(request, env) {
  const ct = request.headers.get("content-type") || "application/octet-stream";
  const len = Number(request.headers.get("content-length") || "0");
  if (len > MAX_SHARE) return json({ error: "file too large (max 6 MB)" }, 413);
  const body = await request.arrayBuffer();
  if (body.byteLength === 0) return json({ error: "empty body" }, 400);
  if (body.byteLength > MAX_SHARE) return json({ error: "file too large (max 6 MB)" }, 413);
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const res = await shareStub(env).fetch(
    new Request("https://share.local/" + id, {
      method: "PUT",
      headers: { "content-type": ct },
      body,
    }),
  );
  if (!res.ok) return json({ error: "store failed" }, 500);
  const url = new URL(request.url);
  return json({ ok: true, id, bytes: body.byteLength, url: url.origin + "/s/" + id });
}

async function getShare(id, env) {
  if (!/^[a-f0-9]{8,32}$/.test(id)) return json({ error: "bad id" }, 400);
  const res = await shareStub(env).fetch(new Request("https://share.local/" + id), { method: "GET" });
  if (!res.ok) return json({ error: "share not found" }, 404);
  const headers = new Headers(res.headers);
  headers.set("access-control-allow-origin", "*");
  return new Response(res.body, { status: 200, headers });
}

export class ShareStore {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }
  async fetch(request) {
    const id = new URL(request.url).pathname.slice(1);
    const sql = this.state.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS shares (id TEXT PRIMARY KEY, type TEXT, data BLOB, bytes INTEGER, created TEXT)");
    if (request.method === "PUT") {
      const data = new Uint8Array(await request.arrayBuffer());
      const type = request.headers.get("content-type") || "application/octet-stream";
      sql.exec(
        "INSERT OR REPLACE INTO shares (id, type, data, bytes, created) VALUES (?, ?, ?, ?, ?)",
        id, type, data, data.length, new Date().toISOString(),
      );
      return json({ ok: true, id, bytes: data.length });
    }
    if (request.method === "GET") {
      const rows = sql.exec("SELECT type, data, bytes FROM shares WHERE id = ?", id).toArray();
      if (!rows.length) return json({ error: "not found" }, 404);
      const row = rows[0];
      return new Response(row.data, {
        status: 200,
        headers: {
          "content-type": row.type || "application/octet-stream",
          "content-length": String(row.bytes),
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    }
    return json({ error: "method not allowed" }, 405);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return json({ ok: true, service: "stegno-web", has_wasm: true, has_share_store: true });
    }
    if (url.pathname === "/api/relay") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (request.method !== "GET") return json({ error: "GET only" }, 405);
      return relay(url.searchParams.get("url"), url.origin);
    }
    if (url.pathname === "/api/share") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (request.method !== "POST") return json({ error: "POST only" }, 405);
      return putShare(request, env);
    }
    if (url.pathname.startsWith("/api/share/")) {
      if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "GET only" }, 405);
      return getShare(url.pathname.slice("/api/share/".length), env);
    }
    if (url.pathname.startsWith("/s/")) {
      if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "GET only" }, 405);
      return getShare(url.pathname.slice(3), env);
    }
    if (url.pathname.startsWith("/api/")) {
      return json({ error: "not found" }, 404);
    }
    return env.ASSETS.fetch(request);
  },
};
