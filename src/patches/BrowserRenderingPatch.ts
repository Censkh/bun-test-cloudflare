import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import { shouldInstallCompatibilityPatch } from "../CompatibilityPatches";

const browserRenderingProfilePathPattern = /[/\\]miniflare-[^/\\]+[/\\]browser-rendering[/\\]profile-/;
const devtoolsEndpointPattern = /DevTools listening on ws:\/\//;
const browserLaunchStartupTimeoutMs = 30_000;
const browserLaunchTerminationTimeoutMs = 5_000;
const pendingBrowserLaunches = new Set<Promise<void>>();
const pendingBrowserLaunchRequests = new Set<Promise<void>>();
let observedBrowserRenderingLaunchCount = 0;

/** The /browser/launch requests a loopback server is handling, and the launches they started. */
export type BrowserLaunchServer = { launches: Set<Promise<void>>; requests: Set<Promise<void>> };

type BrowserLaunchRequest = { server: BrowserLaunchServer; settle: () => void };

// The launch request a Chrome spawn was made for: Miniflare spawns it while handling the request.
const browserLaunchRequestScope = new AsyncLocalStorage<BrowserLaunchRequest>();

export const isBrowserRenderingLaunch = (_command: string, args?: readonly unknown[]) => {
  return (
    args?.some(
      (arg) =>
        typeof arg === "string" && arg.startsWith("--user-data-dir=") && browserRenderingProfilePathPattern.test(arg),
    ) ?? false
  );
};

export const createBrowserLaunchServer = (): BrowserLaunchServer => ({ launches: new Set(), requests: new Set() });

/**
 * Runs Miniflare's handler of a /browser/launch request, tracked until it has spawned Chrome (which
 * trackBrowserLaunch() then tracks) or settled. Its response ending says nothing: the handler goes on
 * when workerd drops the request, and makes the profile directory and spawns Chrome later.
 */
export const handleBrowserRenderingLaunchRequest = <T>(server: BrowserLaunchServer, handle: () => T): T => {
  let settle!: () => void;
  const request = new Promise<void>((resolve) => {
    settle = resolve;
  });
  pendingBrowserLaunchRequests.add(request);
  server.requests.add(request);
  request.finally(() => {
    pendingBrowserLaunchRequests.delete(request);
    server.requests.delete(request);
  });
  try {
    const handled = browserLaunchRequestScope.run({ server, settle }, handle);
    Promise.resolve(handled).then(settle, settle);
    return handled;
  } catch (error) {
    settle();
    throw error;
  }
};

const hasPendingBrowserLaunches = (server: BrowserLaunchServer) => server.requests.size > 0 || server.launches.size > 0;

/**
 * Settles once a loopback server's launches no longer need its Miniflare's temporary directory: each
 * request has settled and each Chrome it spawned has printed its DevTools endpoint or exited. Miniflare
 * removes the directory once its loopback server has closed, so a launch whose request reached the
 * server before it closed can't lose its profile directory.
 */
export const settleBrowserLaunchServer = async (server: BrowserLaunchServer) => {
  while (hasPendingBrowserLaunches(server)) {
    await Promise.allSettled([...server.requests, ...server.launches]);
  }
};

/** Calls `callback` once `server`'s launches have settled: at once, in the same turn, when none are pending. */
export const afterBrowserLaunchServerSettles = (server: BrowserLaunchServer, callback: () => void) => {
  if (!hasPendingBrowserLaunches(server)) {
    callback();
    return;
  }
  void settleBrowserLaunchServer(server).then(callback);
};

export const trackBrowserLaunch = (
  child: childProcess.ChildProcess,
  startupTimeoutMs = browserLaunchStartupTimeoutMs,
) => {
  observedBrowserRenderingLaunchCount += 1;
  const request = browserLaunchRequestScope.getStore();
  request?.settle();

  let settled = false;
  let bufferedStderr = "";
  let resolveLaunch!: () => void;
  const launch = new Promise<void>((resolve) => {
    resolveLaunch = resolve;
  });

  const settle = () => {
    if (settled) return;
    settled = true;
    pendingBrowserLaunches.delete(launch);
    request?.server.launches.delete(launch);
    resolveLaunch();
  };

  let terminationTimeout: ReturnType<typeof setTimeout> | undefined;
  const timeout = setTimeout(() => {
    child.kill();
    terminationTimeout = setTimeout(() => child.kill("SIGKILL"), browserLaunchTerminationTimeoutMs);
    terminationTimeout.unref?.();
  }, startupTimeoutMs);
  timeout.unref?.();
  const settleWithCleanup = () => {
    clearTimeout(timeout);
    if (terminationTimeout) {
      clearTimeout(terminationTimeout);
    }
    settle();
  };

  child.stderr?.on("data", (chunk) => {
    bufferedStderr += chunk.toString();
    const lines = bufferedStderr.split(/\r?\n/);
    bufferedStderr = lines.pop() ?? "";

    if (lines.some((line) => devtoolsEndpointPattern.test(line))) {
      settleWithCleanup();
    }
  });
  child.once("exit", settleWithCleanup);
  child.once("error", settleWithCleanup);

  pendingBrowserLaunches.add(launch);
  request?.server.launches.add(launch);
};

export const drainBrowserRenderingLaunches = async () => {
  while (pendingBrowserLaunchRequests.size > 0 || pendingBrowserLaunches.size > 0) {
    await Promise.allSettled([...pendingBrowserLaunchRequests, ...pendingBrowserLaunches]);
  }
};

export const getObservedBrowserRenderingLaunchCount = () => observedBrowserRenderingLaunchCount;

export const installBrowserRenderingPatch = () => {
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = function bunTestCloudflareSpawn(
    this: unknown,
    command: string,
    args?: readonly string[],
    options?: childProcess.SpawnOptions,
  ) {
    const child = originalSpawn.call(this as any, command, args as string[], options as any);

    // Miniflare registers Browser Rendering sessions only after Chrome prints
    // the DevTools endpoint. If a test closes the harness while Chrome is still
    // starting, Miniflare can delete the temp profile directory underneath it,
    // which surfaces as Chromium's "SingletonLock: No such file or directory".
    if (shouldInstallCompatibilityPatch("browser-rendering-spawn") && isBrowserRenderingLaunch(command, args)) {
      trackBrowserLaunch(child);
    }

    return child;
  } as typeof childProcess.spawn;
};
