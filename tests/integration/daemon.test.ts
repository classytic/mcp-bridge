import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { clientTokenOf, generateSecret } from "../../src/auth/index.js";
import { connectEndpoint } from "../../src/endpoint/index.js";
import { bridgeUrl } from "../../src/protocol/index.js";
import { type Daemon, startDaemon, storeSegments } from "../../src/relay/node/index.js";
import { runRelayConformance, waitFor } from "../../src/testing/index.js";
import { makeEchoServer } from "../support/echo-server.js";
import {
  httpClientTransport,
  nodeDaemonHarness,
  startTestDaemon,
  wsDial,
} from "../support/node-harness.js";

runRelayConformance("node daemon (ws + Streamable HTTP)", nodeDaemonHarness, makeEchoServer);

const ORIGIN = "chrome-extension://test";

function rawGet(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    })
      .on("error", reject)
      .end();
  });
}

describe("node daemon guards", () => {
  let daemon: Daemon | undefined;
  afterEach(async () => {
    await daemon?.close();
    daemon = undefined;
  });

  it("answers /health only with the bearer token, from loopback Host, without Origin", async () => {
    const secret = generateSecret();
    daemon = await startTestDaemon({ serverName: "g", secret, allowedOrigins: [ORIGIN] });
    const auth = { authorization: `Bearer ${await clientTokenOf(secret)}` };
    expect(await rawGet(daemon.port, "/health", auth)).toBe(200);
    expect(await rawGet(daemon.port, "/health", {})).toBe(401);
    expect(await rawGet(daemon.port, "/health", { ...auth, origin: "https://evil.example" })).toBe(
      401,
    );
    expect(await rawGet(daemon.port, "/health", { ...auth, host: "evil.example" })).toBe(421);
    expect(await rawGet(daemon.port, "/mcp", { ...auth, origin: "https://evil.example" })).toBe(
      403,
    );
  });

  it("refuses WebSocket upgrades from other origins or without the subprotocol", async () => {
    const secret = generateSecret();
    daemon = await startTestDaemon({ serverName: "g", secret, allowedOrigins: [ORIGIN] });
    const url = bridgeUrl(daemon.port, "g");
    const outcome = (ws: ReturnType<typeof wsDial>) =>
      new Promise<string>((resolve) => {
        ws.onopen = () => resolve("open");
        ws.onerror = () => resolve("refused");
      });
    expect(await outcome(wsDial(url, "https://evil.example"))).toBe("refused");
    expect(await outcome(wsDial(url, ORIGIN, ["other.v1"]))).toBe("refused");
    expect(await outcome(wsDial(url, ORIGIN))).toBe("open");
  });

  it("cuts a socket that sends more than the pre-auth byte limit before authenticating", async () => {
    const secret = generateSecret();
    daemon = await startTestDaemon({ serverName: "g", secret, allowedOrigins: [ORIGIN] });
    const ws = wsDial(bridgeUrl(daemon.port, "g"), ORIGIN);
    const closed = new Promise<number>((resolve) => {
      ws.onclose = (ev) => resolve(ev.code);
    });
    ws.onopen = () => ws.send("x".repeat(64 * 1024));
    expect(await closed).toBe(1006); // destroyed on the wire, not answered
  });

  it("stops on an authenticated POST /shutdown", async () => {
    const secret = generateSecret();
    const d = await startTestDaemon({ serverName: "g", secret, allowedOrigins: [ORIGIN] });
    const post = (headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${d.port}/shutdown`, { method: "POST", headers }).then(
        (r) => r.status,
      );
    expect(await post({})).toBe(401);
    expect(await post({ authorization: `Bearer ${await clientTokenOf(secret)}` })).toBe(202);
    expect(await d.done).toBe("closed");
  });

  it("is single-instance: a second daemon on the same port reports port-in-use", async () => {
    const secret = generateSecret();
    daemon = await startTestDaemon({ serverName: "g", secret, allowedOrigins: [ORIGIN] });
    const second = await startDaemon({
      serverName: "g",
      secret,
      allowedOrigins: [ORIGIN],
      port: daemon.port,
    });
    expect(second).toEqual({ ok: false, reason: "port-in-use" });
  });

  it("exits when idle", async () => {
    const started = await startDaemon({
      serverName: "g",
      secret: generateSecret(),
      allowedOrigins: [ORIGIN],
      port: 0,
      idleExitMs: 1000,
    });
    if (!started.ok) throw new Error("did not start");
    expect(await started.daemon.done).toBe("idle");
  });

  it("serves an endpoint's tools to an HTTP client end to end", async () => {
    const secret = generateSecret();
    daemon = await startTestDaemon({ serverName: "g", secret, allowedOrigins: [ORIGIN] });
    const port = daemon.port;
    const ep = connectEndpoint({
      serverName: "g",
      url: bridgeUrl(port, "g"),
      secret,
      createSocket: (url) => wsDial(url, ORIGIN),
      createServer: makeEchoServer,
    });
    await waitFor(() => ep.status().state === "connected");
    const client = new Client({ name: "it", version: "1" });
    await client.connect(await httpClientTransport(port, secret));
    expect(
      (await client.callTool({ name: "echo", arguments: { text: "over http" } })).content,
    ).toEqual([{ type: "text", text: "over http" }]);
    await waitFor(() => ep.status().sessions.length === 1);
    await client.close();
    await ep.close();
  });
});

// A running daemon follows its config file (field report 2026-12-18: an extension back under a
// new id was refused until the daemon was restarted, though install-native had updated the file).
describe("node daemon follows its config file", () => {
  let daemon: Daemon | undefined;
  afterEach(async () => {
    await daemon?.close();
    daemon = undefined;
  });
  const until = async (check: () => Promise<boolean>, ms = 5000) => {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const outcome = (url: string, origin: string) =>
    new Promise<string>((resolve) => {
      const ws = wsDial(url, origin);
      ws.onopen = () => {
        resolve("open");
        ws.close();
      };
      ws.onerror = () => resolve("refused");
    });

  it("admits an origin added to the file, refuses one removed, keeps origins it was started with", async () => {
    const secret = generateSecret();
    const file = join(mkdtempSync(join(tmpdir(), "relay-cfg-")), "g.json");
    const NEW = "chrome-extension://new-id";
    const OLD = "chrome-extension://old-id";
    writeFileSync(file, JSON.stringify({ secret, allowedOrigins: [OLD] }));
    daemon = await startTestDaemon({
      serverName: "g",
      secret,
      allowedOrigins: [ORIGIN, OLD],
      configFile: file,
      configPollMs: 50,
    });
    const url = bridgeUrl(daemon.port, "g");
    expect(await outcome(url, NEW)).toBe("refused");
    writeFileSync(file, JSON.stringify({ secret, allowedOrigins: [NEW] }));
    await until(async () => (await outcome(url, NEW)) === "open");
    expect(await outcome(url, OLD)).toBe("refused"); // listed only in the file, now removed
    expect(await outcome(url, ORIGIN)).toBe("open"); // given at start, not the file's
  });

  it("stops when the pairing secret in the file changes", async () => {
    const secret = generateSecret();
    const file = join(mkdtempSync(join(tmpdir(), "relay-cfg-")), "g.json");
    writeFileSync(file, JSON.stringify({ secret, allowedOrigins: [ORIGIN] }));
    const d = await startTestDaemon({
      serverName: "g",
      secret,
      allowedOrigins: [ORIGIN],
      configFile: file,
      configPollMs: 50,
    });
    writeFileSync(file, JSON.stringify({ secret: generateSecret(), allowedOrigins: [ORIGIN] }));
    expect(await d.done).toBe("closed");
  });
});

// The endpoint's file store: an extension's settings kept where a reinstall, another profile
// or a local agent finds them (field report 2026-12-18: house rules lost with the profile).
describe("node daemon file store", () => {
  let daemon: Daemon | undefined;
  afterEach(async () => {
    await daemon?.close();
    daemon = undefined;
  });

  it("refuses unsafe paths", () => {
    expect(storeSegments("house-rules/!8LpfW.csv")).toEqual(["house-rules", "!8LpfW.csv"]);
    for (const bad of ["../x", "a/../b", "a//b", "", "a/b c", "%2e%2e/x", "a/b/c/d/e"])
      expect(storeSegments(bad)).toBeNull();
  });

  it("writes and reads a file with the client token; refuses without it or from another origin", async () => {
    const secret = generateSecret();
    const dir = mkdtempSync(join(tmpdir(), "relay-store-"));
    daemon = await startTestDaemon({
      serverName: "g",
      secret,
      allowedOrigins: [ORIGIN],
      store: { dir, maxBytes: 64 },
    });
    const base = `http://127.0.0.1:${daemon.port}/store/house-rules/!sc1.csv`;
    const auth = { authorization: `Bearer ${await clientTokenOf(secret)}` };

    expect((await fetch(base, { headers: auth })).status).toBe(404);
    const put = await fetch(base, {
      method: "PUT",
      headers: auth,
      body: "Payee,Account\nBunnings,449\n",
    });
    expect(put.status).toBe(200);
    const { updatedAt } = (await put.json()) as { updatedAt: number };
    expect(readFileSync(join(dir, "house-rules", "!sc1.csv"), "utf8")).toBe(
      "Payee,Account\nBunnings,449\n",
    );

    const got = await fetch(base, { headers: auth });
    expect(await got.text()).toBe("Payee,Account\nBunnings,449\n");
    expect(Number(got.headers.get("x-updated-at"))).toBe(updatedAt);

    expect((await fetch(base)).status).toBe(401);
    expect(
      (await fetch(base, { headers: { ...auth, origin: "https://evil.example" } })).status,
    ).toBe(403);
    expect(
      (await fetch(`http://127.0.0.1:${daemon.port}/store/..%2Fg.json`, { headers: auth })).status,
    ).toBe(400);
    expect((await fetch(base, { method: "PUT", headers: auth, body: "x".repeat(65) })).status).toBe(
      413,
    );

    // The paired extension (an admitted origin) gets CORS, preflight included.
    const pre = await fetch(base, { method: "OPTIONS", headers: { origin: ORIGIN } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const fromExt = await fetch(base, { headers: { ...auth, origin: ORIGIN } });
    expect(fromExt.status).toBe(200);
    expect(fromExt.headers.get("access-control-expose-headers")).toContain("x-updated-at");
  });

  it("has no store unless one is configured", async () => {
    const secret = generateSecret();
    daemon = await startTestDaemon({ serverName: "g", secret, allowedOrigins: [ORIGIN] });
    const auth = { authorization: `Bearer ${await clientTokenOf(secret)}` };
    expect(
      (await fetch(`http://127.0.0.1:${daemon.port}/store/a.txt`, { headers: auth })).status,
    ).toBe(404);
  });
});
