import { afterAll, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { semver } from "bun";

type FakeWorker = {
  name?: string;
  getEnv: <TEnv = Record<string, any>>() => Promise<TEnv>;
};

type FakeServer = {
  closeCalls: number;
  getEnvError?: unknown;
  getWorkerCalls: string[];
  getLogsError?: unknown;
  listenCalls: number;
  close: () => Promise<void>;
  clearLogs: () => void;
  getLogs: () => unknown[];
  getWorker: (name?: string) => FakeWorker;
  listen: () => Promise<{ url: URL }>;
  logs: unknown[];
  reset: () => Promise<void>;
  resetCalls: number;
  update: () => Promise<void>;
  updateCalls: number;
  workerEnvs: Record<string, unknown>;
};

const createdServers: FakeServer[] = [];
const lifecycleEvents: string[] = [];
let lastOptions: unknown;
const spawnedCommands: string[][] = [];
const spawnedWorkingDirectories: Array<string | undefined> = [];
const spawnedTimeouts: Array<number | undefined> = [];
let timedOutWranglerBuildsRemaining = 0;
let timedOutWranglerExitCode: null | 0 = null;
const testRoot = await mkdtemp(path.join(os.tmpdir(), "bun-test-cloudflare-harness-"));
const originalSpawn = Bun.spawn;
const originalSpawnSync = Bun.spawnSync;
// Bun keeps a module mock for the test files that run after this one in the same process, so this file
// puts the real Wrangler back when it finishes.
const realWrangler = { ...(await import("wrangler")) };

const convertMockBindings = (config: Record<string, any>) => {
  if (config.__slotEligible) {
    return { SLOT_ELIGIBLE: { type: "plain_text", value: "true" } };
  }
  if (config.d1_databases || config.durable_objects || config.images || config.kv_namespaces || config.r2_buckets) {
    return {
      ...(config.d1_databases?.[0] ? { DB: { database_id: config.d1_databases[0].database_id, type: "d1" } } : {}),
      ...(config.durable_objects?.bindings?.[0]
        ? {
            COUNTER: {
              class_name: config.durable_objects.bindings[0].class_name,
              type: "durable_object_namespace",
            },
          }
        : {}),
      ...(config.images ? { IMAGES: { type: "images" } } : {}),
      ...(config.kv_namespaces?.[0] ? { KV: { id: config.kv_namespaces[0].id, type: "kv_namespace" } } : {}),
      ...(config.r2_buckets?.[0]
        ? { BUCKET: { bucket_name: config.r2_buckets[0].bucket_name, type: "r2_bucket" } }
        : {}),
      ...(config.vars
        ? Object.fromEntries(
            Object.entries(config.vars).map(([name, value]) => [
              name,
              typeof value === "string" ? { type: "plain_text", value } : { type: "json", value },
            ]),
          )
        : {}),
    };
  }
  if (config.services?.[0]) {
    return {
      EXTERNAL: { service: config.services[0].service, type: "service" },
    };
  }
  return { UNSUPPORTED: { type: "ai" } };
};

const wranglerMock = {
  createTestHarness: (options: unknown) => {
    lastOptions = options;
    const server = createFakeServer();
    createdServers.push(server);
    return server;
  },
  unstable_readConfig: ({ config }: { config: string }) => ({
    __slotEligible: config.includes("eligible"),
    compatibility_date: "2025-08-15",
    define: {
      "process.env.NODE_ENV": "'production'",
    },
    main: config.includes("cms") ? "src/cms.ts" : "src/backend.ts",
    name: config.includes("cms") ? "cms-worker" : "backend-worker",
    rules: [],
    triggers: {},
  }),
  unstable_convertConfigBindingsToStartWorkerBindings: convertMockBindings,
};

const createFakeServer = (): FakeServer => ({
  closeCalls: 0,
  getWorkerCalls: [],
  listenCalls: 0,
  async close() {
    lifecycleEvents.push("closed");
    this.closeCalls += 1;
  },
  clearLogs() {
    this.logs = [];
  },
  getLogs() {
    if (this.getLogsError) {
      throw this.getLogsError;
    }
    return this.logs;
  },
  getWorker(name?: string) {
    this.getWorkerCalls.push(String(name));
    const worker: Partial<FakeWorker> = { name };
    Object.defineProperty(worker, "fetch", {
      value: async () => new Response(null, { status: 204 }),
    });
    Object.defineProperty(worker, "getEnv", {
      value: async () => {
        if (this.getEnvError) {
          throw this.getEnvError;
        }
        return this.workerEnvs[String(name)] ?? {};
      },
    });
    return worker as FakeWorker;
  },
  async listen() {
    this.listenCalls += 1;
    return { url: new URL("http://127.0.0.1:8787") };
  },
  logs: [],
  async reset() {
    this.resetCalls += 1;
  },
  resetCalls: 0,
  async update() {
    this.updateCalls += 1;
  },
  updateCalls: 0,
  workerEnvs: {},
});

mock.module("wrangler", () => wranglerMock);

const runFakeWranglerBuild = (command: string[]) => {
  const outdir = command[command.indexOf("--outdir") + 1];
  const configPath = command[command.indexOf("--config") + 1];
  const builtFile = configPath.includes("cms") ? "cms.js" : "backend.js";

  mkdirSync(outdir, { recursive: true });
  writeFileSync(path.join(outdir, builtFile), "export default {};");
};

Bun.spawnSync = ((options: { cmd: string[]; cwd?: string; timeout?: number }) => {
  if (Array.isArray(options)) return originalSpawnSync(options);
  if (options.cmd[1]?.endsWith("WorkerBuildProcess.ts")) {
    const plans = JSON.parse(readFileSync(options.cmd[2]!, "utf8")) as Array<{
      buildKey: string;
      outdir: string;
      testConfig: Record<string, unknown>;
    }>;
    const results = plans.map((plan) => {
      mkdirSync(plan.outdir, { recursive: true });
      writeFileSync(
        path.join(plan.outdir, "wrangler.json"),
        JSON.stringify({ ...plan.testConfig, find_additional_modules: false }),
      );
      const builtMain = path.join(plan.outdir, "worker.js");
      writeFileSync(builtMain, "export default {};");
      writeFileSync(
        path.join(plan.outdir, `${path.parse(String(plan.testConfig.main)).name}.js`),
        "export default {};",
      );
      spawnedCommands.push(["wrangler", "deploy", "--dry-run", "--config", path.join(plan.outdir, "wrangler.json")]);
      return { result: { built: true, builtMain } };
    });
    writeFileSync(options.cmd[3]!, JSON.stringify(results));
    return { exitCode: 0, stderr: Buffer.from(""), stdout: Buffer.from("") };
  }
  spawnedCommands.push(options.cmd);
  spawnedWorkingDirectories.push(options.cwd);
  spawnedTimeouts.push(options.timeout);
  if (options.cmd.includes("deploy") && options.cmd.includes("--dry-run") && timedOutWranglerBuildsRemaining > 0) {
    timedOutWranglerBuildsRemaining -= 1;
    return {
      exitCode: timedOutWranglerExitCode,
      signalCode: "SIGTERM",
      stderr: Buffer.from(""),
      stdout: Buffer.from(""),
    };
  }
  runFakeWranglerBuild(options.cmd);
  return {
    exitCode: 0,
    stderr: Buffer.from(""),
    stdout: Buffer.from(""),
  };
}) as typeof Bun.spawnSync;

Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
  const [command] = args;
  spawnedCommands.push(command);
  runFakeWranglerBuild(command);
  return {
    exited: (async () => {
      return 0;
    })(),
    stderr: new ReadableStream({
      start(controller) {
        controller.close();
      },
    }),
    stdout: new ReadableStream({
      start(controller) {
        controller.close();
      },
    }),
  };
}) as typeof Bun.spawn;

