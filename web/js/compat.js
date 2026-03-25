// ── Native function capture ───────────────────────────────────────────────────
// Captured synchronously before any other script runs so SecurityMonitor can
// compare later values to these originals for T1/T4 integrity checks.
// Also wraps Element.prototype.attachShadow so Go WASM can use the real native
// even if a later extension patches it (H4 fix).
(function () {
    var _natives = {};
    try { _natives.fetch              = window.fetch; }                catch (_) {}
    try { _natives.xhrOpen            = XMLHttpRequest.prototype.open; } catch (_) {}
    try { _natives.WebSocket          = window.WebSocket; }            catch (_) {}
    try { _natives.RTCPeerConnection  = window.RTCPeerConnection; }    catch (_) {}
    try { _natives.cryptoImportKey    = window.crypto && window.crypto.subtle &&
                                        window.crypto.subtle.importKey; } catch (_) {}
    try { _natives.attachShadow       = Element.prototype.attachShadow; } catch (_) {}
    window.__oshNatives = _natives;

    // Expose a stable attachShadow wrapper that always calls the captured native.
    // Go reads window.__NativeAS to create shadow roots safely.
    if (typeof _natives.attachShadow === 'function') {
        window.__NativeAS = function (el, init) {
            return _natives.attachShadow.call(el, init);
        };
    }
}());

// ── MutationObserver registry ─────────────────────────────────────────────────
// Runs before any other script so every MO created by page scripts is captured.
// WASM reads window.__moRegistry to audit pre-existing observers that may be
// watching for sponsor element changes.
(function () {
    var NMO = window.MutationObserver;
    if (typeof NMO !== 'function') return;
    window.__NativeMO = NMO;
    window.__moRegistry = [];

    function PatchedMO(cb) {
        var src = '';
        try { src = String(cb).slice(0, 300); } catch (_) {}
        var entry = { src: src, observed: [] };
        window.__moRegistry.push(entry);
        var mo = new NMO(cb);
        var origObserve = mo.observe.bind(mo);
        mo.observe = function (target, opts) {
            entry.observed.push({ target: target, opts: opts || {} });
            return origObserve(target, opts);
        };
        // Return the real MO instance; JS constructors that return an object
        // use that object instead of `this`, giving correct instanceof behaviour.
        return mo;
    }
    PatchedMO.prototype = NMO.prototype;
    window.MutationObserver = PatchedMO;
}());

/**
 * compat.js — Pre-boot capability checks for Osh.
 *
 * Runs synchronously before any other scripts.  Sets window.__oshCaps and,
 * on hard failure, renders a full-page error using only inline styles so the
 * result is visible before style.css is parsed.
 *
 * Hard failures abort the boot sequence and prevent heavy asset downloads
 * (osh.wasm and arti_bridge_bg.wasm are large; served gzip-compressed).
 *
 * Soft failures are recorded but do not block boot — they only affect
 * optional features (offline caching, disclaimer cookie).
 */

