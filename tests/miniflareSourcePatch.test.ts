import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  applyMiniflareSourceTransforms,
  capnpArenaGrowth,
  entryWorkerHook,
  loopbackBodyCancellation,
  proxyCallRetention,
  proxyPropertyStubDisposal,
  RUNTIME_CONNECTION_LIMIT,
  runtimeConnectionLimit,
  stoppableSocketTracking,
} from "../src/patches/MiniflareSourcePatch";

const installedMiniflarePath = () =>
  require.resolve("miniflare", { paths: [path.dirname(require.resolve("wrangler/package.json"))] });
const installedMiniflareSource = () => readFileSync(installedMiniflarePath(), "utf8");
/** The core entry Worker, which workerd runs the platform proxy's server in. */
const installedEntryWorkerSource = () =>
  readFileSync(path.join(path.dirname(installedMiniflarePath()), "workers/core/entry.worker.js"), "utf8");

// capnp-es's single-segment allocator before and after Miniflare 5 made it double the buffer.
const clampedArenaAllocator = `function allocate$1(minSize, segments, s) {
  const srcBuffer = segments.length > 0 ? segments[0].buffer : s.buffer;
  minSize = minSize < MIN_SINGLE_SEGMENT_GROWTH ? MIN_SINGLE_SEGMENT_GROWTH : padToWord$1(minSize);
  s.buffer = new ArrayBuffer(srcBuffer.byteLength + minSize);
  return new ArenaAllocationResult(0, s.buffer);
}
`;
const doublingArenaAllocator = `function allocate$1(minSize, segments, s) {
  const srcBuffer = segments.length > 0 ? segments[0].buffer : s.buffer;
  const growth = Math.max(padToWord$1(minSize), MIN_SINGLE_SEGMENT_GROWTH, srcBuffer.byteLength);
  s.buffer = new ArrayBuffer(srcBuffer.byteLength + growth);
  return new ArenaAllocationResult(0, s.buffer);
}
`;

test("the Miniflare source transforms fit the installed Miniflare", () => {
  const { applied, unmatched } = applyMiniflareSourceTransforms(installedMiniflareSource(), [
    capnpArenaGrowth,
    proxyCallRetention,
    stoppableSocketTracking,
    loopbackBodyCancellation,
    runtimeConnectionLimit,
    entryWorkerHook,
  ]);

  expect(unmatched).toEqual([]);
  expect(applied).toContain(proxyCallRetention.name);
  expect(applied).toContain(stoppableSocketTracking.name);
  expect(applied).toContain(loopbackBodyCancellation.name);
  expect(applied).toContain(runtimeConnectionLimit.name);
  expect(applied).toContain(entryWorkerHook.name);
  expect(applyMiniflareSourceTransforms(installedEntryWorkerSource(), [proxyPropertyStubDisposal])).toMatchObject({
    applied: [proxyPropertyStubDisposal.name],
    unmatched: [],
  });
});

/**
 * The platform proxy server's answer to a property read, from the installed entry Worker with
 * `transforms` applied: a 204 marked "Function" for a method, or the value it would serialize.
 */
const installedProxyGet = (transforms: Parameters<typeof applyMiniflareSourceTransforms>[1]) => {
  const source = installedEntryWorkerSource();
  const start = source.indexOf("if (opHeader === ProxyOps.GET) {");
  const end = source.indexOf("} else if (opHeader === ProxyOps.GET_OWN_DESCRIPTOR)", start);
  const body = applyMiniflareSourceTransforms(
    source.slice(start + "if (opHeader === ProxyOps.GET) {".length, end),
    transforms,
  ).source;
  const AsyncFunction = (async () => {}).constructor as new (
    ...args: string[]
  ) => (...args: unknown[]) => Promise<unknown>;
  const get = new AsyncFunction("target", "keyHeader", "CoreHeaders", `let result;${body}return result;`);
  return (target: unknown, key: string | null) => get(target, key, { OP_RESULT_TYPE: "MF-Op-Result-Type" });
};