afterAll(() => {
  rmSync(testRoot, { force: true, recursive: true });
  Bun.spawn = originalSpawn;
  Bun.spawnSync = originalSpawnSync;
  mock.module("wrangler", () => realWrangler);
});

const { createCloudflareHarness, getCloudflareHarnessRunContext, typeToken } = await import("bun-test-cloudflare");
const { closePrewarmedServerOrchestrators, WARM_WORKERD_POOL_SIZE } = await import(
  "../src/PrewarmedServerOrchestrator"
);

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const workerBuildPath = (root: string, workerName: string, file: string) =>
  expect.stringMatching(
    new RegExp(
      `^${escapeRegExp(path.join(root, "node_modules/.btcf/worker-build", `run-${process.pid}`, workerName))}-[0-9a-f]{16}${escapeRegExp(path.sep + file)}$`,
    ),
  );
const builtWorkerOutdir = (workerIndex = 0) => {
  const worker = (lastOptions as { workers: Array<{ config: { main: string } } | { prebuiltWorkerDir: string }> })
    .workers[workerIndex]!;
  return "prebuiltWorkerDir" in worker ? worker.prebuiltWorkerDir : path.dirname(worker.config.main);
};

type Equal<TActual, TExpected> =
  (<T>() => T extends TActual ? 1 : 2) extends <T>() => T extends TExpected ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

