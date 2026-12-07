import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { semver } from "bun";
import {
  canUseFencedWorkerSlots,
  cleanupFencedWorkerSlots,
  collectWorkerModules,
  createFencedWorkerSlots,
  isSupportedSlotBinding,
  wranglerKeepsSecondaryRateLimits,
} from "../src/FencedWorkerSlots";

const installedWranglerKeepsSecondaryRateLimits = semver.satisfies(
  (require("wrangler/package.json") as { version: string }).version,
  ">=4.108.0",
);

test("a fenced Worker's modules leave out the build's copy of its main module", () => {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "btcf-main-copy-"));
  try {
    fs.writeFileSync(path.join(outdir, "entry.js"), "export default {};\n");
    fs.writeFileSync(path.join(outdir, "worker.js"), "export default {};\n");
    fs.writeFileSync(path.join(outdir, "chunk.js"), "export const chunk = 1;\n");
    fs.writeFileSync(path.join(outdir, "font.ttf"), "font");

    const modules = collectWorkerModules(
      outdir,
      [{ type: "Data", globs: ["**/*.ttf"] }],
      path.join(outdir, "worker.js"),
    );

    expect(modules.map((module) => `${module.kind}:${module.relPath}`).toSorted()).toEqual([
      "data:font.ttf",
      "js:chunk.js",
      "js:worker.js",
    ]);
  } finally {
    fs.rmSync(outdir, { force: true, recursive: true });
  }
});

const workerInput = (config: Record<string, unknown>) => ({ input: { config } as any, name: "worker" });

test("fenced Worker slots accept resettable storage and immutable value bindings", () => {
  expect(
    canUseFencedWorkerSlots([
      workerInput({
        d1_databases: [{ binding: "DB", database_id: "database", database_name: "database" }],
        durable_objects: { bindings: [{ class_name: "Counter", name: "COUNTER" }] },
        kv_namespaces: [{ binding: "KV", id: "namespace" }],
        r2_buckets: [{ binding: "BUCKET", bucket_name: "bucket" }],
        vars: { JSON: { enabled: true }, TEXT: "value" },
      }),
    ]),
  ).toBeTrue();
});

test("fenced Worker slots accept queues, static assets and bindings every slot can share", () => {
  const workerNames = new Set(["worker"]);
  for (const binding of [
    { dataset: "events", type: "analytics_engine" },
    { directory: "./assets", type: "assets" },
    { id: "hyperdrive", localConnectionString: "postgres://localhost/db", type: "hyperdrive" },
    { queue: "jobs", queue_name: "jobs", type: "queue" },
    { type: "send_email" },
    { type: "version_metadata" },
  ]) {
    expect({ binding, supported: isSupportedSlotBinding(binding, workerNames) }).toEqual({ binding, supported: true });
  }
  expect(isSupportedSlotBinding({ type: "queue" }, workerNames)).toBeFalse();
});

const rateLimit = { namespace_id: "1001", simple: { limit: 5, period: 60 }, type: "ratelimit" };

test.skipIf(!installedWranglerKeepsSecondaryRateLimits)(
  "fenced Worker slots accept rate limits with a namespace on Wrangler 4.108 and later",
  () => {
    const workerNames = new Set(["worker"]);
    expect(isSupportedSlotBinding(rateLimit, workerNames)).toBeTrue();
    expect(isSupportedSlotBinding({ type: "ratelimit" }, workerNames)).toBeFalse();
  },
);

test.skipIf(installedWranglerKeepsSecondaryRateLimits)(
  "fenced Worker slots reject rate limits before Wrangler 4.108, which drops them from every slot but the first",
  () => {
    expect(isSupportedSlotBinding(rateLimit, new Set(["worker"]))).toBeFalse();
  },
);

test("only Wrangler 4.108 and later keep the rate limits of Workers other than the primary one", () => {
  expect(wranglerKeepsSecondaryRateLimits("4.104.0")).toBeFalse();
  expect(wranglerKeepsSecondaryRateLimits("4.107.0")).toBeFalse();
  expect(wranglerKeepsSecondaryRateLimits("4.108.0")).toBeTrue();
  expect(wranglerKeepsSecondaryRateLimits("4.152.0")).toBeTrue();
});

test("fenced Worker slots reject unsupported, container, and unidentified storage bindings", () => {
  expect(
    canUseFencedWorkerSlots([workerInput({ services: [{ binding: "EXTERNAL", service: "external-worker" }] })]),
  ).toBeFalse();
  expect(canUseFencedWorkerSlots([workerInput({ kv_namespaces: [{ binding: "KV" }] })])).toBeFalse();
  expect(canUseFencedWorkerSlots([workerInput({ containers: [{ class_name: "ContainerWorker" }] })])).toBeFalse();
  // A Workflow whose class is in a Worker the harness doesn't run has nowhere to run in a slot.
  expect(
    canUseFencedWorkerSlots([
      workerInput({ workflows: [{ binding: "FLOW", class_name: "Flow", name: "flow", script_name: "elsewhere" }] }),
    ]),
  ).toBeFalse();
});

test("fenced Worker slots run Workflows, each slot its own copy, and share Vectorize", () => {
  expect(
    canUseFencedWorkerSlots([
      workerInput({
        vectorize: [{ binding: "INDEX", index_name: "index" }],
        workflows: [{ binding: "FLOW", class_name: "Flow", name: "flow" }],
      }),
    ]),
  ).toBeTrue();
});

