/**
 * A small file store on the relay's machine, for the endpoint (an extension) and local
 * clients: `GET` / `PUT /store/<path>` on the daemon, files under `<dir>/<path>`.
 *
 * Why: an extension's own storage dies with its profile (a reinstall, a new id, another
 * profile or machine), and an agent beside the relay cannot read it. A file in the relay's
 * config folder survives all of that, and anything on the machine can read it.
 *
 * Guarded like the rest of the daemon: the client bearer token (derived from the pairing
 * secret, which the paired extension holds), from no Origin (a local process) or an origin
 * the relay admits (the paired extension — answered with CORS). Paths are a few plain
 * segments (letters, digits, `! . _ -`), never `..`; bodies are text up to `maxBytes`.
 */
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";

export const STORE_PATH = "/store/";

export interface RelayStoreOptions {
  /** Folder the files live in. */
  dir: string;
  /** @default 2 MiB */
  maxBytes?: number;
}

const SEGMENT = /^[A-Za-z0-9!._-]{1,100}$/;

/** `house-rules/!8LpfW.csv` → its segments, or null when it is not a safe store path — pure. */
export function storeSegments(path: string): string[] | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return null;
  }
  const parts = decoded.split("/");
  if (parts.length < 1 || parts.length > 4) return null;
  for (const p of parts) if (!SEGMENT.test(p) || p === "." || p === "..") return null;
  return parts;
}

/** CORS for an admitted browser origin (and Private Network Access: the relay is loopback). */
const cors = (origin: string | undefined): Record<string, string> =>
  origin
    ? {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, PUT",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-expose-headers": "x-updated-at",
        "access-control-allow-private-network": "true",
        vary: "origin",
      }
    : {};

/**
 * Answer one `/store/…` request. `authorized` checks the bearer; `admitted` says whether a
 * browser Origin may use the store (the daemon's allowed origins).
 */
export async function handleStore(
  req: IncomingMessage,
  res: ServerResponse,
  opts: RelayStoreOptions & {
    authorized: (req: IncomingMessage) => boolean;
    admitted: (origin: string) => boolean;
  },
): Promise<void> {
  const origin = req.headers.origin;
  if (origin !== undefined && !opts.admitted(origin)) return void res.writeHead(403).end();
  const headers = cors(origin);
  if (req.method === "OPTIONS") return void res.writeHead(204, headers).end();
  if (!opts.authorized(req)) return void res.writeHead(401, headers).end();
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const parts = storeSegments(url.pathname.slice(STORE_PATH.length));
  if (!parts) return void res.writeHead(400, headers).end();
  const file = join(opts.dir, ...parts);

  if (req.method === "GET") {
    try {
      const [body, info] = await Promise.all([readFile(file, "utf8"), stat(file)]);
      return void res
        .writeHead(200, {
          ...headers,
          "content-type": "text/plain; charset=utf-8",
          "x-updated-at": String(Math.round(info.mtimeMs)),
        })
        .end(body);
    } catch {
      return void res.writeHead(404, headers).end();
    }
  }
  if (req.method === "PUT") {
    const max = opts.maxBytes ?? 2 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > max) return void res.writeHead(413, headers).end();
      chunks.push(chunk as Buffer);
    }
    await mkdir(dirname(file), { recursive: true });
    // Whole or not at all: a reader never sees half a file.
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, Buffer.concat(chunks), { mode: 0o600 });
    await rename(tmp, file);
    const info = await stat(file);
    return void res
      .writeHead(200, {
        ...headers,
        "content-type": "application/json",
        "x-updated-at": String(Math.round(info.mtimeMs)),
      })
      .end(JSON.stringify({ updatedAt: Math.round(info.mtimeMs) }));
  }
  res.writeHead(405, headers).end();
}