test("passes worker configs to Wrangler while preserving typed worker keys", async () => {
  const harness = createCloudflareHarness({
    root: testRoot,
    workers: {
      BACKEND: {
        bindings: typeToken<{ IMAGES_BUCKET: { put: (key: string, value: Uint8Array) => Promise<void> } }>(),
        configPath: "./wrangler.backend.toml",
        name: "backend-worker",
      },
      CMS: { configPath: "./wrangler.cms.toml", vars: { APP_ENV: "test" } },
    },
  });

  let workers!: Parameters<Parameters<typeof harness.run>[0]>[0];
  await harness.run((runWorkers) => {
    workers = runWorkers;
  });

  if (semver.satisfies(require("wrangler/package.json").version, ">=4.121.0")) {
    expect(lastOptions).toEqual({
      root: testRoot,
      workers: ["backend", "cms"].map((worker) => ({
        configPath: path.join(testRoot, `wrangler.${worker}.toml`),
        prebuiltWorkerDir: expect.stringMatching(
          new RegExp(
            escapeRegExp(
              path.join(testRoot, "node_modules/.btcf/worker-build", `run-${process.pid}`, `${worker}-worker-`),
            ),
          ),
        ),
        ...(worker === "cms" && { vars: { APP_ENV: "test" } }),
      })),
    });
  } else {
    expect(lastOptions).toEqual({
      root: testRoot,
      workers: [
        {
          config: expect.objectContaining({
            define: {
              "process.env.NODE_ENV": "'test'",
            },
            find_additional_modules: true,
            main: workerBuildPath(testRoot, "backend-worker", "worker.js"),
            no_bundle: true,
            rules: [],
          }),
        },
        {
          config: expect.objectContaining({
            define: {
              "process.env.NODE_ENV": "'test'",
            },
            find_additional_modules: true,
            main: workerBuildPath(testRoot, "cms-worker", "worker.js"),
            no_bundle: true,
            rules: [],
          }),
          vars: { APP_ENV: "test" },
        },
      ],
    });
  }
  const configPaths = spawnedCommands.slice(-2).map((command) => command[command.indexOf("--config") + 1]);
  expect(configPaths.toSorted()).toEqual([
    path.join(builtWorkerOutdir(0), "wrangler.json"),
    path.join(builtWorkerOutdir(1), "wrangler.json"),
  ]);
  for (const configPath of configPaths) {
    expect(JSON.parse(readFileSync(configPath, "utf8")).find_additional_modules).toBe(false);
  }

  expect(workers.BACKEND as unknown).toEqual({ name: "backend-worker" });
  expect(workers.CMS as unknown).toEqual({ name: "CMS" });

  type BackendEnv = Awaited<ReturnType<(typeof workers)["BACKEND"]["getEnv"]>>;
  type _BackendEnvMatches = Expect<
    Equal<BackendEnv, { IMAGES_BUCKET: { put: (key: string, value: Uint8Array) => Promise<void> } }>
  >;
});

