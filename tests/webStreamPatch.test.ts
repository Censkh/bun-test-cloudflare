import { expect, test } from "bun:test";
import { readableStreamFrom } from "../src/patches/WebStreamPatch";

/** Yields 1 to 3, and records whether its consumer ended it. */
const countingSource = () => {
  const source = {
    ended: false,
    pulled: 0,
    async *[Symbol.asyncIterator]() {
      try {
        while (source.pulled < 3) yield ++source.pulled;
      } finally {
        source.ended = true;
      }
    },
  };
  return source;
};

test("streams an async iterable's values, reading each only when asked", async () => {
  const source = countingSource();
  const reader = readableStreamFrom(source).getReader();

  expect(await reader.read()).toEqual({ done: false, value: 1 });
  expect(source.pulled).toBe(1);
  expect(await reader.read()).toEqual({ done: false, value: 2 });
  expect(await reader.read()).toEqual({ done: false, value: 3 });
  expect((await reader.read()).done).toBeTrue();
});

test("streams a sync iterable, awaiting the promises in it", async () => {
  const reader = readableStreamFrom([Promise.resolve("a"), "b"]).getReader();

  expect(await reader.read()).toEqual({ done: false, value: "a" });
  expect(await reader.read()).toEqual({ done: false, value: "b" });
  expect((await reader.read()).done).toBeTrue();
});

test("ends the source when the stream is cancelled", async () => {
  const source = countingSource();
  const reader = readableStreamFrom(source).getReader();
  await reader.read();

  await reader.cancel();

  expect(source.ended).toBeTrue();
});
