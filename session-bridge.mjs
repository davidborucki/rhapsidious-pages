// A fixed-origin, same-origin-only bridge for the existing bearer API.
// The browser receives an access token and a non-secret session identifier only.
const api = "https://dev-backend-withered-thunder-4589.fly.dev/auth/";
const cookie = "__Host-voxxly";
const attrs = "; Path=/; Secure; HttpOnly; SameSite=Strict";
const hosts = new Set(["voxxly.ai", "www.voxxly.ai", "upload.rhapsidious.com", "rhapsidious-pages.pages.dev"]);
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;

function reply(status, body, value) {
  const headers = new Headers({
    "Cache-Control": "private, no-store", "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'"
  });
  if (value !== undefined) headers.set("Set-Cookie", cookie + "=" + value + attrs);
  return new Response(JSON.stringify(body), { status, headers });
}

export async function handleSession(request, action, send = fetch) {
  const url = new URL(request.url);
  const h = request.headers;
  if (action === "status" && request.method === "GET") return reply(200, {cookieSessions:true});
  if (!["login", "migrate", "refresh", "logout"].includes(action)) return reply(404, {});
  if (request.method !== "POST") return reply(405, {});
  if (url.protocol !== "https:" || !hosts.has(url.hostname) || url.port ||
      h.get("Origin") !== url.origin || h.get("X-Voxxly-Session") !== "1" ||
      (h.has("Sec-Fetch-Site") && h.get("Sec-Fetch-Site") !== "same-origin") ||
      h.get("Content-Type")?.split(";")[0].trim() !== "application/json") return reply(403, {});
  if (Number(h.get("Content-Length")) > 4096) return reply(413, {});
  let body;
  try {
    const reader = request.body.getReader();
    let text = "", size = 0;
    const decoder = new TextDecoder();
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) { void reader.cancel(); return reply(413, {}); }
      text += decoder.decode(value, {stream:true});
    }
    body = JSON.parse(text + decoder.decode());
    if (!body || typeof body !== "object") return reply(400, {});
  } catch { return reply(400, {}); }

  const expired = "; Max-Age=0";
  let id, payload;
  if (action === "migrate") {
    if (typeof body.refreshToken !== "string" || !tokenPattern.test(body.refreshToken)) return reply(401, {});
    id = crypto.randomUUID();
    payload = {refreshToken:body.refreshToken, deviceId:body.deviceId};
    action = "refresh";
  } else if (action === "login") {
    if (typeof body.login !== "string" || typeof body.password !== "string") return reply(400, {});
    id = crypto.randomUUID();
    payload = { login: body.login, password: body.password, deviceId: body.deviceId };
  } else {
    const entry = (h.get("Cookie") || "").split(/;\s*/).find(v => v.startsWith(cookie + "="));
    if (!entry) return reply(action === "logout" ? 200 : 401, {});
    const [bound, token, extra] = entry.slice(cookie.length + 1).split(".");
    if (!/^[a-f0-9-]{36}$/.test(bound) || bound !== body.sessionId || !token || !tokenPattern.test(token) || extra !== undefined) {
      return reply(401, {});
    }
    id = bound;
    payload = action === "logout" ? {refreshToken:token} : {refreshToken:token, deviceId:body.deviceId};
  }

  try {
    const result = await send(api + action, {
      method:"POST", redirect:"manual", signal:AbortSignal.timeout(action === "logout" ? 4500 : 15000),
      headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload)
    });
    if (action === "logout") return reply(result.ok ? 200 : 502, {}, expired);
    if (!result.ok) {
      return reply([400,401,403,429].includes(result.status) ? result.status : 502, {},
        action === "refresh" && result.status === 401 ? expired : undefined);
    }
    const {accessToken, refreshToken, accessExpiresInSec, refreshExpiresInSec} = await result.json();
    if (typeof accessToken !== "string" || !accessToken || typeof refreshToken !== "string" ||
        !tokenPattern.test(refreshToken) || !Number.isSafeInteger(refreshExpiresInSec) || refreshExpiresInSec < 1) {
      return reply(502, {});
    }
    const age = Math.min(90 * 86400, refreshExpiresInSec);
    return reply(200, {accessToken, accessExpiresInSec, sessionId:id}, id + "." + refreshToken + "; Max-Age=" + age);
  } catch {
    return reply(502, {}, action === "logout" ? expired : undefined);
  }
}