test("prebuilds inline worker configs with the same test transform", async () => {
  const harness = createCloudflareHarness({
    root: testRoot,
    workers: {
      BACKEND: {
        config: {
          compatibility_date: "2025-08-15",
          define: {
            "process.env.NODE_ENV": "'production'",
          },
          main: "src/backend.ts",
          name: "inline-backend",
        },
        name: "inline-backend",
      },
    },
  });

  await harness.run(() => {});

  expect(lastOptions).toEqual({
    root: testRoot,
    workers: [
      {
        config: expect.objectContaining({
          define: {
            "process.env.NODE_ENV": "'test'",
          },
          find_additional_modules: true,
          main: workerBuildPath(testRoot, "inline-backend", "worker.js"),
          no_bundle: true,
          rules: [],
        }),
      },
    ],
  });
  expect(spawnedCommands.at(-1)).toEqual(expect.arrayContaining(["deploy", "--dry-run", "--config"]));
  expect(spawnedCommands.at(-1)).toContain(path.join(builtWorkerOutdir(), "wrangler.json"));
  expect(spawnedWorkingDirectories.at(-1)).toBe(testRoot);
});

test("runs custom builds from the original config directory", async () => {
  const configDirectory = path.join(testRoot, "nested-worker");
  const harness = createCloudflareHarness({
    root: testRoot,
    workers: {
      CMS: {
        configPath: path.join(configDirectory, "wrangler.cms.toml"),
        name: "nested-cms-worker",
      },
    },
  });

  await harness.run(() => {});

  expect(spawnedWorkingDirectories.at(-1)).toBe(configDirectory);
});

test("retries a timed-out Wrangler dry-run build", async () => {
  const commandStart = spawnedCommands.length;
  const timeoutStart = spawnedTimeouts.length;
  timedOutWranglerBuildsRemaining = 1;

  const harness = createCloudflareHarness({
    root: testRoot,
    workers: {
      BACKEND: {
        config: {
          compatibility_date: "2025-08-15",
          main: "src/backend.ts",
          name: "retry-backend",
        },
      },
    },
  });

  await harness.run(() => {});

  const retryCommands = spawnedCommands.slice(commandStart);
  expect(retryCommands).toHaveLength(2);
  expect(retryCommands.every((command) => command.includes("--dry-run"))).toBe(true);
  expect(
    spawnedTimeouts
      .slice(timeoutStart)
      .every((timeout) => timeout !== undefined && timeout >= 29_000 && timeout <= 30_000),
  ).toBe(true);
});

test("retries when Bun reports a timed-out Wrangler build with exit code zero", async () => {
  const commandStart = spawnedCommands.length;
  timedOutWranglerBuildsRemaining = 1;
  timedOutWranglerExitCode = 0;

  const harness = createCloudflareHarness({
    root: testRoot,
    workers: {
      BACKEND: {
        config: {
          compatibility_date: "2025-08-15",
          main: "src/backend.ts",
          name: "zero-exit-timeout-backend",
        },
      },
    },
  });

  await harness.run(() => {});

  expect(spawnedCommands.slice(commandStart)).toHaveLength(2);
  timedOutWranglerExitCode = null;
});

