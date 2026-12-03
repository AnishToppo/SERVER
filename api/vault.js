const crypto = require("crypto");

const STATE_KEY = "anish_site_state_v1";
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

function getRedisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "";
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";
  return url && token ? { url: url.replace(/\/+$/, ""), token } : null;
}

async function redisCmd(commandArray) {
  const cfg = getRedisConfig();
  if (!cfg) return null;
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(commandArray)
  });
  if (!res.ok) throw new Error(`Storage error (${res.status})`);
  const data = await res.json();
  return data.result ?? null;
}

function getSecret() {
  return process.env.ADMIN_SECRET || process.env.ADMIN_PASS || "";
}

function signToken(exp) {
  const secret = getSecret();
  const payload = String(exp);
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  const secret = getSecret();
  if (!secret || !token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  const expected = crypto.createHmac("sha256", secret).update(expStr).digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  header.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  });
  return out;
}

function safeEqualText(a, b) {
  const ha = crypto.createHash("sha256").update(String(a || "")).digest();
  const hb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function setSessionCookie(res, token) {
  const isHttps = process.env.VERCEL === "1" || process.env.NODE_ENV === "production";
  const parts = [
    `_at_sess=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (isHttps) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", "_at_sess=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 512000) req.destroy(); });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
    req.on("error", () => resolve({}));
  });
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const hasPass = Boolean(process.env.ADMIN_PASS);
  const hasStorage = Boolean(getRedisConfig());

  try {
    if (req.method === "GET") {
      const cookies = parseCookies(req);
      const authed = verifyToken(cookies._at_sess);
      let saved = null;
      if (hasStorage) {
        const raw = await redisCmd(["GET", STATE_KEY]);
        if (raw) {
          try { saved = typeof raw === "string" ? JSON.parse(raw) : raw; } catch {}
        }
      }
      return res.status(200).json({
        ok: true,
        authed,
        configured: hasPass,
        storageReady: hasStorage,
        state: saved
      });
    }

    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const action = body.action;

      if (action === "login") {
        if (!hasPass) {
          return res.status(503).json({ ok: false, error: "ADMIN_PASS not configured on server." });
        }
        if (!safeEqualText(body.pass, process.env.ADMIN_PASS)) {
          return res.status(401).json({ ok: false, error: "Verification failed." });
        }
        const token = signToken(Date.now() + SESSION_TTL_MS);
        setSessionCookie(res, token);
        return res.status(200).json({ ok: true, authed: true, storageReady: hasStorage });
      }

      if (action === "logout") {
        clearSessionCookie(res);
        return res.status(200).json({ ok: true, authed: false });
      }

      if (action === "save") {
        const cookies = parseCookies(req);
        if (!verifyToken(cookies._at_sess)) {
          return res.status(401).json({ ok: false, error: "Unauthorized." });
        }
        if (!body.state || typeof body.state !== "object") {
          return res.status(400).json({ ok: false, error: "Invalid payload." });
        }
        if (!hasStorage) {
          return res.status(503).json({
            ok: false,
            error: "No Redis storage connected yet. Add Upstash Redis in Vercel Storage."
          });
        }
        await redisCmd(["SET", STATE_KEY, JSON.stringify(body.state)]);
        return res.status(200).json({ ok: true });
      }

      if (action === "reset") {
        const cookies = parseCookies(req);
        if (!verifyToken(cookies._at_sess)) {
          return res.status(401).json({ ok: false, error: "Unauthorized." });
        }
        if (hasStorage) await redisCmd(["DEL", STATE_KEY]);
        return res.status(200).json({ ok: true });
      }

      return res.status(400).json({ ok: false, error: "Unknown action." });
    }

    return res.status(405).json({ ok: false, error: "Method not allowed." });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error." });
  }
};
