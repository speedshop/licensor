import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const seed = JSON.parse(fs.readFileSync(path.join(__dirname, "seed.json"), "utf8"));
const schemaSql = fs.readFileSync(path.join(repoRoot, "worker/schema.sql"), "utf8");

const ADMIN_API_KEY = "test-admin-secret";
const AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const AWS_REGION = "us-east-1";

// 1. Start mock Zapier HTTP server
const zapierRequests = [];
const zapierServer = http.createServer((req, res) => {
  if (req.url === "/__requests" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(zapierRequests));
    return;
  }
  if (req.url === "/__reset" && req.method === "POST") {
    zapierRequests.length = 0;
    res.writeHead(200);
    res.end("ok");
    return;
  }
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    zapierRequests.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
  });
});

await new Promise((resolve) => zapierServer.listen(0, "127.0.0.1", resolve));
const zapierPort = zapierServer.address().port;
const ZAPIER_MOCK_URL = `http://127.0.0.1:${zapierPort}`;

// 2. Start Miniflare with worker/index.js + local D1
const mf = new Miniflare({
  modules: true,
  scriptPath: path.join(repoRoot, "worker/index.js"),
  compatibilityDate: "2025-05-01",
  host: "127.0.0.1",
  port: 0,
  d1Databases: { DB: "rpw-licensor-test" },
  bindings: {
    ADMIN_API_KEY,
    AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY,
    AWS_REGION,
    ZAPIER_HOOK_URL: `${ZAPIER_MOCK_URL}/hook`,
  },
});

const mfUrl = await mf.ready;
const TARGET_URL = mfUrl.toString().replace(/\/$/, "");

// 3. Apply schema & seed D1 from the exact same seed.json
const db = await mf.getD1Database("DB");
const statements = schemaSql
  .split(";")
  .map((s) => s.trim())
  .filter(Boolean);
for (const stmt of statements) {
  await db.prepare(stmt).run();
}

for (const c of seed.contents) {
  await db
    .prepare(
      "INSERT INTO contents (id, title, position, s3_key, style, indent, product, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(c.id, c.title, c.position, c.s3_key, c.style, c.indent, c.product, c.created_at, c.updated_at)
    .run();
}

for (const k of seed.license_keys) {
  await db
    .prepare(
      "INSERT INTO license_keys (id, key, email, email_changed, product, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(k.id, k.key, k.email, k.email_changed ? 1 : 0, k.product, k.created_at, k.updated_at)
    .run();
}

// 4. Run the exact same blackbox.test.mjs against Miniflare!
let exitCode = 1;
try {
  exitCode = await new Promise((resolve, reject) => {
    const testProc = spawn("node", ["--test", path.join(__dirname, "blackbox.test.mjs")], {
      cwd: repoRoot,
      env: {
        ...process.env,
        TARGET_URL,
        ZAPIER_MOCK_URL,
        ADMIN_API_KEY,
        AWS_ACCESS_KEY_ID,
        AWS_SECRET_ACCESS_KEY,
        AWS_REGION,
      },
      stdio: "inherit",
    });
    testProc.on("error", reject);
    testProc.on("exit", (code) => resolve(code ?? 1));
  });
} finally {
  await mf.dispose();
  zapierServer.close();
}

process.exit(exitCode);