/** A Durable Object stub's method as workerd fetches it when awaited: a stub that can be disposed. */
const methodStub = () => {
  const stub = Object.assign(() => {}, { disposed: 0 });
  (stub as unknown as Record<symbol, () => void>)[Symbol.dispose] = () => {
    stub.disposed += 1;
  };
  class RpcProperty {
    // biome-ignore lint/suspicious/noThenProperty: workerd's RpcProperty is awaitable.
    then(resolve: (value: unknown) => void) {
      resolve(stub);
    }
  }
  return { stub, target: { run: new RpcProperty() } };
};

test("the platform proxy disposes a method stub it fetched to tell a method from a property", async () => {
  const { stub, target } = methodStub();

  const answer = (await installedProxyGet([proxyPropertyStubDisposal])(target, "run")) as Response;

  expect(answer.status).toBe(204);
  expect(answer.headers.get("MF-Op-Result-Type")).toBe("Function");
  expect(stub.disposed).toBe(1);
});

test("the platform proxy leaves alone a function it holds rather than fetched", async () => {
  const held = Object.assign(() => {}, { disposed: 0 });
  (held as unknown as Record<symbol, () => void>)[Symbol.dispose] = () => {
    held.disposed += 1;
  };

  const answer = (await installedProxyGet([proxyPropertyStubDisposal])(held, null)) as Response;

  expect(answer.status).toBe(204);
  expect(held.disposed).toBe(0);
});

test("capnp's clamped arena growth doubles the buffer instead", () => {
  const result = applyMiniflareSourceTransforms(clampedArenaAllocator, [capnpArenaGrowth]);

  expect(result.applied).toEqual([capnpArenaGrowth.name]);
  expect(result.source).toContain(
    "s.buffer = new ArrayBuffer(srcBuffer.byteLength + Math.max(minSize, srcBuffer.byteLength));",
  );
});

test("a capnp arena that already doubles its buffer is left alone, unreported", () => {
  const result = applyMiniflareSourceTransforms(doublingArenaAllocator, [capnpArenaGrowth]);

  expect(result).toEqual({ applied: [], unmatched: [], source: doublingArenaAllocator });
});

test("a Miniflare whose code no longer fits a transform runs without it, unchanged", () => {
  const source = clampedArenaAllocator.replace(
    "new ArrayBuffer(srcBuffer.byteLength + minSize)",
    "growBuffer(srcBuffer, minSize)",
  );

  const result = applyMiniflareSourceTransforms(source, [capnpArenaGrowth]);

  expect(result.unmatched).toEqual([capnpArenaGrowth.name]);
  expect(result.applied).toEqual([]);
  expect(result.source).toBe(source);
});

test("the installed Miniflare's pool of connections to a runtime opens a limited number of them", () => {
  const { source } = applyMiniflareSourceTransforms(installedMiniflareSource(), [runtimeConnectionLimit]);
  const options = /this\.#runtimeDispatcher = new [\w$.]+\.Pool\(this\.#runtimeEntryURL, (\{[\s\S]*?\n {6}\})\);/.exec(
    source,
  )?.[1];

  expect(new Function(`return ${options};`)()).toMatchObject({ connections: RUNTIME_CONNECTION_LIMIT });
});

test("a Miniflare without the code a transform targets runs without it, unreported", () => {
  const source = "export const serializeConfig = () => new Uint8Array();\n";

  const result = applyMiniflareSourceTransforms(source, [capnpArenaGrowth, proxyCallRetention]);

  expect(result).toEqual({ applied: [], unmatched: [], source });
});

type FakeSocket = EventEmitter & { ended: number; end(): void; destroy(): void };

