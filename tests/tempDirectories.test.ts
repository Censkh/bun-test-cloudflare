import { expect } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { bunFixtureTest, fixturePath } from "./fixtureRunner";

const fixture = bunFixtureTest(fixturePath(import.meta.dir, "prewarmed-storage-reset"));

for (const [name, testArgs] of [
  ["a run", []],
  ["a parallel run", ["--parallel=2", "--parallel-delay=0"]],
] as const) {
  fixture.test(
    `${name} leaves no temporary directories once its processes have gone`,
    async ({ run }) => {
      const tmp = mkdtempSync(path.join(os.tmpdir(), "btcf-tmp-"));
      try {
        const result = run({ env: { TMPDIR: tmp }, testArgs: [...testArgs], timeoutMs: 30_000 });
        result.expectStatusCode(0);

        const left = () =>
          readdirSync(tmp).filter((entry) => /^bun-test-cloudflare-(?!reaper$|brokers$)|^miniflare-/.test(entry));
        const deadline = Date.now() + 10_000;
        while (left().length > 0 && Date.now() < deadline) await Bun.sleep(100);
        expect(left()).toEqual([]);
      } finally {
        rmSync(tmp, { force: true, recursive: true });
      }
    },
    45_000,
  );
}
