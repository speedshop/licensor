import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

const TARGET_URL = process.env.TARGET_URL;
const ZAPIER_MOCK_URL = process.env.ZAPIER_MOCK_URL;
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || "test-admin-secret";
const AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID || "AKIAIOSFODNN7EXAMPLE";
const AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY || "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const AWS_REGION = process.env.AWS_REGION || "us-east-1";

assert.ok(TARGET_URL, "TARGET_URL env var is required");
assert.ok(ZAPIER_MOCK_URL, "ZAPIER_MOCK_URL env var is required");

function basicAuth(username, password = "") {
  return "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
}

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function awsUriEncode(str, encodeSlash = true) {
  return encodeURIComponent(str)
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%2F/g, encodeSlash ? "%2F" : "/");
}

/**
 * Independently verifies an AWS SigV4 presigned GET URL using the shared test
 * credentials. If this passes, AWS S3 will accept the URL identically.
 */
function assertValidSigV4PresignedUrl(rawUrl, { expectedBucket, expectedKey }) {
  const parsed = new URL(rawUrl);
  assert.equal(parsed.protocol, "https:");
  assert.equal(parsed.host, `${expectedBucket}.s3-accelerate.amazonaws.com`);
  assert.equal(decodeURIComponent(parsed.pathname.slice(1)), expectedKey);

  const params = parsed.searchParams;
  assert.equal(params.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.equal(params.get("X-Amz-Expires"), "3660");
  assert.equal(params.get("X-Amz-SignedHeaders"), "host");

  const amzDate = params.get("X-Amz-Date");
  assert.match(amzDate, /^\d{8}T\d{6}Z$/);
  const dateStamp = amzDate.slice(0, 8);

  const credential = params.get("X-Amz-Credential");
  const expectedScope = `${dateStamp}/${AWS_REGION}/s3/aws4_request`;
  assert.equal(credential, `${AWS_ACCESS_KEY_ID}/${expectedScope}`);

  const providedSig = params.get("X-Amz-Signature");
  assert.match(providedSig, /^[0-9a-f]{64}$/);

  // Recompute canonical query string excluding X-Amz-Signature
  const queryEntries = [];
  for (const [k, v] of params.entries()) {
    if (k === "X-Amz-Signature") continue;
    queryEntries.push([awsUriEncode(k), awsUriEncode(v)]);
  }
  queryEntries.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  const canonicalQuery = queryEntries.map(([k, v]) => `${k}=${v}`).join("&");

  const canonicalUri = "/" + awsUriEncode(expectedKey, false);
  const canonicalHeaders = `host:${parsed.host}\n`;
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
    expectedScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac("AWS4" + AWS_SECRET_ACCESS_KEY, dateStamp);
  const kRegion = hmac(kDate, AWS_REGION);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const expectedSig = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  assert.equal(providedSig, expectedSig, `SigV4 signature mismatch for ${rawUrl}`);
}

async function getZapierRequests() {
  const res = await fetch(`${ZAPIER_MOCK_URL}/__requests`);
  assert.equal(res.status, 200);
  return res.json();
}

async function resetZapierRequests() {
  const res = await fetch(`${ZAPIER_MOCK_URL}/__reset`, { method: "POST" });
  assert.equal(res.status, 200);
}

// =============================================================================
// GET /contents
// =============================================================================

test("GET /contents (unauthenticated default = rpw)", async () => {
  const res = await fetch(`${TARGET_URL}/contents`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /^application\/json/i);

  const body = await res.json();
  assert.equal(body.length, 4);
  assert.deepEqual(
    body.map((c) => [c.id, c.position, c.title, c.product]),
    [
      [11, 0, "Welcome to the Workshop", "rpw"],
      [12, 50, "Section Header Without File", "rpw"],
      [10, 100, "Section: Performance Measurement", "rpw"],
      [13, 200, "Deep Dive: Nested Path & Spaces", "rpw"],
    ]
  );

  // Exact keys — no url key when unauthenticated
  const expectedKeys = ["created_at", "id", "indent", "position", "product", "s3_key", "style", "title", "updated_at"];
  for (const item of body) {
    assert.deepEqual(Object.keys(item).sort(), expectedKeys);
    assert.equal(Object.hasOwn(item, "url"), false);
    assert.match(item.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.match(item.updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  }
  assert.equal(body[1].s3_key, null);
  assert.equal(body[1].indent, 1);
});

test("GET /contents?product=sip (unauthenticated)", async () => {
  const res = await fetch(`${TARGET_URL}/contents?product=sip`);
  assert.equal(res.status, 200);

  const body = await res.json();
  assert.equal(body.length, 3);
  assert.deepEqual(
    body.map((c) => [c.id, c.position, c.title, c.product]),
    [
      [21, 0, "Introduction", "sip"],
      [22, 10, "Sidekiq Section Without File", "sip"],
      [20, 20, "Sidekiq Chapter 2", "sip"],
    ]
  );
  for (const item of body) {
    assert.equal(Object.hasOwn(item, "url"), false);
  }
});

test("GET /contents?product=unknown returns empty JSON array", async () => {
  const res = await fetch(`${TARGET_URL}/contents?product=unknown`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), []);
});

test("GET /contents.json matches /contents", async () => {
  const [a, b] = await Promise.all([
    fetch(`${TARGET_URL}/contents`).then((r) => r.text()),
    fetch(`${TARGET_URL}/contents.json`).then((r) => r.text()),
  ]);
  assert.equal(b, a);
});

test("GET /contents with invalid Basic Auth behaves as unauthenticated", async () => {
  const res = await fetch(`${TARGET_URL}/contents?product=sip`, {
    headers: { Authorization: basicAuth("not-a-real-key") },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.length, 3);
  assert.equal(body[0].product, "sip");
  assert.equal(Object.hasOwn(body[0], "url"), false);
});

test("GET /contents authenticated with rpw key returns valid SigV4 presigned URLs and null for missing s3_key", async () => {
  const res = await fetch(`${TARGET_URL}/contents`, {
    headers: { Authorization: basicAuth("mykey", "ignored-password") },
  });
  assert.equal(res.status, 200);

  const body = await res.json();
  assert.equal(body.length, 4);

  // Item 0: video_0_0.mp4
  assert.equal(Object.hasOwn(body[0], "url"), true);
  assertValidSigV4PresignedUrl(body[0].url, {
    expectedBucket: "speedshop-rpw",
    expectedKey: "video_0_0.mp4",
  });

  // Item 1: s3_key is null -> url key IS present with value null
  assert.equal(Object.hasOwn(body[1], "url"), true);
  assert.equal(body[1].url, null);

  // Item 2: intro_0.md
  assertValidSigV4PresignedUrl(body[2].url, {
    expectedBucket: "speedshop-rpw",
    expectedKey: "intro_0.md",
  });

  // Item 3: nested path with spaces
  assertValidSigV4PresignedUrl(body[3].url, {
    expectedBucket: "speedshop-rpw",
    expectedKey: "nested/file with spaces.mp4",
  });
});

test("GET /contents authenticated with sip key overrides ?product=rpw and uses speedshop-sip bucket", async () => {
  const res = await fetch(`${TARGET_URL}/contents?product=rpw`, {
    headers: { Authorization: basicAuth("sipvalid", "") },
  });
  assert.equal(res.status, 200);

  const body = await res.json();
  assert.equal(body.length, 3);
  assert.equal(body[0].product, "sip");
  assert.equal(body[0].title, "Introduction");
  assertValidSigV4PresignedUrl(body[0].url, {
    expectedBucket: "speedshop-sip",
    expectedKey: "intro.md",
  });
  assert.equal(body[1].url, null);
  assertValidSigV4PresignedUrl(body[2].url, {
    expectedBucket: "speedshop-sip",
    expectedKey: "ch2.mp4",
  });
});

// =============================================================================
// GET /license
// =============================================================================

test("GET /license without auth returns 401 with exact message", async () => {
  const res = await fetch(`${TARGET_URL}/license`);
  assert.equal(res.status, 401);
  assert.equal(await res.text(), "Your license key is incorrect.");
});

test("GET /license with invalid key returns 401 with exact message", async () => {
  const res = await fetch(`${TARGET_URL}/license`, {
    headers: { Authorization: basicAuth("wrongkey") },
  });
  assert.equal(res.status, 401);
  assert.equal(await res.text(), "Your license key is incorrect.");
});

test("GET /license with valid rpw and sip keys returns 200 with empty body", async () => {
  for (const key of ["mykey", "sipvalid"]) {
    const res = await fetch(`${TARGET_URL}/license`, {
      headers: { Authorization: basicAuth(key) },
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "");
  }
});

// =============================================================================
// POST /license & DELETE /license
// =============================================================================

test("POST /license without admin auth returns 401", async () => {
  const res = await fetch(`${TARGET_URL}/license`, {
    method: "POST",
    headers: {
      Authorization: basicAuth("mykey"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "key=should_not_exist",
  });
  assert.equal(res.status, 401);
  assert.equal(await res.text(), "Your license key is incorrect.");
});

test("POST /license with admin auth creates key (form-encoded and JSON)", async () => {
  // Form-encoded
  const formRes = await fetch(`${TARGET_URL}/license`, {
    method: "POST",
    headers: {
      Authorization: basicAuth(ADMIN_API_KEY),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "key=created_via_form",
  });
  assert.equal(formRes.status, 200);
  assert.equal(await formRes.text(), "");

  const checkForm = await fetch(`${TARGET_URL}/license`, {
    headers: { Authorization: basicAuth("created_via_form") },
  });
  assert.equal(checkForm.status, 200);

  // JSON
  const jsonRes = await fetch(`${TARGET_URL}/license`, {
    method: "POST",
    headers: {
      Authorization: basicAuth(ADMIN_API_KEY),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ key: "created_via_json" }),
  });
  assert.equal(jsonRes.status, 200);
  assert.equal(await jsonRes.text(), "");

  const checkJson = await fetch(`${TARGET_URL}/license`, {
    headers: { Authorization: basicAuth("created_via_json") },
  });
  assert.equal(checkJson.status, 200);
});

test("DELETE /license requires admin auth and deletes existing key", async () => {
  const unauth = await fetch(`${TARGET_URL}/license?key=to_delete_key`, {
    method: "DELETE",
    headers: { Authorization: basicAuth("nope") },
  });
  assert.equal(unauth.status, 401);

  const del = await fetch(`${TARGET_URL}/license`, {
    method: "DELETE",
    headers: {
      Authorization: basicAuth(ADMIN_API_KEY),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "key=to_delete_key",
  });
  assert.equal(del.status, 200);
  assert.equal(await del.text(), "");

  const after = await fetch(`${TARGET_URL}/license`, {
    headers: { Authorization: basicAuth("to_delete_key") },
  });
  assert.equal(after.status, 401);
});

// =============================================================================
// PUT /license & PATCH /license
// =============================================================================

test("PUT /license returns 404 when key does not exist", async () => {
  await resetZapierRequests();
  const res = await fetch(`${TARGET_URL}/license`, {
    method: "PUT",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "key=nonexistent&email=a@b.com",
  });
  assert.equal(res.status, 404);
  assert.equal(await res.text(), "");
  assert.equal((await getZapierRequests()).length, 0);
});

test("PUT /license returns 403 when email_changed is already true", async () => {
  await resetZapierRequests();
  const res = await fetch(`${TARGET_URL}/license`, {
    method: "PUT",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "key=email_changed_key&email=other@example.com",
  });
  assert.equal(res.status, 403);
  assert.equal(await res.text(), "");
  assert.equal((await getZapierRequests()).length, 0);
});

test("PUT /license returns 403 when email matches existing email (case-insensitive)", async () => {
  await resetZapierRequests();
  const res = await fetch(`${TARGET_URL}/license`, {
    method: "PUT",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "key=rpw_with_email&email=EXISTING@EXAMPLE.COM",
  });
  assert.equal(res.status, 403);
  assert.equal(await res.text(), "");
  assert.equal((await getZapierRequests()).length, 0);
});

test("PUT /license updates email once, fires Zapier webhook, and rejects second update with 403", async () => {
  await resetZapierRequests();
  const first = await fetch(`${TARGET_URL}/license`, {
    method: "PUT",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "key=mykey&email=NewUser@Example.COM",
  });
  assert.equal(first.status, 200);
  assert.equal(await first.text(), "");

  const hooks = await getZapierRequests();
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].method, "POST");
  assert.deepEqual(JSON.parse(hooks[0].body), { email: "NewUser@Example.COM" });

  // Second attempt must be 403 and fire no hook
  await resetZapierRequests();
  const second = await fetch(`${TARGET_URL}/license`, {
    method: "PUT",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "key=mykey&email=another@example.com",
  });
  assert.equal(second.status, 403);
  assert.equal((await getZapierRequests()).length, 0);
});

test("PATCH /license works with JSON body", async () => {
  await resetZapierRequests();
  const res = await fetch(`${TARGET_URL}/license`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "rpw_with_email", email: "Updated@Example.COM" }),
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "");

  const hooks = await getZapierRequests();
  assert.equal(hooks.length, 1);
  assert.deepEqual(JSON.parse(hooks[0].body), { email: "Updated@Example.COM" });
});

// =============================================================================
// POST /gumroad-hook
// =============================================================================

test("POST /gumroad-hook requires admin auth", async () => {
  const res = await fetch(`${TARGET_URL}/gumroad-hook`, {
    method: "POST",
    headers: {
      Authorization: basicAuth("wrong"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "email=buyer@example.com&product=sip&key=gumroad_unauth",
  });
  assert.equal(res.status, 401);
  assert.equal(await res.text(), "Your license key is incorrect.");
});

test("POST /gumroad-hook creates sip license with lowercased email", async () => {
  const res = await fetch(`${TARGET_URL}/gumroad-hook`, {
    method: "POST",
    headers: {
      Authorization: basicAuth(ADMIN_API_KEY),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "email=Buyer@Example.COM&product=sip&key=gumroad_sip_1",
  });
  assert.equal(res.status, 204);
  assert.equal(await res.text(), "");

  // Verify the created key unlocks sip contents
  const contentsRes = await fetch(`${TARGET_URL}/contents`, {
    headers: { Authorization: basicAuth("gumroad_sip_1") },
  });
  assert.equal(contentsRes.status, 200);
  const body = await contentsRes.json();
  assert.equal(body[0].product, "sip");
  assertValidSigV4PresignedUrl(body[0].url, {
    expectedBucket: "speedshop-sip",
    expectedKey: "intro.md",
  });

  // Verify email was stored lowercased (PUT with same email -> 403)
  const dupEmail = await fetch(`${TARGET_URL}/license`, {
    method: "PUT",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "key=gumroad_sip_1&email=buyer@example.com",
  });
  assert.equal(dupEmail.status, 403);
});
