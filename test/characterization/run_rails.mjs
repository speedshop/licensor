import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const seed = JSON.parse(fs.readFileSync(path.join(__dirname, "seed.json"), "utf8"));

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

const railsEnv = {
  ...process.env,
  RAILS_ENV: "test",
  ADMIN_API_KEY,
  AWS_ACCESS_KEY_ID,
  AWS_SECRET_ACCESS_KEY,
  AWS_REGION,
  ZAPIER_HOOK_URL: `${ZAPIER_MOCK_URL}/hook`,
};

// 2. Seed Postgres test DB from seed.json
const seedRuby = `
  require "json"
  seed = JSON.parse(File.read(${JSON.stringify(path.join(__dirname, "seed.json"))}))
  Content.delete_all
  LicenseKey.delete_all
  seed["contents"].each do |c|
    Content.create!(
      id: c["id"],
      title: c["title"],
      position: c["position"],
      s3_key: c["s3_key"],
      style: c["style"],
      indent: c["indent"],
      product: c["product"],
      created_at: Time.iso8601(c["created_at"]),
      updated_at: Time.iso8601(c["updated_at"])
    )
  end
  seed["license_keys"].each do |k|
    LicenseKey.create!(
      id: k["id"],
      key: k["key"],
      email: k["email"],
      email_changed: k["email_changed"],
      product: k["product"],
      created_at: Time.iso8601(k["created_at"]),
      updated_at: Time.iso8601(k["updated_at"])
    )
  end
  ActiveRecord::Base.connection.reset_pk_sequence!("contents")
  ActiveRecord::Base.connection.reset_pk_sequence!("license_keys")
`;

execFileSync("mise", ["exec", "ruby@3.4.13", "--", "bin/rails", "runner", seedRuby], {
  cwd: repoRoot,
  env: railsEnv,
  stdio: "inherit",
});

// 3. Boot Rails server on an ephemeral port with inline ActiveJob so webhooks actually fire
const railsPort = 43912;
const railsProc = spawn(
  "mise",
  [
    "exec",
    "ruby@3.4.13",
    "--",
    "bin/rails",
    "runner",
    `ActiveJob::Base.queue_adapter = :inline; Rack::Handler::Puma.run(Rails.application, Host: "127.0.0.1", Port: ${railsPort}, Silent: true) rescue Puma::Server.new(Rails.application).tap { |s| s.add_tcp_listener("127.0.0.1", ${railsPort}); s.run.join }`,
  ],
  { cwd: repoRoot, env: railsEnv, stdio: "inherit" }
);

const TARGET_URL = `http://127.0.0.1:${railsPort}`;

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/contents`);
      if (res.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

let exitCode = 1;
try {
  await waitForServer(TARGET_URL);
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
  railsProc.kill("SIGTERM");
  zapierServer.close();
}

process.exit(exitCode);
