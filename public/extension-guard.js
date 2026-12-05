(function () {
  if (typeof window === 'undefined') {
    return;
  }

  function isUrlLikeObject(val) {
    if (!val || typeof val !== 'object') return false;
    if (typeof Request !== 'undefined' && val instanceof Request) return false;
    return typeof val.href === 'string';
  }

  function normalizeWsArgs(args) {
    if (!args || args.length === 0) return [];
    var first = isUrlLikeObject(args[0]) ? args[0].href : args[0];
    if (args.length >= 2 && args[1] !== undefined) {
      return [first].concat(Array.prototype.slice.call(args, 1));
    }
    return [first];
  }

  var normalizedCallables =
    window.__RS_NORMALIZED_CALLABLES__ ||
    (typeof WeakSet === 'function' ? new WeakSet() : null);
  if (normalizedCallables) {
    window.__RS_NORMALIZED_CALLABLES__ = normalizedCallables;
  }

  function isMarkedNormalized(fn) {
    if (!fn || (typeof fn !== 'function' && typeof fn !== 'object')) return false;
    if (normalizedCallables && normalizedCallables.has(fn)) return true;
    return Boolean(fn.__RS_URL_NORMALIZED__);
  }

  function markNormalized(fn, allowPropFallback) {
    if (normalizedCallables) {
      try {
        normalizedCallables.add(fn);
        return;
      } catch (_e) {}
    }
    if (allowPropFallback) {
      try {
        fn.__RS_URL_NORMALIZED__ = true;
      } catch (_e) {}
    }
  }

  function assignGlobalProperty(target, key, value) {
    try {
      var desc = Object.getOwnPropertyDescriptor(target, key);
      if (!desc) {
        target[key] = value;
        return true;
      }
      if ('value' in desc) {
        if (desc.writable) {
          target[key] = value;
          return true;
        }
        if (desc.configurable) {
          Object.defineProperty(target, key, {
            value: value,
            writable: true,
            configurable: true,
            enumerable: desc.enumerable !== false
          });
          return true;
        }
        return false;
      }
      if (typeof desc.set === 'function') {
        target[key] = value;
        return true;
      }
      if (desc.configurable) {
        Object.defineProperty(target, key, {
          value: value,
          writable: true,
          configurable: true,
          enumerable: desc.enumerable !== false
        });
        return true;
      }
      return false;
    } catch (_e) {
      return false;
    }
  }

  function ensureNetworkUrlStringNormalizers() {
    if (typeof URL === 'function' && URL.prototype && typeof URL.prototype.startsWith !== 'function') {
      try {
        Object.defineProperty(URL.prototype, 'startsWith', {
          value: function (searchString, position) {
            return String(this.href).startsWith(searchString, position);
          },
          configurable: true,
          writable: true,
          enumerable: false
        });
      } catch (_e) {}
    }

    if (typeof window.fetch === 'function' && !isMarkedNormalized(window.fetch)) {
      var origFetch = window.fetch.bind(window);
      var wrappedFetch = function (input, init) {
        if (isUrlLikeObject(input)) {
          input = input.href;
        }
        return origFetch(input, init);
      };
      markNormalized(wrappedFetch, true);
      assignGlobalProperty(window, 'fetch', wrappedFetch);
    }

    if (
      typeof window.WebSocket === 'function' &&
      !isMarkedNormalized(window.WebSocket) &&
      typeof Proxy === 'function' &&
      typeof Reflect === 'object'
    ) {
      var OrigWS = window.WebSocket;
      var WrappedWS = new Proxy(OrigWS, {
        construct: function (target, args, newTarget) {
          var cleanArgs = normalizeWsArgs(args);
          return Reflect.construct(target, cleanArgs, newTarget === WrappedWS ? target : newTarget);
        },
        apply: function (target, thisArg, args) {
          var cleanArgs = normalizeWsArgs(args);
          return Reflect.apply(target, thisArg, cleanArgs);
        }
      });
      markNormalized(WrappedWS, false);
      assignGlobalProperty(window, 'WebSocket', WrappedWS);
    }

    if (
      typeof window.EventSource === 'function' &&
      !isMarkedNormalized(window.EventSource) &&
      typeof Proxy === 'function' &&
      typeof Reflect === 'object'
    ) {
      var OrigES = window.EventSource;
      var WrappedES = new Proxy(OrigES, {
        construct: function (target, args, newTarget) {
          if (args.length > 0 && isUrlLikeObject(args[0])) {
            args = [args[0].href].concat(Array.prototype.slice.call(args, 1));
          }
          return Reflect.construct(target, args, newTarget === WrappedES ? target : newTarget);
        }
      });
      markNormalized(WrappedES, false);
      assignGlobalProperty(window, 'EventSource', WrappedES);
    }

    if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
      var origOpen = XMLHttpRequest.prototype.open;
      if (typeof origOpen === 'function' && !isMarkedNormalized(origOpen)) {
        var wrappedOpen = function (method, url) {
          var args = Array.prototype.slice.call(arguments);
          if (args.length > 1 && isUrlLikeObject(args[1])) {
            args[1] = args[1].href;
          }
          return origOpen.apply(this, args);
        };
        markNormalized(wrappedOpen, true);
        assignGlobalProperty(XMLHttpRequest.prototype, 'open', wrappedOpen);
      }
    }
  }

  window.__ensureFetchUrlStringNormalizer__ = ensureNetworkUrlStringNormalizers;
  window.__ensureNetworkUrlStringNormalizers__ = ensureNetworkUrlStringNormalizers;
  ensureNetworkUrlStringNormalizers();

  if (window.__EXTENSION_ERROR_GUARD_INSTALLED__) {
    return;
  }
  window.__EXTENSION_ERROR_GUARD_INSTALLED__ = true;

  var EXTENSION_PROTOCOLS = [
    'chrome-extension://',
    'moz-extension://',
    'safari-extension://',
    'safari-web-extension://',
    'edge-extension://'
  ];

  function startsWithExtensionProtocol(text) {
    if (!text || typeof text !== 'string') return false;
    var trimmed = text.trim();
    for (var i = 0; i < EXTENSION_PROTOCOLS.length; i++) {
      if (trimmed.indexOf(EXTENSION_PROTOCOLS[i]) === 0) return true;
    }
    return false;
  }

  function containsExtensionProtocol(text) {
    if (!text || typeof text !== 'string') return false;
    for (var i = 0; i < EXTENSION_PROTOCOLS.length; i++) {
      if (text.indexOf(EXTENSION_PROTOCOLS[i]) !== -1) return true;
    }
    return false;
  }

  function isKnownWalletInjectionMessage(text) {
    if (!text || typeof text !== 'string') return false;
    if (text.indexOf('Failed to connect to MetaMask') !== -1) return true;
    if (text.indexOf('MetaMask extension not found') !== -1) return true;
    if (text.indexOf('nkbihfbeogaeaoehlefnkodbefgpgknn') !== -1) return true;
    if (text.indexOf('MetaMask') !== -1 && text.indexOf('inpage.js') !== -1) return true;
    return false;
  }

  function containsAppOriginFrame(stack) {
    if (!stack || typeof stack !== 'string') return false;
    try {
      var origin = window.location && window.location.origin;
      if (!origin || origin === 'null') return false;
      return stack.indexOf(origin + '/') !== -1;
    } catch (_e) {
      return false;
    }
  }

  function isPureExtensionStack(stack) {
    if (!stack || typeof stack !== 'string') return false;
    if (isKnownWalletInjectionMessage(stack)) return true;
    if (!containsExtensionProtocol(stack)) return false;
    // Do NOT suppress genuine application errors that merely happen to have
    // React/Redux DevTools (`chrome-extension://.../installHook.js`) in the call stack.
    return !containsAppOriginFrame(stack);
  }

  function matchesExtensionErrorValue(val) {
    if (!val) return false;
    if (typeof val === 'string') {
      return startsWithExtensionProtocol(val) || isKnownWalletInjectionMessage(val) || isPureExtensionStack(val);
    }
    if (typeof val === 'object') {
      try {
        if (typeof val.filename === 'string' && startsWithExtensionProtocol(val.filename)) return true;
        if (typeof val.message === 'string' && isKnownWalletInjectionMessage(val.message)) return true;
        if (typeof val.stack === 'string' && isPureExtensionStack(val.stack)) return true;
        var str = String(val);
        if (isKnownWalletInjectionMessage(str)) return true;
      } catch (_e) {
        return false;
      }
    }
    return false;
  }

  function isBrowserExtensionEvent(event) {
    if (!event) return false;
    if (typeof event.filename === 'string' && event.filename.length > 0) {
      if (startsWithExtensionProtocol(event.filename)) return true;
      // If event.filename points to our own app origin and it isn't a MetaMask injection error, keep it.
      if (containsAppOriginFrame(event.filename) && !isKnownWalletInjectionMessage(event.message || '')) {
        return false;
      }
    }
    if (matchesExtensionErrorValue(event)) return true;
    if ('error' in event && matchesExtensionErrorValue(event.error)) return true;
    if ('reason' in event && matchesExtensionErrorValue(event.reason)) return true;
    return false;
  }

  var origAddEventListener = window.addEventListener.bind(window);
  var origRemoveEventListener = window.removeEventListener.bind(window);

  function suppressExtensionEvent(event) {
    if (isBrowserExtensionEvent(event)) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
      return true;
    }
    return false;
  }

  origAddEventListener('error', suppressExtensionEvent, true);
  origAddEventListener('unhandledrejection', suppressExtensionEvent, true);

  if (typeof WeakMap === 'function') {
    var wrappedErrorListeners = new WeakMap();
    var wrappedRejectionListeners = new WeakMap();

    function getMapForType(type) {
      if (type === 'error') return wrappedErrorListeners;
      if (type === 'unhandledrejection') return wrappedRejectionListeners;
      return null;
    }

    window.addEventListener = function (type, listener, options) {
      var map = getMapForType(type);
      if (map && listener && (typeof listener === 'function' || typeof listener === 'object')) {
        var wrapped = map.get(listener);
        if (!wrapped) {
          if (typeof listener === 'function') {
            wrapped = function (event) {
              if (suppressExtensionEvent(event)) return;
              return listener.call(this, event);
            };
          } else if (typeof listener.handleEvent === 'function') {
            wrapped = {
              handleEvent: function (event) {
                if (suppressExtensionEvent(event)) return;
                return listener.handleEvent(event);
              }
            };
          }
          if (wrapped) {
            map.set(listener, wrapped);
          }
        }
        if (wrapped) {
          return origAddEventListener(type, wrapped, options);
        }
      }
      return origAddEventListener(type, listener, options);
    };

    window.removeEventListener = function (type, listener, options) {
      var map = getMapForType(type);
      if (map && listener && (typeof listener === 'function' || typeof listener === 'object')) {
        var wrapped = map.get(listener);
        if (wrapped) {
          return origRemoveEventListener(type, wrapped, options);
        }
      }
      return origRemoveEventListener(type, listener, options);
    };
  }

  var prevOnError = window.onerror;
  window.onerror = function (message, source, lineno, colno, error) {
    if (startsWithExtensionProtocol(source)) {
      return true;
    }
    if (
      typeof source === 'string' &&
      containsAppOriginFrame(source) &&
      !isKnownWalletInjectionMessage(typeof message === 'string' ? message : '')
    ) {
      if (typeof prevOnError === 'function') {
        return prevOnError.call(this, message, source, lineno, colno, error);
      }
      return false;
    }
    if (matchesExtensionErrorValue(error) || matchesExtensionErrorValue(message)) {
      return true;
    }
    if (typeof prevOnError === 'function') {
      return prevOnError.call(this, message, source, lineno, colno, error);
    }
    return false;
  };

  if (typeof console !== 'undefined' && typeof console.error === 'function') {
    var origConsoleError = console.error.bind(console);
    console.error = function () {
      for (var i = 0; i < arguments.length; i++) {
        if (matchesExtensionErrorValue(arguments[i])) {
          return;
        }
      }
      return origConsoleError.apply(console, arguments);
    };
  }

})();
