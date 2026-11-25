const { execFileSync, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const path = require("node:path");

// Own disposable Redis only. Never connects to the development/production REDIS_URL.
const name = `gateway-rate-limit-test-${randomUUID()}`;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000 });
let started = false;
try {
  docker("run", "--detach", "--rm", "--name", name, "--tmpfs", "/data", "--publish", "127.0.0.1::6379", "redis:7-alpine", "redis-server", "--save", "", "--appendonly", "no");
  started = true;
  const port = docker("port", name, "6379/tcp").trim().match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  if (!port) throw new Error("TEMPORARY_REDIS_PORT_UNAVAILABLE");
  const result = spawnSync(process.execPath, [
    require.resolve("jest/bin/jest"), "--runInBand", "--testRegex=(?:points-rate-limit|staff-billing)\\.integration\\.ts$",
  ], {
    cwd: path.resolve(__dirname, ".."),
    env: { ...process.env, GATEWAY_ISOLATED_REDIS: "1", GATEWAY_TEST_REDIS_URL: `redis://127.0.0.1:${port}` },
    stdio: "inherit", timeout: 90000,
  });
  process.exitCode = result.status ?? 1;
} catch {
  console.error("Gateway integration failed. Docker is required; no existing Redis was used.");
  process.exitCode = 1;
} finally {
  if (started) {
    docker("stop", "--time", "1", name);
    console.log("Removed temporary Gateway Redis (data was ephemeral).");
  }
}
