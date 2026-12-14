// `install-native --origin` for an extension that came back under a new id: the origin
// goes into the server's config AND into a relay that is already running — no hand
// edit of the config, no restart (reported 2026-12: the daemon stayed on stale origins).

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateSecret } from "../../src/auth/index.js";
import { bridgeUrl } from "../../src/protocol/index.js";
import { syncOrigins } from "../../src/relay/node/cli.js";
import { loadConfig, saveConfig } from "../../src/relay/node/config.js";
import type { Daemon } from "../../src/relay/node/index.js";
import { startTestDaemon, wsDial } from "../support/node-harness.js";

const OLD = "chrome-extension://old-id";
const NEW = "chrome-extension://pemjckbiffodfgfikcnoonblaolieapl";

let savedDir: string | undefined;
let daemon: Daemon | undefined;
beforeEach(async () => {
  savedDir = process.env.MCP_BRIDGE_CONFIG_DIR;
  process.env.MCP_BRIDGE_CONFIG_DIR = await mkdtemp(join(tmpdir(), "relay-origins-"));
});
afterEach(async () => {
  await daemon?.close();
  daemon = undefined;
  if (savedDir === undefined) delete process.env.MCP_BRIDGE_CONFIG_DIR;
  else process.env.MCP_BRIDGE_CONFIG_DIR = savedDir;
});

const outcome = (ws: ReturnType<typeof wsDial>) =>
  new Promise<string>((resolve) => {
    ws.onopen = () => {
      resolve("open");
      ws.close();
    };
    ws.onerror = () => resolve("refused");
  });

describe("install-native --origin", () => {
  it("adds the new origin to the config and to the running relay, which admits it at once", async () => {
    const secret = generateSecret();
    daemon = await startTestDaemon({ serverName: "xero", secret, allowedOrigins: [OLD] });
    await saveConfig("xero", { secret, port: daemon.port, allowedOrigins: [OLD] });
    const url = bridgeUrl(daemon.port, "xero");
    expect(await outcome(wsDial(url, NEW))).toBe("refused");

    const r = await syncOrigins("xero", [NEW]);
    expect(r.added).toEqual([NEW]);
    expect(r.live).toBe("updated");
    expect((await loadConfig("xero")).allowedOrigins).toEqual([OLD, NEW]);
    expect(await outcome(wsDial(url, NEW))).toBe("open");
    expect(await outcome(wsDial(url, OLD))).toBe("open"); // the old id still works
  });

  it("is idempotent, and says so when no relay is running", async () => {
    await saveConfig("xero", { secret: generateSecret(), port: 1, allowedOrigins: [OLD] });
    const once = await syncOrigins("xero", [NEW]);
    const twice = await syncOrigins("xero", [NEW]);
    expect(once.added).toEqual([NEW]);
    expect(twice.added).toEqual([]);
    expect(twice.lines[0]).toMatch(/already has/);
    expect(twice.live).toBe("not-running");
    expect((await loadConfig("xero")).allowedOrigins).toEqual([OLD, NEW]);
  });

  it("the /origins endpoint answers only a local caller with the client token", async () => {
    const secret = generateSecret();
    daemon = await startTestDaemon({ serverName: "xero", secret, allowedOrigins: [OLD] });
    const port = daemon.port;
    const post = (headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${port}/origins`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ origins: [NEW] }),
      }).then((x) => x.status);
    expect(await post({})).toBe(401);
    expect(await post({ authorization: "Bearer wrong" })).toBe(401);
    // A page can't add itself, even holding the token.
    const { clientTokenOf } = await import("../../src/auth/index.js");
    expect(
      await post({
        authorization: `Bearer ${await clientTokenOf(secret)}`,
        origin: "https://evil.example",
      }),
    ).toBe(401);
    expect(await outcome(wsDial(bridgeUrl(port, "xero"), NEW))).toBe("refused");
  });
});