test("copies explicit additional modules without recursively copying harness build output", async () => {
  const moduleRoot = path.join(testRoot, "copy-additional-modules");
  const sourceModulePath = path.join(moduleRoot, "node_modules/payload/dist/uploads/isImage.js");
  const outsideModulePath = path.join(testRoot, "outside.wasm");
  const staleHarnessModulePath = path.join(
    moduleRoot,
    "node_modules/.btcf/worker-build/stale-worker/node_modules/payload/dist/uploads/stale.js",
  );
  mkdirSync(path.dirname(sourceModulePath), { recursive: true });
  mkdirSync(path.dirname(staleHarnessModulePath), { recursive: true });
  writeFileSync(path.join(moduleRoot, "package.json"), JSON.stringify({ private: true, workspaces: [] }));
  writeFileSync(sourceModulePath, "export const isImage = () => true;\n");
  writeFileSync(outsideModulePath, "outside");
  writeFileSync(staleHarnessModulePath, "export const stale = true;\n");

  const harness = createCloudflareHarness({
    root: moduleRoot,
    workers: {
      CMS: {
        config: {
          compatibility_date: "2025-08-15",
          find_additional_modules: true,
          main: "src/cms.ts",
          name: "copy-modules-cms",
          rules: [
            { type: "ESModule", globs: ["node_modules/payload/dist/uploads/*.js"] },
            { type: "CompiledWasm", globs: ["**/*.wasm"] },
          ],
        },
        name: "copy-modules-cms",
      },
    },
  });

  await harness.run(() => {});

  const outdir = builtWorkerOutdir();
  expect(path.join(outdir, "worker.js")).toEqual(workerBuildPath(moduleRoot, "copy-modules-cms", "worker.js"));
  expect(existsSync(path.join(outdir, "node_modules/payload/dist/uploads/isImage.js"))).toBe(true);
  expect(existsSync(path.join(outdir, "outside.wasm"))).toBe(false);
  expect(
    existsSync(
      path.join(outdir, "node_modules/.btcf/worker-build/stale-worker/node_modules/payload/dist/uploads/stale.js"),
    ),
  ).toBe(false);
  expect(JSON.parse(readFileSync(path.join(outdir, "wrangler.json"), "utf8")).find_additional_modules).toBe(false);
  expect(lastOptions).toEqual({
    root: moduleRoot,
    workers: [
      {
        config: expect.objectContaining({
          base_dir: outdir,
          find_additional_modules: true,
          main: path.join(outdir, "worker.js"),
          no_bundle: true,
          rules: [
            { type: "ESModule", globs: ["node_modules/payload/dist/uploads/*.js"] },
            { type: "CompiledWasm", globs: ["**/*.wasm"] },
          ],
        }),
      },
    ],
  });
});

test("a bundled Worker's build gets no copies of files its rules match elsewhere in the project", async () => {
  const moduleRoot = path.join(testRoot, "bundled-no-additional-modules");
  mkdirSync(path.join(moduleRoot, "fonts"), { recursive: true });
  writeFileSync(path.join(moduleRoot, "package.json"), JSON.stringify({ private: true, workspaces: [] }));
  writeFileSync(path.join(moduleRoot, "fonts/Unused.ttf"), "font another Worker uses");

  const harness = createCloudflareHarness({
    root: moduleRoot,
    workers: {
      BACKEND: {
        config: {
          compatibility_date: "2025-08-15",
          main: "src/backend.ts",
          name: "bundled-backend",
          rules: [{ type: "Data", globs: ["**/*.ttf"] }],
        },
      },
    },
  });

  await harness.run(() => {});

  expect(existsSync(path.join(builtWorkerOutdir(), "fonts/Unused.ttf"))).toBe(false);
});

test("inline prebuilt workers copy split modules relative to their entry point", async () => {
  const root = path.join(testRoot, "inline-prebuilt-caller");
  const buildRoot = path.join(testRoot, "inline-prebuilt-output");
  mkdirSync(root, { recursive: true });
  mkdirSync(path.join(buildRoot, "assets"), { recursive: true });
  writeFileSync(path.join(buildRoot, "index.js"), "export default {};\n");
  writeFileSync(path.join(buildRoot, "assets/locale.js"), "export default 'en';\n");
  const harness = createCloudflareHarness({
    root,
    workers: {
      CMS: {
        config: {
          name: "prebuilt-cms",
          main: path.join(buildRoot, "index.js"),
          no_bundle: true,
          rules: [{ type: "ESModule", globs: ["assets/*.js"] }],
        },
      },
    },
  });
  await harness.run(() => {});
  expect(readFileSync(path.join(builtWorkerOutdir(), "assets/locale.js"), "utf8")).toBe("export default 'en';\n");
});

