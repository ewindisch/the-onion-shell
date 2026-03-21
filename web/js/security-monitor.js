/**
 * security-monitor.js — Browser environment integrity checks for Osh.
 *
 * SecurityMonitor performs anti-tampering scans across four threat categories:
 *   T1  Runtime Tampering   — native JS functions replaced or wrapped
 *   T2  DOM/SW Injection    — foreign script elements or service workers
 *   T4  Network Interference — RTCPeerConnection integrity
 *   T5  Environment Fingerprinting — extension/automation tells
 *
 * It exports window.SecurityMonitor for boot.js to instantiate, and accepts
 * signals from Go WASM via instance.signal(type, detail).
 *
 * Grade model (monotonically increasing per session):
 *   0  SECURE      — no anomalies detected
 *   1  NOTICE      — minor / expected deviation
 *   2  DEGRADED    — significant modification detected
 *   3  COMPROMISED — critical native replacement detected
 */

(function () {
    'use strict';

    // ── Grade constants ───────────────────────────────────────────────────────

    var GRADE_SECURE      = 0;
    var GRADE_NOTICE      = 1;
    var GRADE_DEGRADED    = 2;
    var GRADE_COMPROMISED = 3;

    var GRADE_LABELS = ['SECURE', 'NOTICE', 'DEGRADED', 'COMPROMISED'];

    // ── Helpers ───────────────────────────────────────────────────────────────

    function isNativeCode(fn) {
        if (typeof fn !== 'function') return false;
        try {
            var s = Function.prototype.toString.call(fn);
            return /\{\s*\[native code\]\s*\}/.test(s);
        } catch (_) {
            return false;
        }
    }

    // ── SecurityMonitor ───────────────────────────────────────────────────────

    function SecurityMonitor(caps) {
        // caps = window.__oshCaps, may be undefined in degraded environments
        this._caps = caps || {};
        this._grade = GRADE_SECURE;
        this._signals = [];
        this._heartbeatTimer = null;

        // Cached original natives from compat.js capture (moved under _caps)
        this._orig = (caps && caps._natives) || {};
    }

    // ── Public API ────────────────────────────────────────────────────────────

    /**
     * Run a full scan. Returns the new grade (0–3).
     */
    SecurityMonitor.prototype.scan = async function () {
        this._checkT1();
        await this._checkT2();
        this._checkT4();
        this._checkT5();
        return this._grade;
    };

    /**
     * signal(type, detail) — called by Go WASM to report anomalies detected
     * inside the WASM boundary (T1 prototype / MO registry checks, etc.).
     * type: string  e.g. 'T1', 'T2', 'T4', 'T5'
     * detail: string  human-readable description
     */
    SecurityMonitor.prototype.signal = function (type, detail) {
        var grade = GRADE_DEGRADED;
        if (type === 'T1' || type === 'T4') grade = GRADE_COMPROMISED;
        this._raise(grade, type, detail);
    };

    /**
     * Return current grade (0–3).
     */
    SecurityMonitor.prototype.grade = function () {
        return this._grade;
    };

    /**
     * Return grade label string.
     */
    SecurityMonitor.prototype.gradeLabel = function () {
        return GRADE_LABELS[this._grade] || 'UNKNOWN';
    };

    /**
     * Return copy of signal log.
     */
    SecurityMonitor.prototype.signals = function () {
        return this._signals.slice();
    };

    /**
     * Start random-interval heartbeat scans (T1 every tick, T2 occasionally).
     * minMs/maxMs default to 15–45 s.
     */
    SecurityMonitor.prototype.startHeartbeat = function (minMs, maxMs) {
        if (minMs === undefined) minMs = 15000;
        if (maxMs === undefined) maxMs = 45000;
        var self = this;
        function scheduleNext() {
            var delay = minMs + Math.random() * (maxMs - minMs);
            self._heartbeatTimer = setTimeout(function () {
                self._checkT1();
                self._checkT4();
                // Run T2 (async, heavier) on ~1/3 of ticks
                if (Math.random() < 0.33) {
                    self._checkT2().catch(function () {});
                }
                scheduleNext();
            }, delay);
        }
        scheduleNext();
    };

    /**
     * Stop heartbeat (e.g. on page unload).
     */
    SecurityMonitor.prototype.stopHeartbeat = function () {
        if (this._heartbeatTimer !== null) {
            clearTimeout(this._heartbeatTimer);
            this._heartbeatTimer = null;
        }
    };

    // ── Internal ──────────────────────────────────────────────────────────────

    SecurityMonitor.prototype._raise = function (grade, type, detail) {
        // Grade is monotonically increasing.
        if (grade > this._grade) {
            this._grade = grade;
        }
        var entry = { type: type, grade: grade, detail: detail, ts: Date.now() };
        this._signals.push(entry);

        // Notify Go-owned header UI if available.
        try {
            if (window.__oshUI && typeof window.__oshUI.setGrade === 'function') {
                window.__oshUI.setGrade(this._grade, GRADE_LABELS[this._grade], detail);
            }
        } catch (_) {}

        // Dispatch DOM event for boot.js tamper warning queue.
        try {
            document.dispatchEvent(new CustomEvent('osh-security-signal', {
                detail: entry,
                bubbles: false,
                cancelable: false,
            }));
        } catch (_) {}
    };

    // T1 — Runtime Tampering: compare live values to captured natives.
    SecurityMonitor.prototype._checkT1 = function () {
        var orig = this._orig;

        // fetch
        if (orig.fetch && window.fetch !== orig.fetch) {
            this._raise(GRADE_COMPROMISED, 'T1',
                'window.fetch has been replaced (extension or injected script).');
        } else if (orig.fetch && !isNativeCode(window.fetch)) {
            this._raise(GRADE_DEGRADED, 'T1',
                'window.fetch does not report as native code.');
        }

        // XMLHttpRequest.open
        if (orig.xhrOpen && XMLHttpRequest.prototype.open !== orig.xhrOpen) {
            this._raise(GRADE_COMPROMISED, 'T1',
                'XMLHttpRequest.prototype.open has been replaced.');
        }

        // WebSocket
        if (orig.WebSocket && window.WebSocket !== orig.WebSocket) {
            this._raise(GRADE_COMPROMISED, 'T1',
                'window.WebSocket has been replaced.');
        }

        // crypto.subtle.importKey
        if (orig.cryptoImportKey &&
            window.crypto && window.crypto.subtle &&
            window.crypto.subtle.importKey !== orig.cryptoImportKey) {
            this._raise(GRADE_COMPROMISED, 'T1',
                'crypto.subtle.importKey has been replaced.');
        }

        // Element.prototype.attachShadow
        if (orig.attachShadow &&
            Element.prototype.attachShadow !== orig.attachShadow) {
            this._raise(GRADE_COMPROMISED, 'T1',
                'Element.prototype.attachShadow has been replaced.');
        }
    };

    // T2 — DOM/SW Injection: foreign script elements or unexpected service workers.
    SecurityMonitor.prototype._checkT2 = async function () {
        // Foreign script elements (src outside current origin)
        var scripts = document.querySelectorAll('script[src]');
        var origin = window.location.origin;
        for (var i = 0; i < scripts.length; i++) {
            try {
                var src = scripts[i].src;
                if (src && !src.startsWith(origin) && !src.startsWith('blob:')) {
                    this._raise(GRADE_DEGRADED, 'T2',
                        'Foreign script element detected: ' + src.slice(0, 80));
                }
            } catch (_) {}
        }

        // Unexpected service worker registrations
        if (navigator.serviceWorker) {
            try {
                var regs = await navigator.serviceWorker.getRegistrations();
                for (var j = 0; j < regs.length; j++) {
                    var sw = regs[j].active || regs[j].installing || regs[j].waiting;
                    if (sw) {
                        var swUrl = sw.scriptURL || '';
                        if (swUrl && !swUrl.startsWith(origin)) {
                            this._raise(GRADE_DEGRADED, 'T2',
                                'Foreign service worker registered: ' + swUrl.slice(0, 80));
                        }
                    }
                }
            } catch (_) {}
        }
    };

    // T4 — Network Interference: RTCPeerConnection integrity.
    SecurityMonitor.prototype._checkT4 = function () {
        var orig = this._orig;
        if (!orig.RTCPeerConnection) return;
        if (window.RTCPeerConnection !== orig.RTCPeerConnection) {
            this._raise(GRADE_COMPROMISED, 'T4',
                'RTCPeerConnection has been replaced — Snowflake transport may be intercepted.');
        } else if (!isNativeCode(window.RTCPeerConnection)) {
            this._raise(GRADE_DEGRADED, 'T4',
                'RTCPeerConnection does not report as native code.');
        }
    };

    // T5 — Environment Fingerprinting: extension/automation tells.
    SecurityMonitor.prototype._checkT5 = function () {
        // chrome.runtime.id present → running inside a Chrome extension page
        try {
            if (window.chrome && window.chrome.runtime && window.chrome.runtime.id) {
                this._raise(GRADE_NOTICE, 'T5',
                    'Chrome extension environment detected (chrome.runtime.id present).');
            }
        } catch (_) {}

        // navigator.webdriver → Selenium / Playwright automation
        try {
            if (navigator.webdriver === true) {
                this._raise(GRADE_NOTICE, 'T5',
                    'Automated browser detected (navigator.webdriver = true).');
            }
        } catch (_) {}
    };

    // ── Export ────────────────────────────────────────────────────────────────

    window.SecurityMonitor = SecurityMonitor;

}());
