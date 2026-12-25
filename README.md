# bun-test-cloudflare

[![npm version](https://img.shields.io/npm/v/bun-test-cloudflare.svg)](https://www.npmjs.com/package/bun-test-cloudflare)

Bun test support and a typed harness wrapper for Cloudflare Workers projects, with runtime compatibility patches for running Wrangler test servers under Bun.

## What It Provides

- `bun-test-cloudflare/setup`: Bun test preload that patches the runtime pieces Wrangler/Miniflare needs under Bun.
- `bun-test-cloudflare`: `createCloudflareHarness()` wrapper that turns named worker config into typed worker handles.

The setup installs only the Bun/Miniflare compatibility patches still needed for the active Bun version. It also provides a minimal `cloudflare:workers` `DurableObject` shim for plain Bun module imports.

Version gates use `Bun.semver.satisfies` with the full `bun --revision` value, including prerelease identifiers. Bun >=1.4.2 additionally disables `worker-threads-fifo` and `worker-threads-no-timeouts`. The FormData override remains enabled to match Miniflare’s Request/Response implementations. Prerelease and invalid versions keep the patches enabled unless explicitly disabled through `BUN_TEST_CLOUDFLARE_DISABLED_PATCHES`; build metadata does not affect version matching.

## Install

```sh
bun add -d bun-test-cloudflare
```

## Wrangler Compatibility

`bun-test-cloudflare` requires `wrangler >= 4.104.0`. CI tests Wrangler 4.104.0, 4.110.0, and the latest release against Bun 1.3.14, 1.4.2, 1.5.0, and canary.

Wrangler 4.151.3 and later refuse to dispatch requests under Bun, because Bun's own `fetch()` ignores the undici dispatcher Miniflare uses. The setup gives Miniflare the real undici package, so it also turns that check off (the `wrangler-bun-detection` patch). This loads Wrangler while the preload runs.

From Bun 1.4.4, Bun's own `ws` emits `close` only once the server ends the connection, and workerd keeps it open for about ten seconds after a Worker closes a WebSocket. The `ws-close-handshake` patch drops the connection once both close frames have been exchanged, so a Worker's close reaches the test straight away.

## Configure Bun

Preload the setup before app-specific test setup:

```toml
[test]
preload = ["bun-test-cloudflare/setup", "./src/tests/setup.ts"]
```

If you do not need app-specific setup, use only:

```toml
[test]
preload = ["bun-test-cloudflare/setup"]
```

## Create A Typed Harness

Create one test harness module for your package and export the configured harness:

```ts
// src/tests/harness.ts
import { createCloudflareHarness, typeToken } from "bun-test-cloudflare";
import path from "node:path";

type BackendBindings = {
  IMAGES_BUCKET: R2Bucket;
};

const packageRoot = path.resolve(import.meta.dir, "../..");

export const harness = createCloudflareHarness({
  workers: {
    BACKEND: {
      bindings: typeToken<BackendBindings>(),
      configPath: path.join(packageRoot, "wrangler.toml"),
      name: "my-backend-worker",
      vars: {
        APP_ENV: "test",
      },
    },
    CMS: {
      configPath: path.join(packageRoot, "../cms/wrangler.toml"),
      name: "my-cms-worker",
      secrets: {
        PAYLOAD_SECRET: "test",
      },
    },
  },
});

export type TestWorkers = Parameters<Parameters<typeof harness.run>[0]>[0];
```

The object keys become the typed worker handles passed to `run()`.
The optional `bindings` token is type-only metadata for `worker.getEnv()` and is not passed to Wrangler.

When a worker uses `configPath`, `bun-test-cloudflare` reads that Wrangler config, injects
`define["process.env.NODE_ENV"] = "'test'"`, and runs `wrangler deploy --dry-run --outdir`
once per matching Worker configuration and Bun test run. Independent Worker builds run concurrently;
if any Worker has a custom build command, builds run in their configured order. Build output is
isolated under `node_modules/.btcf/worker-build/run-<id>/`. Test runs then use that script
without rebundling. On Wrangler 4.121.0 and later, config-file Workers use `prebuiltWorkerDir`
when Wrangler can load the emitted entry and its modules using the original rules. Generated slot
Workers, inline configs, and builds that need extra module rules use a resolved inline config.

On Wrangler 4.106.0 and later, `await workers.API.getExport()` gives a test access to the
default Worker's RPC methods. Obtain the export inside `harness.run()`. Calls use that run's
bindings, and the handle expires when the run ends.

## Use In Tests

```ts
import { expect, test } from "bun:test";
import { harness } from "./harness";

test("calls the backend worker", async () => {
  await harness.run(async (workers) => {
    const response = await workers.BACKEND.fetch("https://example.com/health");

    expect(response.status).toBe(200);
  });
});
```

`run()` leases a prewarmed Wrangler test server, resets its persistent storage before reuse, and returns it to the pool after the callback. For a process-local pool, the harness stops its workerd processes when the test, `describe` block or file that created the harness ends; a harness used again after that, such as one a shared module creates while the first test file imports it, starts a new pool on its next run. When test files share one global, a file's pool is kept for the next file instead (see [Reusing runtimes across test files](#reusing-runtimes-across-test-files)). A harness created in a `beforeAll` hook keeps its pool until the whole run ends, since Bun would end a scope tied to that hook before the tests it prepares for. Scope tracking needs the `bun-test-cloudflare/setup` preload. While another harness takes leases, a harness also closes the prewarmed servers nothing is using, so only the harness in use keeps workerd processes ready; runs in progress are left alone. Set `BUN_TEST_CLOUDFLARE_DISABLE_SERVER_PREWARM=1` to create and close a server for every `run()`.

### When the runtime dies

When a test times out, Bun kills every child process, including workerd and esbuild's service. If a run's workerd exits without the harness stopping it, whether Bun killed it or it crashed, that run and any lease on it reject at once with a `WorkerRuntimeCrashError` (`code: "ERR_WORKER_RUNTIME_CRASHED"`) instead of waiting on the dead runtime. The next `run()` starts a new runtime. A dead or unresponsive esbuild service is restarted on its next use (the `esbuild-service-restart` patch), and each Worker's format probe asks it only once per test file (`wrangler-guess-worker-format`), so resets don't depend on it.

### Isolated Worker slots

For harnesses that use supported storage, value, Images, internal service, and Durable Object bindings, `isolatedWorkerSlots` can amortize one workerd startup across multiple test runs while keeping each run's storage to itself:

```ts
const harness = createCloudflareHarness({
  workers: {
    BACKEND: { configPath: "wrangler.toml" },
  },
});
```

Eligible harnesses use four isolated slots by default. Each slot has namespaced Cache API access and unique D1, KV, R2, queue and Durable Object storage, which is reset after every run. A slot's Worker isolates serve its runs one after another, one isolate for each set of vars the runs give a Worker, so module-level state in a Worker's code (a cache in a global, say) lasts from one run to the next with the same vars in that slot, as it does from one request to the next in production; each run still gets its own bindings, vars and `process.env`. A harness with unsupported bindings uses the single-slot reset path even when you request multiple slots.

`prewarmedWorkerdPoolSize` defaults to `1`, avoiding duplicate startup and memory costs. Set it to `2` or higher only when tests need concurrent harness leases; another ready pool member can then serve leases while a generation rebuilds.

Use the `workers` handles, `server.fetch()`, or `server.getWorker()` supplied to `run()` so requests follow the active slot. A URL returned by `server.listen()` addresses the generation's first physical Worker and should not be used with slotted harnesses.

### Per-run vars and queue consumers

Use `harness.with()` to override vars by Worker key and control whether queued messages reach their consumers. A variant shares the original runtime when isolated slots are available. On the single-slot path it creates a separate harness.

```ts
const paused = harness.with({
  vars: { BACKEND: { APP_ENV: "integration" } },
  consumeQueues: false,
});
await paused.run(async (workers) => {
  await workers.BACKEND.fetch("https://example.com/health");
});
```

To keep a D1 schema across isolated runs, set `d1ResetMode: "truncate"` when creating the harness. The reset clears rows and resets autoincrement sequences. The default, `"drop"`, also removes the tables.

### Sharing one slot across a suite

Each standalone `run()` leases a clean slot and releases it afterward. A suite whose tests keep their data apart (for example, each in a project of its own) can hold one slot instead:

```ts
let lease: Awaited<ReturnType<typeof harness.lease>>;
beforeAll(async () => {
  lease = await harness.lease();
});
afterAll(() => lease.release());

test("uploads a PNG", async () => {
  await lease.run(async (workers) => {
    // Same Worker globals and storage as the lease's other runs.
  });
});
```

Runs in a lease never overlap. Each one waits for the background work it started and fails if a `waitUntil` promise it started rejected. After `release()`, the slot is reset like any other before it is used again. Keep `run()` for tests that need clean storage.

### Reusing runtimes across test files

On macOS and Linux, parallel Bun test workers with matching configurations can share a workerd runtime through a broker, including when Bun isolates the test files. Each run leases its own slot. The lease request carries that run’s Worker vars and queue-consumption settings, so processes can share a runtime even when their vars differ. Set `BUN_TEST_CLOUDFLARE_SHARED_SLOTS=0` to disable cross-process sharing.

Within a single Bun process, files that share a global can also reuse a file-scoped harness pool when the config and hook functions match. This works with Bun’s default serial execution or with:

```sh
bun test --parallel --no-isolate
```

`--no-isolate` keeps Bun's own state across files too: a file's `mock.module()`, `spyOn()`, globals and `process.env` changes are visible to the files after it in that worker. Use it for suites whose files undo what they change.

Bun ends a `--parallel` worker without running its exit hooks once its last file is done, and an interrupted run is killed, so every workerd a test process starts, and every temporary directory the harness and Miniflare make, is also listed for a detached watchdog. When the process has gone, the watchdog stops any of its workerd processes still running and removes the directories. If the watchdog was killed too, the next run clears what was left.

## Serve A Worker Over HTTP

`harness.serve()` exposes one worker on a local port for the length of a harness run, for tests that need a real HTTP server, such as browser tests:

```ts
const server = await harness.serve({ worker: "BACKEND" });
const response = await fetch(new URL("/health", server.url));
await server.stop();
```

Responses are rebuilt as Bun's native `Response` (the preload swaps the global for Miniflare's class, which `Bun.serve` rejects). Every `Set-Cookie` header is kept, Miniflare's internal `MF-*` headers are dropped, redirects are passed through rather than followed, and bodies are passed on as streams. Wrangler may still deliver a streamed body in larger chunks than the worker wrote. WebSocket upgrades are proxied: the worker's socket is bridged to the client's, including messages the worker sends before the client finishes connecting.

`fetch` handles requests before they reach the worker, for test-only routes such as seeding data. Return nothing to forward the request. Handlers run inside the harness run, so `getCloudflareHarnessRunContext()` works, and an error in one becomes a `500` instead of ending the run.

```ts
const server = await harness.serve({
  worker: "BACKEND",
  port: 43210,
  fetch: async (request, { workers }) => {
    if (new URL(request.url).pathname === "/__test/seed") {
      const env = await workers.BACKEND.getEnv();
      await env.KV.put("greeting", "hello");
      return Response.json({ ok: true });
    }
  },
});
```

### As A Browser Test Backend

`serveHarnessUntilExit()` registers a Bun test that serves until the process receives `SIGINT` or `SIGTERM`, then stops the server and ends the run cleanly (Miniflare's own signal handlers would otherwise exit the process straight away). A second signal, or a stop that takes longer than 10 seconds, falls back to the original handlers.

```ts
// e2e/backend.ts
import { serveHarnessUntilExit } from "bun-test-cloudflare";
import { harness } from "../src/tests/harness";

serveHarnessUntilExit(harness, { worker: "BACKEND", port: 43210 });
```

Run it with `bun test` so the preload and test lifecycle apply. With Playwright:

```ts
// playwright.config.ts
webServer: {
  command: "bun test ./e2e/backend.ts",
  url: "http://127.0.0.1:43210/health",
  reuseExistingServer: !process.env.CI,
},
```

## Profile Harness Time

Set `BUN_TEST_CLOUDFLARE_TIMINGS=1` to print phase timings for Worker startup, lease acquisition, callback execution, storage reset, and cleanup. Fixture tests also forward their captured Worker timing logs in this mode.

```sh
BUN_TEST_CLOUDFLARE_TIMINGS=1 bun test
```

## Binding Fixture Coverage

The binding fixture exercises locally simulated value and secret bindings, Analytics Engine, Assets, D1, Durable Objects, Email, Hyperdrive, KV, Queues, R2, Rate Limiting, service bindings, version metadata, and Workflows through `createCloudflareHarness()`. Browser Rendering, Images, Cache API, and Wasm have dedicated fixtures because they require specialized lifecycle or payload coverage.

The same suite catalogs every binding kind emitted by Wrangler's config converter and asserts whether isolated Worker slots may use it. Binding kinds without a deterministic local simulator are configuration-tested and must fall back to the single-slot reset path. When Wrangler adds a new kind, the catalog test fails until its isolation behavior is explicitly classified.

## OpenNext Applications

Build the Next application with `opennextjs-cloudflare build` before creating the
harness, then use the application's normal `wrangler.toml`. Relative worker and
asset paths, including `.open-next/assets`, are resolved from that config file.

```ts
import { createCloudflareHarness } from "bun-test-cloudflare";
import path from "node:path";

const appRoot = path.resolve(import.meta.dir, "..");

const harness = createCloudflareHarness({
  workers: {
    APP: {
      configPath: path.join(appRoot, "wrangler.toml"),
      name: "my-opennext-app",
    },
  },
});

await harness.run(async (workers) => {
  const response = await workers.APP.fetch("https://example.test/");
  expect(await response.text()).toContain("Expected rendered content");
});
```

## Lifecycle Events

Use `events.beforeRun` for per-run setup after Wrangler has started and before the test callback runs:

```ts
const harness = createCloudflareHarness({
  events: {
    beforeRun: async (workers) => {
      const env = await workers.BACKEND.getEnv();
      await env.DB.prepare("SELECT 1").run();
    },
  },
  workers: {
    BACKEND: { configPath: "./wrangler.toml" },
  },
});
```

## Worker Names

`createCloudflareHarness()` uses each worker config's `name` when calling Wrangler's `server.getWorker(name)`. If `name` is omitted, it falls back to the object key:

```ts
const harness = createCloudflareHarness({
  workers: {
    BACKEND: { configPath: "./wrangler.toml" },
  },
});

await harness.run(async (workers) => {
  await workers.BACKEND.fetch("https://example.com");
});
```

## Direct Server Access

The current Wrangler server is available inside `run()` when needed:

```ts
await harness.run(async (workers, server) => {
  const logs = server.getLogs();
  const env = await workers.BACKEND.getEnv();
  await env.IMAGES_BUCKET.put("fixture.png", new Uint8Array());
});
```

## Access The Active Run Context

Code called inside `harness.run()` can read the active workers and server without threading them through every helper:

```ts
import { getCloudflareHarnessRunContext } from "bun-test-cloudflare";

export async function createFixture() {
  const { workers } = getCloudflareHarnessRunContext<{
    BACKEND: { configPath: string; name: string };
  }>();
  const env = await workers.BACKEND.getEnv();

  await env.MY_BUCKET.put("fixture.txt", "hello");
}
```

The run context is backed by `AsyncLocalStorage`, so it is scoped to the current `harness.run()` callback and async work started from it. Calling `getCloudflareHarnessRunContext()` outside `harness.run()` throws.