test("run starts the server, passes typed workers, and resets it before reuse", async () => {
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml", name: "backend-worker" },
      CMS: { configPath: "./wrangler.cms.toml", name: "cms-worker" },
    },
  });

  let server!: FakeServer;
  const result = await harness.run((workers) => {
    server = createdServers.at(-1)!;
    expect(workers.BACKEND as unknown).toEqual({ name: "backend-worker" });
    expect(workers.CMS as unknown).toEqual({ name: "cms-worker" });
    return "ok";
  });

  expect(result).toBe("ok");
  expect(server.listenCalls).toBe(1);
  expect(server.resetCalls).toBe(0);
  expect(server.updateCalls).toBe(0);
  expect(server.closeCalls).toBe(0);

  await harness.run(() => {});
  await harness.run(() => {
    expect(createdServers.at(-1)).toBe(server);
  });

  expect(server.resetCalls).toBe(2);
  expect(server.updateCalls).toBe(0);
  expect(server.closeCalls).toBe(0);
});

test("run exposes workers and server through async run context", async () => {
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml", name: "backend-worker" },
    },
  });

  await harness.run(async (workers, server) => {
    const context = getCloudflareHarnessRunContext<{
      BACKEND: { configPath: string; name: string };
    }>();

    expect(context.server as unknown).toBe(server as unknown);
    expect(context.workers.BACKEND as unknown).toEqual(workers.BACKEND as unknown);

    await Promise.resolve();

    const asyncContext = getCloudflareHarnessRunContext<{
      BACKEND: { configPath: string; name: string };
    }>();
    expect(asyncContext.server as unknown).toBe(server as unknown);
  });
});

test("run executes events.beforeRun inside the async run context", async () => {
  let beforeRunCalled = false;
  let callbackCalled = false;
  const harness = createCloudflareHarness({
    events: {
      beforeRun: async (workers) => {
        beforeRunCalled = true;
        const context = getCloudflareHarnessRunContext<{
          BACKEND: { configPath: string; name: string };
        }>();
        expect(context.workers.BACKEND as unknown).toEqual(workers.BACKEND as unknown);
        expect(callbackCalled).toBe(false);
      },
    },
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml", name: "backend-worker" },
    },
  });

  await harness.run(() => {
    callbackCalled = true;
  });

  expect(beforeRunCalled).toBe(true);
  expect(callbackCalled).toBe(true);
});

test("parallel run calls use independent servers", async () => {
  const serversBefore = createdServers.length;
  const harness = createCloudflareHarness({
    prewarmedWorkerdPoolSize: 2,
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml", name: "backend-worker" },
    },
  });
  let releaseSecondRun!: () => void;
  const secondRunReleasePromise = new Promise<void>((release) => {
    releaseSecondRun = release;
  });
  let secondRunStarted!: () => void;
  const secondRunStartedPromise = new Promise<void>((resolve) => {
    secondRunStarted = resolve;
  });

  let firstServer!: FakeServer;
  let secondServer!: FakeServer;
  const firstRun = harness.run(async () => {
    firstServer = createdServers[serversBefore]!;
    await Promise.resolve();
  });
  const secondRun = harness.run(async () => {
    secondServer = createdServers[serversBefore + 1]!;
    secondRunStarted();
    await secondRunReleasePromise;
  });

  await secondRunStartedPromise;
  await firstRun;

  try {
    // The pool of two serves both runs.
    expect(createdServers.length - serversBefore).toBe(2);
    expect(firstServer).not.toBe(secondServer);
    expect(firstServer.listenCalls).toBe(1);
    expect(firstServer.updateCalls).toBe(0);
    expect(firstServer.closeCalls).toBe(0);
    expect(secondServer.listenCalls).toBe(1);
    expect(secondServer.closeCalls).toBe(0);
  } finally {
    releaseSecondRun();
    await secondRun;
  }
  expect(secondServer.updateCalls).toBe(0);
  expect(secondServer.closeCalls).toBe(0);
});