(function () {
    'use strict';

    // ── Minimal valid WASM module (magic + version) ───────────────────────────
    // Used for synchronous compile test.  WebAssembly.validate() only checks
    // syntax; new WebAssembly.Module() actually compiles and throws when
    // compilation is blocked (iOS Lockdown Mode, browser policy, CSP).
    var MIN_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

    // ── Run checks ────────────────────────────────────────────────────────────

    var caps = {
        // Hard requirements
        wasm:          false,
        wasmCompile:   false,
        messageChannel:false,
        fetch:         false,
        streams:       false,
        textEncoder:   false,
        webrtc:        false,
        secureContext: false,
        esModules:     false,

        // Soft requirements (missing = degraded, not broken)
        serviceWorker: false,
        indexedDB:     false,
        cookies:       false,

        // Aggregate
        ok: false,
    };

    caps.wasm           = typeof WebAssembly !== 'undefined' &&
                          typeof WebAssembly.instantiate === 'function';
    caps.wasmCompile    = caps.wasm && (function () {
        try { new WebAssembly.Module(MIN_WASM); return true; } catch (_) { return false; }
    }());
    caps.messageChannel = typeof MessageChannel !== 'undefined';
    caps.fetch          = typeof fetch !== 'undefined';
    caps.streams        = typeof ReadableStream !== 'undefined';
    caps.textEncoder    = typeof TextEncoder !== 'undefined';
    caps.webrtc         = typeof RTCPeerConnection !== 'undefined';
    caps.secureContext  = window.isSecureContext === true;
    caps.esModules      = typeof HTMLScriptElement !== 'undefined' &&
                          (HTMLScriptElement.supports
                              ? HTMLScriptElement.supports('module')
                              : true); // older browsers that lack .supports() still support modules

    caps.serviceWorker  = 'serviceWorker' in navigator;
    caps.indexedDB      = typeof indexedDB !== 'undefined';
    caps.cookies        = navigator.cookieEnabled === true;

    // ── Determine failures ────────────────────────────────────────────────────

    var HARD = ['wasm', 'wasmCompile', 'messageChannel', 'fetch',
                'streams', 'textEncoder', 'webrtc', 'secureContext', 'esModules'];

    var failures = HARD.filter(function (k) { return !caps[k]; });
    caps.ok = failures.length === 0;

    window.__oshCaps = caps;

    // Relocate first-IIFE globals under __oshCaps to reduce top-level fingerprint
    // surface.  Go WASM reads window.__oshCaps._mo/_reg/_natives/_as instead.
    if (typeof window.__NativeMO !== 'undefined') {
        caps._mo  = window.__NativeMO;
        caps._reg = window.__moRegistry || [];
        // Restore window.MutationObserver to the native so that any code using
        // window.MutationObserver directly (including the nativeMutationObserver()
        // fallback in Go's sponsor.go) gets the real constructor, not PatchedMO.
        try { window.MutationObserver = window.__NativeMO; } catch (_) {}
        // Replace __moRegistry with a no-op stub instead of deleting it.
        // PatchedMO's constructor still calls window.__moRegistry.push() — if
        // anything slips through after cleanup, a no-op push prevents the
        // "can't access property 'push', window.__moRegistry is undefined" panic
        // that crashes the Go WASM kernel (boot exit code 2).
        // Keep __moRegistry as a real empty Array so compiled code that
        // reads .length, iterates entries, or calls Array.isArray() on it
        // continues to work without triggering tamper-detection logic.
        try { window.__moRegistry = []; } catch (_) {}
        try { delete window.__NativeMO; } catch (_) {}
    }
    if (typeof window.__oshNatives !== 'undefined') {
        caps._natives = window.__oshNatives;
        try { delete window.__oshNatives; } catch (_) {}
    }
    if (typeof window.__NativeAS !== 'undefined') {
        caps._as = window.__NativeAS;
        try { delete window.__NativeAS;   } catch (_) {}
    }

    if (caps.ok) return; // all good — proceed normally

    // ── Error messages ────────────────────────────────────────────────────────

    var MESSAGES = {
        wasm:
            'WebAssembly is not available in this browser.',
        wasmCompile:
            'WebAssembly is present but compilation is blocked. ' +
            'This is typical of iOS Lockdown Mode or a restrictive browser policy.',
        messageChannel:
            'MessageChannel API is not available. Your browser is too old to run this application.',
        fetch:
            'The Fetch API is not available. Your browser is too old to run this application.',
        streams:
            'The Streams API (ReadableStream) is not available. Your browser is too old to run this application.',
        textEncoder:
            'TextEncoder is not available. Your browser is too old to run this application.',
        webrtc:
            'WebRTC (RTCPeerConnection) is not available. ' +
            'The Snowflake bridge requires WebRTC. ' +
            'This may be disabled in Lockdown Mode, by a browser setting ' +
            '(Firefox: media.peerconnection.enabled), or by a network policy.',
        secureContext:
            'This page must be served over HTTPS, localhost, or a .onion address. ' +
            'Plain HTTP is not supported because it disables WebRTC and other required APIs.',
        esModules:
            'ES module scripts are not supported. Your browser is too old to run this application.',
    };

    // ── Render blocking error UI ──────────────────────────────────────────────
    // Uses only inline styles — style.css may not be loaded yet.

    function renderError(failedKeys) {
        var items = failedKeys.map(function (k) {
            return '<li style="margin:0.5rem 0">' + (MESSAGES[k] || ('Missing capability: ' + k)) + '</li>';
        }).join('');

        var html =
            '<div style="' +
                'position:fixed;inset:0;background:#0d0d1a;color:#c8d3f5;' +
                'font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif;' +
                'display:flex;align-items:center;justify-content:center;padding:2rem;' +
                'z-index:99999' +
            '">' +
              '<div style="max-width:560px;width:100%">' +
                '<h1 style="font-size:1.2rem;color:#e74c3c;margin:0 0 1rem">&#x1f9c5; Osh cannot start</h1>' +
                '<p style="margin:0 0 0.75rem;color:#a0aac0;font-size:0.9rem">' +
                    'Your browser is missing one or more required capabilities:' +
                '</p>' +
                '<ul style="margin:0 0 1.25rem;padding-left:1.4rem;font-size:0.875rem;line-height:1.6;color:#c8d3f5">' +
                    items +
                '</ul>' +
                '<p style="margin:0;font-size:0.8rem;color:#666">' +
                    'Try a recent version of Firefox, Chrome, or Tor Browser. ' +
                    'If you are in Lockdown Mode, WebRTC and WebAssembly compilation may be blocked.' +
                '</p>' +
              '</div>' +
            '</div>';

        // Wait for body to exist, then inject
        function inject() {
            if (document.body) {
                document.body.insertAdjacentHTML('afterbegin', html);
            } else {
                document.addEventListener('DOMContentLoaded', inject);
            }
        }
        inject();
    }

    renderError(failures);

}());
