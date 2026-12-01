import { expect, test } from "bun:test";
import type childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { trackBrowserLaunch } from "../src/patches/BrowserRenderingPatch";
import { createLoopbackServer } from "../src/patches/MiniflareLoopbackPatch";

const settlesWithin = (promise: Promise<unknown>, ms: number) =>
  Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

// Miniflare removes the temporary directory holding Chrome's profiles once its loopback server has
// closed. A /browser/launch request workerd dropped as the harness closed still makes a profile there
// and starts Chrome, which fails on its SingletonLock if the directory goes first.
test("a loopback server closes only once the launches it was handling have started Chrome", async () => {
  const chrome = new EventEmitter() as childProcess.ChildProcess;
  const chromeStderr = new PassThrough();
  chrome.stderr = chromeStderr;
  chrome.kill = () => true;

  let requestReceived!: () => void;
  const received = new Promise<void>((resolve) => (requestReceived = resolve));
  let requestDropped!: () => void;
  const dropped = new Promise<void>((resolve) => (requestDropped = resolve));
  let continueLaunch!: () => void;
  const launchContinues = new Promise<void>((resolve) => (continueLaunch = resolve));

  // As Miniflare's handler: it goes on after the client has gone, then spawns Chrome.
  const server = createLoopbackServer(http.createServer, undefined, [
    async (request: http.IncomingMessage) => {
      request.once("close", requestDropped);
      requestReceived();
      await launchContinues;
      trackBrowserLaunch(chrome);
    },
  ]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const client = new AbortController();
  fetch(`http://127.0.0.1:${port}/browser/launch`, { signal: client.signal }).catch(() => {});
  await received;
  client.abort();
  await dropped;

  const closed = new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  expect(await settlesWithin(closed, 100)).toBe(false);

  continueLaunch();
  expect(await settlesWithin(closed, 100)).toBe(false);

  chromeStderr.write("DevTools listening on ws://127.0.0.1:9222/devtools/browser/launch\n");
  expect(await settlesWithin(closed, 1_000)).toBe(true);
});

test("a loopback server with no launches in flight closes as it would", async () => {
  const server = createLoopbackServer(http.createServer, undefined, [
    (_request: http.IncomingMessage, response: http.ServerResponse) => response.end(),
  ]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const closed = new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  expect(await settlesWithin(closed, 1_000)).toBe(true);
});
