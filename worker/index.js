const PRODUCT_TO_INT = { rpw: 0, sip: 1 };
const INT_TO_PRODUCT = { 0: "rpw", 1: "sip" };
const AWS_BUCKET_NAME = {
  sip: "speedshop-sip",
  rpw: "speedshop-rpw",
};

const PRESIGN_EXPIRES_SECONDS = 60 * 60 + 60; // 3660s (1 hr + 1 min)
const UNAUTH_BODY = "Your license key is incorrect.";

const encoder = new TextEncoder();

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return toHex(digest);
}

async function hmacSha256(keyData, message) {
  const rawKey = typeof keyData === "string" ? encoder.encode(keyData) : keyData;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
}

function awsUriEncode(str, encodeSlash = true) {
  return encodeURIComponent(str)
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%2F/g, encodeSlash ? "%2F" : "/");
}

function formatAmzDate(date) {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
  return iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

async function presignS3Get({ bucket, key, accessKeyId, secretAccessKey, region, now = new Date() }) {
  const host = `${bucket}.s3-accelerate.amazonaws.com`;
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const credential = `${accessKeyId}/${credentialScope}`;

  const queryParams = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", credential],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(PRESIGN_EXPIRES_SECONDS)],
    ["X-Amz-SignedHeaders", "host"],
  ];

  const canonicalQuery = queryParams
    .map(([k, v]) => `${awsUriEncode(k)}=${awsUriEncode(v)}`)
    .sort()
    .join("&");

  const canonicalUri = "/" + awsUriEncode(key, false);
  const canonicalHeaders = `host:${host}\n`;
  const canonicalRequest = [
    "GET",
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256("AWS4" + secretAccessKey, dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function parseBasicAuth(request) {
  const header = request.headers.get("Authorization");
  if (!header || !header.startsWith("Basic ")) return null;
  try {
    const decoded = atob(header.slice(6).trim());
    const idx = decoded.indexOf(":");
    if (idx === -1) return { username: decoded, password: "" };
    return { username: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
  } catch {
    return null;
  }
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

function unauthorizedResponse() {
  return new Response(UNAUTH_BODY, {
    status: 401,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function isAdmin(request, env) {
  const auth = parseBasicAuth(request);
  if (!auth || !env.ADMIN_API_KEY) return false;
  return constantTimeEqual(auth.username, env.ADMIN_API_KEY);
}

async function parseParams(request, url) {
  const params = {};
  for (const [k, v] of url.searchParams.entries()) {
    params[k] = v;
  }

  if (request.method === "GET" || request.method === "HEAD") {
    return params;
  }

  const contentType = (request.headers.get("Content-Type") || "").toLowerCase();
  const rawBody = await request.text();
  if (!rawBody) return params;

  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(rawBody);
      if (parsed && typeof parsed === "object") {
        Object.assign(params, parsed);
      }
    } catch {
      // ignore malformed JSON
    }
  } else if (contentType.includes("application/x-www-form-urlencoded")) {
    for (const [k, v] of new URLSearchParams(rawBody).entries()) {
      params[k] = v;
    }
  }
  return params;
}

function resolveProductInt(value) {
  if (value === undefined || value === null || value === "") return 0;
  if (typeof value === "number" && (value === 0 || value === 1)) return value;
  const key = String(value);
  if (Object.hasOwn(PRODUCT_TO_INT, key)) return PRODUCT_TO_INT[key];
  if (key === "0") return 0;
  if (key === "1") return 1;
  return null;
}

async function handleGetContents(request, env, url) {
  let productName = url.searchParams.get("product") || "rpw";
  const auth = parseBasicAuth(request);
  let license = null;

  if (auth && auth.username) {
    license = await env.DB.prepare(
      "SELECT id, key, product FROM license_keys WHERE key = ? LIMIT 1"
    )
      .bind(auth.username)
      .first();
    if (license) {
      productName = INT_TO_PRODUCT[license.product] ?? "rpw";
    }
  }

  const productInt = resolveProductInt(productName);
  const rows =
    productInt === null
      ? []
      : (
          await env.DB.prepare(
            "SELECT id, title, position, created_at, updated_at, s3_key, style, indent, product FROM contents WHERE product = ? ORDER BY position ASC"
          )
            .bind(productInt)
            .all()
        ).results;

  const region = env.AWS_REGION || "us-east-1";
  const now = new Date();

  const serialized = await Promise.all(
    rows.map(async (row) => {
      const rowProduct = INT_TO_PRODUCT[row.product] ?? "rpw";
      const obj = {
        id: row.id,
        title: row.title,
        position: row.position,
        created_at: row.created_at,
        updated_at: row.updated_at,
        s3_key: row.s3_key,
        style: row.style,
        indent: row.indent,
        product: rowProduct,
      };
      if (license) {
        obj.url = row.s3_key
          ? await presignS3Get({
              bucket: AWS_BUCKET_NAME[rowProduct],
              key: row.s3_key,
              accessKeyId: env.AWS_ACCESS_KEY_ID,
              secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
              region,
              now,
            })
          : null;
      }
      return obj;
    })
  );

  return new Response(JSON.stringify(serialized), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

async function handleGetLicense(request, env) {
  const auth = parseBasicAuth(request);
  if (!auth || !auth.username) return unauthorizedResponse();

  const row = await env.DB.prepare("SELECT 1 FROM license_keys WHERE key = ? LIMIT 1")
    .bind(auth.username)
    .first();

  if (!row) return unauthorizedResponse();
  return new Response(null, { status: 200 });
}

async function handlePostLicense(request, env, url) {
  if (!isAdmin(request, env)) return unauthorizedResponse();
  const params = await parseParams(request, url);
  const now = new Date().toISOString();

  await env.DB.prepare(
    "INSERT INTO license_keys (key, email, email_changed, product, created_at, updated_at) VALUES (?, NULL, 0, 0, ?, ?)"
  )
    .bind(params.key, now, now)
    .run();

  return new Response(null, { status: 200 });
}

async function handleUpdateLicense(request, env, url) {
  const params = await parseParams(request, url);
  const key = params.key;
  const rawEmail = params.email;

  const existing = await env.DB.prepare(
    "SELECT id, email, email_changed FROM license_keys WHERE key = ? LIMIT 1"
  )
    .bind(key)
    .first();

  if (!existing) {
    return new Response(null, { status: 404 });
  }

  const normalizedEmail = String(rawEmail).toLowerCase();
  if (existing.email === normalizedEmail || Boolean(existing.email_changed)) {
    return new Response(null, { status: 403 });
  }

  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    "UPDATE license_keys SET email_changed = 1, email = ?, updated_at = ? WHERE id = ? AND email_changed = 0 AND (email IS NULL OR email != ?)"
  )
    .bind(normalizedEmail, now, existing.id, normalizedEmail)
    .run();

  if ((result.meta?.changes ?? 0) === 0) {
    return new Response(null, { status: 403 });
  }

  if (env.ZAPIER_HOOK_URL) {
    await fetch(env.ZAPIER_HOOK_URL, {
      method: "POST",
      body: JSON.stringify({ email: rawEmail }),
    });
  }

  return new Response(null, { status: 200 });
}

async function handleDeleteLicense(request, env, url) {
  if (!isAdmin(request, env)) return unauthorizedResponse();
  const params = await parseParams(request, url);

  await env.DB.prepare("DELETE FROM license_keys WHERE key = ?")
    .bind(params.key)
    .run();

  return new Response(null, { status: 200 });
}

async function handleGumroadHook(request, env, url) {
  if (!isAdmin(request, env)) return unauthorizedResponse();
  const params = await parseParams(request, url);
  const now = new Date().toISOString();
  const productInt = resolveProductInt(params.product);

  await env.DB.prepare(
    "INSERT INTO license_keys (email, product, key, email_changed, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)"
  )
    .bind(String(params.email).toLowerCase(), productInt ?? 0, params.key, now, now)
    .run();

  return new Response(null, { status: 204 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\.json$/, "");
    const method = request.method.toUpperCase();

    if (pathname === "/contents" && method === "GET") {
      return handleGetContents(request, env, url);
    }

    if (pathname === "/license") {
      if (method === "GET") return handleGetLicense(request, env);
      if (method === "POST") return handlePostLicense(request, env, url);
      if (method === "PUT" || method === "PATCH") return handleUpdateLicense(request, env, url);
      if (method === "DELETE") return handleDeleteLicense(request, env, url);
    }

    if (pathname === "/gumroad-hook" && method === "POST") {
      return handleGumroadHook(request, env, url);
    }

    return new Response(null, { status: 404 });
  },
};
