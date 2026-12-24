import { shouldInstallCompatibilityPatch } from "../CompatibilityPatches";

const webStreamClosedPromiseSymbol = Symbol.for("nodejs.webstream.isClosedPromise");
const neverClosedWebStream = { promise: new Promise<never>(() => {}) };

const patchWebStreamClosedPromiseFallback = (prototype: object) => {
  if (Object.hasOwn(prototype, webStreamClosedPromiseSymbol)) {
    return;
  }

  Object.defineProperty(prototype, webStreamClosedPromiseSymbol, {
    configurable: true,
    get() {
      return neverClosedWebStream;
    },
  });
};

type ReadableStreamWithFrom = typeof ReadableStream & {
  from?: <T>(source: AsyncIterable<T> | Iterable<T | PromiseLike<T>>) => ReadableStream<T>;
};

/** `ReadableStream.from`, which Bun lacks before 1.4: reads one value per pull, and ends the source on cancel. */
export const readableStreamFrom = <T>(source: AsyncIterable<T> | Iterable<T | PromiseLike<T>>): ReadableStream<T> => {
  const openAsync = (source as AsyncIterable<T>)[Symbol.asyncIterator];
  const iterator = openAsync ? openAsync.call(source) : (source as Iterable<T | PromiseLike<T>>)[Symbol.iterator]();
  return new ReadableStream<T>(
    {
      async pull(controller) {
        const { done, value } = await iterator.next();
        if (done) controller.close();
        else controller.enqueue(await value);
      },
      async cancel(reason) {
        await iterator.return?.(reason);
      },
    },
    { highWaterMark: 0 },
  );
};

export const installWebStreamPatch = () => {
  const NativeReadableStream = globalThis.ReadableStream as ReadableStreamWithFrom;
  const NativeWritableStream = globalThis.WritableStream;

  class ReadableStreamWithClosedPromise<R = unknown> extends NativeReadableStream<R> {
    constructor(underlyingSource?: UnderlyingSource<R>, strategy?: QueuingStrategy<R>) {
      let resolveClosed!: () => void;
      let rejectClosed!: (error: unknown) => void;
      const closedPromise = new Promise<void>((resolve, reject) => {
        resolveClosed = resolve;
        rejectClosed = reject;
      });

      const source =
        underlyingSource && typeof underlyingSource === "object"
          ? {
              ...underlyingSource,
              start(controller: ReadableStreamController<R>) {
                const originalClose = controller.close.bind(controller);
                const originalError = controller.error.bind(controller);
                controller.close = (...args: []) => {
                  const result = originalClose(...args);
                  resolveClosed();
                  return result;
                };
                controller.error = (error?: unknown) => {
                  const result = originalError(error);
                  rejectClosed(error);
                  return result;
                };
                return underlyingSource.start?.call(this, controller);
              },
              cancel(reason?: unknown) {
                resolveClosed();
                return underlyingSource.cancel?.call(this, reason);
              },
            }
          : underlyingSource;

      super(source, strategy);
      Object.defineProperty(this, webStreamClosedPromiseSymbol, {
        configurable: true,
        value: { promise: closedPromise },
      });
    }
  }

  class WritableStreamWithClosedPromise<W = unknown> extends NativeWritableStream<W> {
    constructor(underlyingSink?: UnderlyingSink<W>, strategy?: QueuingStrategy<W>) {
      let resolveClosed!: () => void;
      let rejectClosed!: (error: unknown) => void;
      const closedPromise = new Promise<void>((resolve, reject) => {
        resolveClosed = resolve;
        rejectClosed = reject;
      });

      const sink =
        underlyingSink && typeof underlyingSink === "object"
          ? {
              ...underlyingSink,
              close() {
                resolveClosed();
                return underlyingSink.close?.call(this);
              },
              abort(reason?: unknown) {
                rejectClosed(reason);
                return underlyingSink.abort?.call(this, reason);
              },
            }
          : underlyingSink;

      super(sink, strategy);
      Object.defineProperty(this, webStreamClosedPromiseSymbol, {
        configurable: true,
        value: { promise: closedPromise },
      });
    }
  }

  if (shouldInstallCompatibilityPatch("web-streams-readable-from")) {
    // The constructor below extends this one, so it inherits the method.
    NativeReadableStream.from ??= readableStreamFrom;
  }
  if (shouldInstallCompatibilityPatch("web-streams-readable-constructor")) {
    globalThis.ReadableStream = ReadableStreamWithClosedPromise as typeof ReadableStream;
  }
  if (shouldInstallCompatibilityPatch("web-streams-writable-constructor")) {
    globalThis.WritableStream = WritableStreamWithClosedPromise as typeof WritableStream;
  }
  if (shouldInstallCompatibilityPatch("web-streams-readable-prototype")) {
    patchWebStreamClosedPromiseFallback(NativeReadableStream.prototype);
  }
  if (shouldInstallCompatibilityPatch("web-streams-writable-prototype")) {
    patchWebStreamClosedPromiseFallback(NativeWritableStream.prototype);
  }
};