test("fenced Worker slots support cyclic Worker bindings", () => {
  const workers = [
    {
      input: {
        config: {
          durable_objects: {
            bindings: [{ class_name: "SecondObject", name: "SECOND_OBJECT", script_name: "second-worker" }],
          },
          services: [{ binding: "SECOND", service: "second-worker" }],
        },
      } as any,
      name: "first-worker",
    },
    {
      input: {
        config: {
          durable_objects: {
            bindings: [{ class_name: "FirstObject", name: "FIRST_OBJECT", script_name: "first-worker" }],
          },
          services: [{ binding: "FIRST", service: "first-worker" }],
        },
      } as any,
      name: "second-worker",
    },
  ];

  expect(canUseFencedWorkerSlots(workers)).toBeTrue();
});

test("fenced Worker slots create per-slot supervisors and one native Durable Object host holding each slot's classes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-test-cloudflare-services-"));
  const main = path.join(root, "worker.js");
  fs.writeFileSync(main, "export class Counter {}\nexport default { fetch() { return new Response('ok'); } };\n");

  let cleanupDir: string | undefined;
  try {
    const slots = createFencedWorkerSlots(
      [
        {
          input: {
            config: {
              durable_objects: {
                bindings: [{ class_name: "Counter", name: "COUNTER", script_name: "service-worker" }],
              },
              main,
              name: "entry-worker",
              services: [{ binding: "SERVICE", service: "service-worker" }],
            },
          } as any,
          name: "entry-worker",
        },
        {
          input: {
            config: {
              main,
              migrations: [{ tag: "v1", new_sqlite_classes: ["Counter"] }],
              name: "service-worker",
            },
          } as any,
          name: "service-worker",
        },
      ],
      2,
    );
    cleanupDir = slots.cleanupDir;

    expect(slots.slotSupervisorNames).toEqual(["__btcf-supervisor--slot-0", "__btcf-supervisor--slot-1"]);
    const configs = slots.inputs.map((input) => (input as any).config);
    const byName = (name: string) => configs.find((config) => config.name === name);
    const slot0Supervisor = byName("__btcf-supervisor--slot-0");
    const slot1Supervisor = byName("__btcf-supervisor--slot-1");
    // One host for the Worker's classes, with a copy of each for every slot.
    const doHost = byName("service-worker--btcf-do");
    expect(configs.filter((config) => String(config.name).includes("--btcf-do"))).toHaveLength(1);
    expect(slot0Supervisor.durable_objects.bindings).toContainEqual({
      name: "DO_0",
      class_name: "Counter__btcf_slot0",
      script_name: "service-worker--btcf-do",
    });
    expect(slot1Supervisor.durable_objects.bindings).toContainEqual({
      name: "DO_0",
      class_name: "Counter__btcf_slot1",
      script_name: "service-worker--btcf-do",
    });
    expect(doHost.durable_objects.bindings).toEqual([
      { name: "__BTCF_SLOT_PROXY_0", class_name: "SlotBindingProxy", script_name: "__btcf-supervisor--slot-0" },
      { name: "__BTCF_SLOT_PROXY_1", class_name: "SlotBindingProxy", script_name: "__btcf-supervisor--slot-1" },
    ]);
    expect(doHost.migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["Counter__btcf_slot0", "Counter__btcf_slot1"] },
    ]);
    expect(slots.workerSpecs[0]?.bindings.SERVICE).toEqual({ kind: "service", target: "service-worker" });
    expect(slots.workerSpecs[0]?.bindings.COUNTER).toEqual({ kind: "do", sup: "DO_0" });
  } finally {
    cleanupFencedWorkerSlots(cleanupDir);
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test("fenced Worker slots isolate per-slot storage, queue, and rate limit identities on supervisors", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-test-cloudflare-slots-"));
  const main = path.join(root, "worker.js");
  fs.writeFileSync(main, "export default { fetch() { return new Response('ok'); } };\n");

  let cleanupDir: string | undefined;
  try {
    const slots = createFencedWorkerSlots(
      [
        workerInput({
          d1_databases: [{ binding: "DB", database_id: "database", database_name: "database" }],
          find_additional_modules: true,
          kv_namespaces: [{ binding: "KV", id: "namespace" }],
          main,
          name: "worker",
          queues: {
            consumers: [{ dead_letter_queue: "jobs-failed", queue: "jobs" }],
            producers: [{ binding: "JOBS", queue: "jobs" }],
          },
          r2_buckets: [{ binding: "BUCKET", bucket_name: "bucket" }],
          ratelimits: [{ name: "LIMITER", namespace_id: "1001", simple: { limit: 5, period: 60 } }],
        }),
      ],
      2,
    );
    cleanupDir = slots.cleanupDir;
    const firstConfig = (slots.inputs[0] as any).config;
    const secondConfig = (slots.inputs[1] as any).config;

    expect(slots.slotSupervisorNames).toEqual(["__btcf-supervisor--slot-0", "__btcf-supervisor--slot-1"]);
    expect(firstConfig.kv_namespaces[0].id).toBe("namespace--btcf-slot-0");
    expect(secondConfig.kv_namespaces[0].id).toBe("namespace--btcf-slot-1");
    expect(firstConfig.d1_databases[0].database_id).toBe("database--btcf-slot-0");
    expect(secondConfig.r2_buckets[0].bucket_name).toBe("bucket--btcf-slot-1");
    expect(secondConfig.queues.producers[0].queue).toBe("jobs--btcf-slot-1");
    expect(secondConfig.queues.consumers[0]).toEqual({
      dead_letter_queue: "jobs-failed--btcf-slot-1",
      queue: "jobs--btcf-slot-1",
    });
    expect(firstConfig.ratelimits[0].namespace_id).not.toBe(secondConfig.ratelimits[0].namespace_id);
  } finally {
    cleanupFencedWorkerSlots(cleanupDir);
    fs.rmSync(root, { force: true, recursive: true });
  }
});