/** Miniflare's bundled stoppable, which stops its loopback server, with `transforms` applied. */
const installedStoppable = (transforms: Parameters<typeof applyMiniflareSourceTransforms>[1]) => {
  const source = installedMiniflareSource();
  const exportsAt = source.indexOf("module2.exports = (server, grace) => {");
  // Its `https` import sits just above the export.
  const start = source.lastIndexOf("var https", exportsAt);
  const end = source.indexOf("\n    };\n  }\n});", exportsAt);
  const body = applyMiniflareSourceTransforms(source.slice(start, end + "\n    };".length), transforms).source;
  const module2 = { exports: undefined as unknown };
  new Function("require", "module2", body)(require, module2);
  return module2.exports as (
    server: EventEmitter,
    grace: number,
  ) => EventEmitter & {
    stop(callback: (error?: Error) => void): void;
  };
};

const fakeSocket = (): FakeSocket =>
  Object.assign(new EventEmitter(), {
    ended: 0,
    end() {
      this.ended += 1;
    },
    destroy() {},
  });

test("stopping Miniflare's loopback server survives a request whose socket Bun detached before it finished", async () => {
  const uncaught: unknown[] = [];
  const recordUncaught = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", recordUncaught);
  try {
    const stoppable = installedStoppable([stoppableSocketTracking]);
    const server = stoppable(Object.assign(new EventEmitter(), { close: (done: () => void) => done() }), 0);
    const detached = fakeSocket();
    const open = fakeSocket();
    server.emit("connection", detached);
    server.emit("connection", open);
    const request = { socket: detached as FakeSocket | null };
    const response = new EventEmitter();
    server.emit("request", request, response);
    // Bun detaches the socket once the response is written, and the socket closes first.
    detached.emit("close");
    request.socket = null;
    response.emit("finish");

    await new Promise<void>((resolve, reject) => server.stop((error) => (error ? reject(error) : resolve())));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(uncaught).toEqual([]);
    expect(open.ended).toBeGreaterThan(0);
    expect(detached.ended).toBe(0);
  } finally {
    process.off("uncaughtException", recordUncaught);
  }
});

/** Miniflare's own reader of loopback request bodies, with `transforms` applied. */
const installedLoopbackBodyStream = (transforms: Parameters<typeof applyMiniflareSourceTransforms>[1]) => {
  const source = installedMiniflareSource();
  const start = source.indexOf("function safeReadableStreamFrom(");
  const end = source.indexOf("\n  });\n}", start) + "\n  });\n}".length;
  const { source: patched } = applyMiniflareSourceTransforms(source.slice(start, end), transforms);
  const web = /return new ([\w$]+)\.ReadableStream\(/.exec(patched)![1];
  return new Function(web, `${patched}\nreturn safeReadableStreamFrom;`)(require("node:stream/web")) as (
    iterable: AsyncIterable<Uint8Array>,
  ) => ReadableStream<Uint8Array>;
};

test("a loopback request body its consumer cancels during a read stays cancelled when the read ends", async () => {
  const uncaught: unknown[] = [];
  const recordUncaught = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", recordUncaught);
  try {
    const safeReadableStreamFrom = installedLoopbackBodyStream([loopbackBodyCancellation]);
    let endRead: (result: IteratorResult<Uint8Array>) => void = () => {};
    const { promise: reading, resolve: startedReading } = Promise.withResolvers<void>();
    let returned = 0;
    const request: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise((resolve) => {
            endRead = resolve;
            startedReading();
          }),
        return: async () => {
          returned += 1;
          return { done: true, value: undefined };
        },
      }),
    };
    const reader = safeReadableStreamFrom(request).getReader();
    const read = reader.read();
    await reading;
    await reader.cancel();
    // The Node request ends after the consumer has gone.
    endRead({ done: true, value: undefined });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(uncaught).toEqual([]);
    expect(await read).toEqual({ done: true, value: undefined });
    expect(returned).toBe(1);
  } finally {
    process.off("uncaughtException", recordUncaught);
  }
});
