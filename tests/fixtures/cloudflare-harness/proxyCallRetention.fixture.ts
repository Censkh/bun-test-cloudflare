import { afterAll, beforeAll, expect, test } from "bun:test";
import { createRequire } from "node:module";

type Counter = { increment(delayMs: number): Promise<string> };
type CounterEnv = { COUNTER: { get(id: unknown): Counter; idFromName(name: string): unknown } };

// Wrangler's Miniflare, as the setup preload patched it. A harness's env wraps these proxies in its
// own, so only Miniflare's bindings show whether the proxies themselves are kept.
const { convertV4MiniflareOptions, Miniflare } = createRequire(require.resolve("wrangler"))("miniflare");
let miniflare: { dispose(): Promise<void>; getBindings(): Promise<CounterEnv> } | undefined;
let env: CounterEnv;

beforeAll(async () => {
  const options = {
    compatibilityDate: "2025-08-15",
    durableObjects: { COUNTER: { className: "Counter", useSQLite: true } },
    modules: true,
    script: `
      import { DurableObject } from "cloudflare:workers";
      export class Counter extends DurableObject {
        async increment(delayMs) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          return "incremented";
        }
      }
      export default { fetch: () => new Response("ok") };
    `,
  };
  // Miniflare 5 has a new options shape, and converts the one Miniflare 4 takes.
  const instance = new Miniflare(convertV4MiniflareOptions?.(options) ?? options);
  miniflare = instance;
  env = await instance.getBindings();
}, 30_000);

afterAll(() => miniflare?.dispose());

/** Calls COUNT stubs that only the returned WeakRefs refer to afterwards. */
const COUNT = 50;
const callStubs = (delayMs: number) => {
  const stubs: Array<WeakRef<object>> = [];
  const calls = Array.from({ length: COUNT }, (_, index) => {
    const stub = env.COUNTER.get(env.COUNTER.idFromName(`counter-${index}`));
    stubs.push(new WeakRef(stub));
    return stub.increment(delayMs);
  });
  const alive = () => stubs.filter((stub) => stub.deref()).length;
  return { alive, calls };
};

// Miniflare frees a collected stub's object, and a call still on its way to that object then fails.
test("a Durable Object stub nothing else holds is kept until its call settles", async () => {
  const { alive, calls } = callStubs(1_000);
  let settled = 0;
  for (const call of calls) call.then(() => settled++);
  await Bun.sleep(200);
  Bun.gc(true);

  expect(alive()).toBe(COUNT);
  expect(settled).toBe(0);
  expect(await Promise.all(calls)).toEqual(Array(COUNT).fill("incremented"));
}, 30_000);

test("a stub whose call has settled can be collected", async () => {
  const { alive, calls } = callStubs(0);
  await Promise.all(calls);
  await Bun.sleep(0);
  Bun.gc(true);

  // The collector scans the stack conservatively, so a few may survive this collection.
  expect(alive()).toBeLessThan(10);
}, 30_000);
