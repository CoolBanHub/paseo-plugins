import { lstatSync } from "node:fs";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { usageRecordSchema, type UsageRecord } from "../shared/usage.ts";

/**
 * The socket the taps report to. Each model request a tap reads is one short
 * JSON line on a connection of its own: the tap never waits for an answer,
 * and a socket that is not there costs it a report and nothing else.
 */

/** A record is under 300 bytes. A longer line, or a busier connection, is not a tap. */
const MAX_LINE_CHARS = 4096;
const MAX_RECORDS_PER_CONNECTION = 64;

export interface UsageReceiver {
  readonly listening: boolean;
  close(): Promise<void>;
}

export interface UsageReceiverOptions {
  socketPath: string;
  /** Called for every well-formed record a tap writes. A rejection is reported, not thrown. */
  onRecord: (record: UsageRecord) => void | Promise<void>;
  onError?: (error: unknown) => void;
}

/**
 * A socket file left behind by an earlier run is removed; one a live process
 * is listening on is left alone and said so.
 */
async function clearStaleSocket(path: string): Promise<void> {
  let isSocket: boolean;
  try {
    isSocket = lstatSync(path).isSocket();
  } catch {
    return;
  }
  if (!isSocket) throw new Error(`${path} 已存在，而且不是 socket`);
  const answered = await new Promise<boolean>((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
    probe.setTimeout(1000, () => {
      probe.destroy();
      resolve(true);
    });
  });
  if (answered) throw new Error(`另一个进程已经在 ${path} 上监听`);
  await unlink(path);
}

export async function startUsageReceiver(options: UsageReceiverOptions): Promise<UsageReceiver> {
  const { socketPath } = options;
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  await clearStaleSocket(socketPath);

  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    // A tap writes and hangs up: when it has, this side hangs up too.
    socket.on("end", () => socket.end());
    // A tap writes and hangs up. A connection that stays is forgotten.
    socket.setTimeout(10_000, () => socket.destroy());
    socket.setEncoding("utf8");
    let pending = "";
    let records = 0;
    socket.on("data", (chunk: string) => {
      pending += chunk;
      let end = pending.indexOf("\n");
      while (end >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (++records > MAX_RECORDS_PER_CONNECTION) {
          socket.destroy();
          return;
        }
        const record = parseRecord(line);
        if (record) {
          try {
            void Promise.resolve(options.onRecord(record)).catch((error: unknown) => options.onError?.(error));
          } catch (error) {
            options.onError?.(error);
          }
        }
        end = pending.indexOf("\n");
      }
      if (pending.length > MAX_LINE_CHARS) socket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  // Only this user's processes may write usage records.
  await chmod(socketPath, 0o600).catch(() => undefined);

  return {
    get listening() {
      return server.listening;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await unlink(socketPath).catch(() => undefined);
    },
  };
}

function parseRecord(line: string): UsageRecord | undefined {
  if (line.length > MAX_LINE_CHARS || line.length === 0) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = usageRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
