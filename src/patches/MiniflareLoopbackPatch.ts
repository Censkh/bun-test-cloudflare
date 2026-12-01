import http from "node:http";
import { shouldInstallCompatibilityPatch, shouldInstallCompatibilityPatchGroup } from "../CompatibilityPatches";
import {
  afterBrowserLaunchServerSettles,
  createBrowserLaunchServer,
  handleBrowserRenderingLaunchRequest,
} from "./BrowserRenderingPatch";

const pendingLoopbackRequests = new Set<Promise<void>>();

const getMiniflareInternalLoopbackPathname = (request: http.IncomingMessage) => {
  try {
    return new URL(request.url ?? "", "http://localhost").pathname;
  } catch {
    return undefined;
  }
};

const trackLoopbackResponse = (response: http.ServerResponse) => {
  let settled = false;
  let settle!: () => void;
  const request = new Promise<void>((resolve) => {
    settle = () => {
      if (settled) return;
      settled = true;
      response.off("close", settle);
      response.off("finish", settle);
      resolve();
    };

    response.once("close", settle);
    response.once("finish", settle);
  });

  pendingLoopbackRequests.add(request);
  request.finally(() => pendingLoopbackRequests.delete(request)).catch(() => {});
};

export const drainMiniflareLoopbackRequests = async () => {
  while (pendingLoopbackRequests.size > 0) {
    await Promise.allSettled([...pendingLoopbackRequests]);
  }
};

const tracksBrowserLaunches = () =>
  shouldInstallCompatibilityPatch("miniflare-loopback-launch") ||
  shouldInstallCompatibilityPatchGroup("browser-rendering", ["browser-rendering-spawn"]);

/**
 * `createServer` called with `args`, its request listener wrapped to track Miniflare's Browser Rendering
 * loopback requests. Its close callback waits for the launches it is handling: Miniflare removes the
 * temporary directory holding their profiles once its loopback server has closed, and a request that
 * reached it before then (one a Worker's waitUntil() sent as the harness closed, say) still creates a
 * profile and starts Chrome there.
 */
export const createLoopbackServer = (
  createServer: typeof http.createServer,
  thisArg: unknown,
  args: unknown[],
): http.Server => {
  const listener = args[args.length - 1];
  if (typeof listener !== "function") {
    return createServer.apply(thisArg as any, args as any);
  }

  const browserLaunches = createBrowserLaunchServer();
  const wrappedListener = (request: http.IncomingMessage, response: http.ServerResponse) => {
    const pathname = getMiniflareInternalLoopbackPathname(request);
    if (pathname === "/browser/launch" && tracksBrowserLaunches()) {
      return handleBrowserRenderingLaunchRequest(browserLaunches, () => listener(request, response));
    }
    if (pathname === "/browser/close" && shouldInstallCompatibilityPatch("miniflare-loopback-close")) {
      // Miniflare's Browser Rendering binding fires this loopback fetch without
      // awaiting it. Draining the response avoids closing the harness while
      // Miniflare still has the browser session registered.
      trackLoopbackResponse(response);
    }
    return listener(request, response);
  };

  const server = createServer.apply(thisArg as any, [...args.slice(0, -1), wrappedListener] as any);
  const close = server.close;
  server.close = function closeAfterBrowserLaunches(this: http.Server, callback?: (error?: Error) => void) {
    return close.call(this, (error?: Error) =>
      afterBrowserLaunchServerSettles(browserLaunches, () => callback?.(error)),
    );
  };
  return server;
};

export const installMiniflareLoopbackPatch = () => {
  if ((http.createServer as any).__bunTestCloudflareLoopbackPatched) {
    return;
  }

  const originalCreateServer = http.createServer;
  http.createServer = function bunTestCloudflareCreateServer(this: unknown, ...args: unknown[]) {
    return createLoopbackServer(originalCreateServer, this, args);
  } as typeof http.createServer;

  Object.defineProperty(http.createServer, "__bunTestCloudflareLoopbackPatched", {
    value: true,
  });
};
