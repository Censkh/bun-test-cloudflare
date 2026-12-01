import { describe, expect } from "bun:test";
import { bunFixtureTest, fixturePath } from "./fixtureRunner";

const fixtureRoot = fixturePath(import.meta.dir, "parallel-server-start-hang");
const fixtureTimeoutMs = 45_000;
const testTimeoutMs = 60_000;

const parallelFixtureTests = ["A", "B", "C", "D", "E", "F"].map(
  (file) => `./parallelServerStartHang${file}.fixture.ts`,
);

const fixture = bunFixtureTest(fixtureRoot, { installMode: "full" });

describe("parallel server start hang repro", () => {
  fixture.test(
    "starts and closes many harness runs across parallel Bun workers",
    ({ run }) => {
      const result = run({
        fixtureTests: parallelFixtureTests,
        testArgs: ["--parallel=6", "--parallel-delay=0"],
        timeoutMs: fixtureTimeoutMs,
      });
      const output = `${result.stdout}\n${result.stderr}`;

      result.expectStatusCode(0);
      expect(output).not.toContain("ERR_RUNTIME_FAILURE");
      expect(output).not.toContain("timed out");
    },
    testTimeoutMs,
  );

  fixture.test(
    "relays large request bodies to the shared broker's runtime",
    ({ run }) => {
      const result = run({
        // One process with the broker its parallel workers would share.
        env: { BUN_TEST_CLOUDFLARE_SHARED_SLOTS: "4" },
        fixtureTests: ["./brokerRequestBody.fixture.ts"],
        timeoutMs: 8_000,
      });
      const output = `${result.stdout}\n${result.stderr}`;

      result.expectStatusCode(0);
      expect(output).not.toContain("timed out");
    },
    testTimeoutMs,
  );
});
