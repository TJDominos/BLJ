/**
 * Normalizes `URL` object inputs to plain `string` (`url.href`) before invoking
 * `window.fetch`, `window.WebSocket`, `window.EventSource`, or `XMLHttpRequest.open`.
 *
 * Some browser/preview shells monkey-patch `window.fetch` or `window.WebSocket` and
 * call `url.startsWith(...)` assuming `url` is always a string, whereas `@randseed/game-sdk`
 * passes `new URL(...)` instances directly to both `fetch()` and `new WebSocket()`.
 */

declare global {
  interface Window {
    __EXTENSION_ERROR_GUARD_INSTALLED__?: boolean;
    __ensureFetchUrlStringNormalizer__?: () => void;
    __ensureNetworkUrlStringNormalizers__?: () => void;
    __RS_NORMALIZED_CALLABLES__?: WeakSet<object>;
  }
}

type MarkedCallable<T> = T & { __RS_URL_NORMALIZED__?: boolean };

function getNormalizedSet(): WeakSet<object> | null {
  if (typeof WeakSet !== "function") return null;
  if (typeof window !== "undefined") {
    if (!window.__RS_NORMALIZED_CALLABLES__) {
      window.__RS_NORMALIZED_CALLABLES__ = new WeakSet<object>();
    }
    return window.__RS_NORMALIZED_CALLABLES__;
  }
  return null;
}

function isMarkedNormalized(fn: unknown): boolean {
  if (!fn || (typeof fn !== "function" && typeof fn !== "object")) return false;
  const set = getNormalizedSet();
  if (set?.has(fn as object)) return true;
  return Boolean((fn as { __RS_URL_NORMALIZED__?: boolean }).__RS_URL_NORMALIZED__);
}

function markNormalized(fn: object, allowPropFallback: boolean): void {
  const set = getNormalizedSet();
  if (set) {
    try {
      set.add(fn);
      return;
    } catch {
      // Fall through
    }
  }
  if (allowPropFallback) {
    try {
      (fn as { __RS_URL_NORMALIZED__?: boolean }).__RS_URL_NORMALIZED__ = true;
    } catch {
      // Ignore
    }
  }
}

export function assignGlobalProperty(target: object, key: string, value: unknown): boolean {
  try {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (!desc) {
      (target as Record<string, unknown>)[key] = value;
      return true;
    }
    if ("value" in desc) {
      if (desc.writable) {
        (target as Record<string, unknown>)[key] = value;
        return true;
      }
      if (desc.configurable) {
        Object.defineProperty(target, key, {
          value,
          writable: true,
          configurable: true,
          enumerable: desc.enumerable !== false,
        });
        return true;
      }
      return false;
    }
    if (typeof desc.set === "function") {
      (target as Record<string, unknown>)[key] = value;
      return true;
    }
    if (desc.configurable) {
      Object.defineProperty(target, key, {
        value,
        writable: true,
        configurable: true,
        enumerable: desc.enumerable !== false,
      });
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isUrlLikeObject(val: unknown): val is { href: string } {
  if (!val || typeof val !== "object") return false;
  if (typeof Request !== "undefined" && val instanceof Request) return false;
  return typeof (val as { href?: unknown }).href === "string";
}

function normalizeWsArgs(args: unknown[]): unknown[] {
  if (!args || args.length === 0) return [];
  const first = isUrlLikeObject(args[0]) ? args[0].href : args[0];
  if (args.length >= 2 && args[1] !== undefined) {
    return [first, ...args.slice(1)];
  }
  return [first];
}

export function ensureNetworkUrlStringNormalizers(): void {
  if (typeof window === "undefined") return;

  // 0. URL.prototype.startsWith fallback for non-configurable iframe WebSocket/fetch shims
  if (
    typeof URL === "function" &&
    URL.prototype &&
    typeof (URL.prototype as unknown as { startsWith?: unknown }).startsWith !== "function"
  ) {
    try {
      Object.defineProperty(URL.prototype, "startsWith", {
        value: function startsWith(this: URL, searchString: string, position?: number): boolean {
          return String(this.href).startsWith(searchString, position);
        },
        configurable: true,
        writable: true,
        enumerable: false,
      });
    } catch {
      // Ignore frozen URL.prototype environments
    }
  }

  // 1. window.fetch
  const currentFetch = window.fetch as MarkedCallable<typeof window.fetch> | undefined;
  if (typeof currentFetch === "function" && !isMarkedNormalized(currentFetch)) {
    const origFetch = currentFetch.bind(window);
    const wrappedFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const normalized: RequestInfo | URL = isUrlLikeObject(input) ? input.href : input;
      return origFetch(normalized, init);
    }) as MarkedCallable<typeof window.fetch>;
    markNormalized(wrappedFetch, true);
    assignGlobalProperty(window, "fetch", wrappedFetch);
  }

  // 2. window.WebSocket (RoomClient calls `new WebSocket(new URL(...))`)
  const currentWS = window.WebSocket as MarkedCallable<typeof window.WebSocket> | undefined;
  if (typeof currentWS === "function" && !isMarkedNormalized(currentWS)) {
    const OrigWS = currentWS;
    const WrappedWS = new Proxy(OrigWS, {
      construct(target, args, newTarget) {
        const cleanArgs = normalizeWsArgs(args);
        return Reflect.construct(target, cleanArgs, newTarget === WrappedWS ? target : newTarget);
      },
      apply(target, thisArg, args) {
        const cleanArgs = normalizeWsArgs(args);
        return Reflect.apply(target, thisArg, cleanArgs);
      },
    }) as MarkedCallable<typeof window.WebSocket>;
    markNormalized(WrappedWS, false);
    assignGlobalProperty(window, "WebSocket", WrappedWS);
  }

  // 3. window.EventSource
  const currentES = (window as unknown as { EventSource?: MarkedCallable<typeof EventSource> })
    .EventSource;
  if (typeof currentES === "function" && !isMarkedNormalized(currentES)) {
    const OrigES = currentES;
    const WrappedES = new Proxy(OrigES, {
      construct(target, args, newTarget) {
        if (args.length > 0 && isUrlLikeObject(args[0])) {
          args = [args[0].href, ...args.slice(1)];
        }
        return Reflect.construct(target, args, newTarget === WrappedES ? target : newTarget);
      },
    }) as MarkedCallable<typeof EventSource>;
    markNormalized(WrappedES, false);
    assignGlobalProperty(window, "EventSource", WrappedES);
  }

  // 4. XMLHttpRequest.prototype.open
  if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype) {
    const origOpen = XMLHttpRequest.prototype.open as MarkedCallable<
      typeof XMLHttpRequest.prototype.open
    >;
    if (typeof origOpen === "function" && !isMarkedNormalized(origOpen)) {
      const wrappedOpen = function (
        this: XMLHttpRequest,
        method: string,
        url: string | URL,
        ...rest: unknown[]
      ) {
        const normalizedUrl = isUrlLikeObject(url) ? url.href : url;
        return (origOpen as (...a: unknown[]) => void).call(this, method, normalizedUrl, ...rest);
      } as MarkedCallable<typeof XMLHttpRequest.prototype.open>;
      markNormalized(wrappedOpen, true);
      assignGlobalProperty(XMLHttpRequest.prototype, "open", wrappedOpen);
    }
  }

  window.__ensureFetchUrlStringNormalizer__ = ensureNetworkUrlStringNormalizers;
  window.__ensureNetworkUrlStringNormalizers__ = ensureNetworkUrlStringNormalizers;
}

ensureNetworkUrlStringNormalizers();
