(function () {
  if (typeof window === 'undefined' || window.__EXTENSION_ERROR_GUARD_INSTALLED__) {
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