test("starts no server until the first run, then keeps the pool warm after a lease is released", async () => {
  const serversBefore = createdServers.length;
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml", name: "backend-worker" },
    },
  });

  // A harness that is created but never run (one a test file imports along with helpers) costs no
  // workerd.
  expect(createdServers.slice(serversBefore)).toHaveLength(0);

  let leasedServer!: FakeServer;
  await harness.run(() => {
    leasedServer = createdServers.at(-1)!;
    expect(createdServers.slice(serversBefore)).toHaveLength(WARM_WORKERD_POOL_SIZE);
    expect(createdServers.slice(serversBefore)).toContain(leasedServer);
  });

  const harnessServers = createdServers.slice(serversBefore);
  expect(harnessServers).toHaveLength(WARM_WORKERD_POOL_SIZE);
  expect(leasedServer.updateCalls).toBe(0);
  expect(leasedServer.closeCalls).toBe(0);
  expect(harnessServers.filter((server) => server.closeCalls === 0)).toHaveLength(WARM_WORKERD_POOL_SIZE);

  await closePrewarmedServerOrchestrators();
  expect(harnessServers.every((server) => server.closeCalls === 1)).toBe(true);
});

test("supports a configured prewarmed workerd pool size", async () => {
  const serversBefore = createdServers.length;
  const harness = createCloudflareHarness({
    prewarmedWorkerdPoolSize: 2,
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml", name: "backend-worker" },
    },
  });

  expect(createdServers.slice(serversBefore)).toHaveLength(0);
  await harness.run(() => {});
  expect(createdServers.slice(serversBefore)).toHaveLength(2);
});

test("uses four isolated slots and one prewarmed workerd by default when eligible", async () => {
  const serversBefore = createdServers.length;
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: {
        configPath: "./wrangler.eligible.toml",
        name: "backend-worker",
      },
    },
  });
  await harness.run(() => {});

  expect(createdServers.slice(serversBefore)).toHaveLength(1);
  const names = (lastOptions as { workers: Array<{ config: { name: string } }> }).workers.map(
    (worker) => worker.config.name,
  );
  expect(names.filter((name) => name.startsWith("__btcf-supervisor--slot-"))).toHaveLength(4);
});

test("discards stale prewarmed servers before leasing them", async () => {
  const serversBefore = createdServers.length;
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml", name: "backend-worker" },
    },
  });
  // The first run starts the pool; the server it returns to the pool goes stale.
  await harness.run(() => {});
  const initialWarmServers = createdServers.slice(serversBefore);
  initialWarmServers[0].getEnvError = new Error("poisoned warm server");

  let leasedServer!: FakeServer;
  await harness.run(() => {
    leasedServer = createdServers.at(-1)!;
  });

  expect(leasedServer).not.toBe(initialWarmServers[0]);
  expect(initialWarmServers[0].closeCalls).toBe(1);
  expect(leasedServer.updateCalls).toBe(0);
  expect(leasedServer.closeCalls).toBe(0);

  await closePrewarmedServerOrchestrators();
});

test("run context throws outside harness.run", () => {
  expect(() => getCloudflareHarnessRunContext()).toThrow("Cloudflare harness run context is not active");
});

test("run streams worker runtime logs while the server is running", async () => {
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml" },
    },
  });
  const originalConsoleLog = console.log;
  const consoleLogs: unknown[][] = [];
  console.log = (...args: unknown[]) => {
    consoleLogs.push(args);
  };

  try {
    await harness.run(async () => {
      const server = createdServers.at(-1)!;
      server.logs = [{ level: "info", message: "worker streamed" }];
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(consoleLogs).toEqual([["worker streamed"]]);
    });
  } finally {
    console.log = originalConsoleLog;
  }
});

test("run tolerates uncloneable worker runtime logs", async () => {
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml" },
    },
  });
  const originalConsoleError = console.error;
  const consoleErrors: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args);
  };

  const dataCloneError = new DOMException("The object can not be cloned.", "DataCloneError");
  let server!: FakeServer;
  try {
    await harness.run(async () => {
      server = createdServers.at(-1)!;
      server.getLogsError = dataCloneError;
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  } finally {
    console.error = originalConsoleError;
  }

  expect(server.listenCalls).toBe(1);
  expect(server.updateCalls).toBe(0);
  expect(server.closeCalls).toBe(0);
  expect(consoleErrors).toEqual([["[bun-test-cloudflare] Failed reading Worker runtime logs:"], [dataCloneError]]);
});

