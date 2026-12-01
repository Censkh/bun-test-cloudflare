import { expect, test } from "bun:test";
import { createClient } from "./client";
import { harness } from "./harness";

const partBytes = 5 * 1024 * 1024;

// Each upload reaches the broker's runtime through its relay of the test process's ProxyClient calls.
for (let index = 0; index < 25; index++) {
  test(`relays a ${partBytes}-byte request body through the shared broker ${index}`, async () => {
    await harness.run(async () => {
      const finalPart = Buffer.from([2, 3, 4]);
      await expect(
        createClient().assets.multipartComplete(Buffer.alloc(partBytes, 1), finalPart),
      ).resolves.toMatchObject({ bytes: partBytes + finalPart.length, receivedParts: 2 });
    });
  });
}