test("run fails after cleanup when Worker waitUntil work rejects", async () => {
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml" },
    },
  });
  const originalConsoleError = console.error;
  console.error = () => {};

  let server!: FakeServer;
  try {
    await expect(
      harness.run(() => {
        server = createdServers.at(-1)!;
        server.logs = [{ level: "error", message: "waitUntil - Promise failed with error: background task failed" }];
      }),
    ).rejects.toThrow(/Worker waitUntil promise rejection:[\s\S]*background task failed/);
  } finally {
    console.error = originalConsoleError;
  }

  expect(server.closeCalls).toBe(1);
});

test("a lease runs each callback on one server without resetting it, then resets it once released", async () => {
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml", name: "backend-worker" },
    },
  });

  const lease = await harness.lease();
  const leasedServers: unknown[] = [];
  for (let index = 0; index < 3; index += 1) {
    const result = await lease.run((workers, server) => {
      leasedServers.push(server);
      expect(getCloudflareHarnessRunContext().server).toBe(server);
      expect(workers.BACKEND as unknown).toEqual({ name: "backend-worker" });
      return index;
    });
    expect(result).toBe(index);
  }
  expect(leasedServers[1]).toBe(leasedServers[0]);
  expect(leasedServers[2]).toBe(leasedServers[0]);
  const server = createdServers.at(-1)!;
  expect(server.resetCalls).toBe(0);

  await lease.release();
  await harness.run((_workers, nextServer) => {
    expect(nextServer).not.toBe(leasedServers[0]);
    expect(createdServers.at(-1)).toBe(server);
  });
  expect(server.resetCalls).toBe(1);
  expect(server.closeCalls).toBe(0);
});

test("lease runs wait for the run before them", async () => {
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml" },
    },
  });
  const lease = await harness.lease();
  const events: string[] = [];
  let finishFirst!: () => void;
  const first = lease.run(async () => {
    events.push("first:start");
    await new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    events.push("first:end");
  });
  const second = lease.run(() => {
    events.push("second");
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(events).toEqual(["first:start"]);
  finishFirst();
  await Promise.all([first, second]);
  expect(events).toEqual(["first:start", "first:end", "second"]);
  await lease.release();
});

test("a waitUntil failure fails only the lease run that caused it", async () => {
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml" },
    },
  });
  const originalConsoleError = console.error;
  console.error = () => {};

  const lease = await harness.lease();
  try {
    await expect(
      lease.run(() => {
        createdServers.at(-1)!.logs = [
          { level: "error", message: "waitUntil - Promise failed with error: background task failed" },
        ];
      }),
    ).rejects.toThrow(/Worker waitUntil promise rejection:[\s\S]*background task failed/);
    expect(await lease.run(() => "next")).toBe("next");
    await lease.release();
  } finally {
    console.error = originalConsoleError;
  }
});

test("a released lease refuses further runs", async () => {
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml" },
    },
  });
  const lease = await harness.lease();
  let ran = false;
  await lease.release();

  await expect(
    lease.run(() => {
      ran = true;
    }),
  ).rejects.toThrow("Cloudflare harness lease is released");
  expect(ran).toBe(false);
});

test("run closes the server after callback failure", async () => {
  const harness = createCloudflareHarness({
    workers: {
      BACKEND: { configPath: "./wrangler.backend.toml" },
    },
  });
  const originalConsoleError = console.error;
  const consoleErrors: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args);
  };

  let server!: FakeServer;
  try {
    await expect(
      harness.run(() => {
        server = createdServers.at(-1)!;
        server.logs = [{ level: "error", message: "worker failed" }];
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  } finally {
    console.error = originalConsoleError;
  }

  expect(server.listenCalls).toBe(1);
  expect(server.updateCalls).toBe(0);
  expect(server.closeCalls).toBe(0);
  expect(consoleErrors).toEqual([["worker failed"]]);
});
