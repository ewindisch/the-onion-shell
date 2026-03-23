/**
 * security-monitor.js — Browser environment integrity checks for Osh.
 *
 * SecurityMonitor performs anti-tampering scans across four threat categories:
 *   T1  Runtime Tampering   — native JS functions replaced or wrapped
 *   T2  DOM/SW Injection    — foreign script elements or service workers
 *   T4  Network Interference — RTCPeerConnection integrity
 *   T5  Environment Fingerprinting — extension/automation tells
 *
 * Scoring model:
 *   - Continuous score 0.0–1.0, monotonically increasing per session.
 *   - Each finding adds a weight (0.05–0.4) to the score, clamped to 1.0.
 *   - Mapped to a green→yellow→red hue gradient via sqrt curve for display.
 *   - No discrete labels — the color IS the indicator.
 *
 * Log storage:
 *   - Message table: Map<hash, {id, type, detail}> — deduplicated, bounded at 128.
 *   - Ring buffer: [{msgId, ts}, ...] — fixed capacity (512), stores individual
 *     occurrences with timestamps.  Each entry is ~12 bytes (index + timestamp).
 */

(function () {
    'use strict';

    // ── Finding weights ──────────────────────────────────────────────────────
    // Each distinct finding adds this much to the score (once).
    // Repeated detections of the same finding do NOT increase the score.

    var WEIGHT_NOTICE  = 0.05;  // informational (automation, extension env)
    var WEIGHT_WARNING = 0.15;  // reference changed, still native
    var WEIGHT_DANGER  = 0.35;  // replaced with non-native code

    // ── Ring buffer capacity ─────────────────────────────────────────────────

    var RING_CAPACITY    = 512;
    var MAX_MESSAGES     = 128;

    // ── Helpers ──────────────────────────────────────────────────────────────

    function isNativeCode(fn) {
        if (typeof fn !== 'function') return false;
        try {
            var s = Function.prototype.toString.call(fn);
            return /\{\s*\[native code\]\s*\}/.test(s);
        } catch (_) {
            return false;
        }
    }

    /** Simple string hash for message deduplication. */
    function strHash(s) {
        var h = 0;
        for (var i = 0; i < s.length; i++) {
            h = ((h << 5) - h + s.charCodeAt(i)) | 0;
        }
        return h;
    }

    /**
     * Map score (0–1) to CSS hsl hue.  Sqrt curve so the first finding
     * visibly shifts off green; subsequent ones push toward red with
     * diminishing marginal shift.
     * score 0 → hue 120 (green), score 1 → hue 0 (red).
     */
    function scoreToHue(score) {
        return Math.round(120 * (1 - Math.sqrt(Math.min(score, 1))));
    }

    // ── SecurityMonitor ──────────────────────────────────────────────────────

    function SecurityMonitor(caps) {
        this._caps = caps || {};
        this._score = 0;
        this._heartbeatTimer = null;

        // Cached original natives from compat.js capture
        this._orig = (caps && caps._natives) || {};

        // Deduplicated message table: hash → {id, type, detail, weight}
        this._messages = new Map();
        this._nextMsgId = 0;

        // Set of message hashes that have already contributed to the score.
        this._scored = new Set();

        // Ring buffer of {msgId, ts} entries.
        this._ring = new Array(RING_CAPACITY);
        this._ringHead = 0;   // next write position
        this._ringCount = 0;  // entries written (capped at RING_CAPACITY)
    }

    // ── Public API ───────────────────────────────────────────────────────────

    /** Run a full scan. Returns the current score (0–1). */
    SecurityMonitor.prototype.scan = async function () {
        this._checkT1();
        await this._checkT2();
        this._checkT4();
        this._checkT5();
        return this._score;
    };

    /** External signal from Go WASM. */
    SecurityMonitor.prototype.signal = function (type, detail) {
        var weight = (type === 'T1' || type === 'T4') ? WEIGHT_DANGER : WEIGHT_WARNING;
        this._raise(weight, type, detail);
    };

    /** Current score 0–1. */
    SecurityMonitor.prototype.score = function () {
        return this._score;
    };

    /** HSL hue for the current score (120=green, 0=red). */
    SecurityMonitor.prototype.hue = function () {
        return scoreToHue(this._score);
    };

    /**
     * Return the log as an array of {ts, type, detail} in reverse
     * chronological order, up to `limit` entries (default: all).
     */
    SecurityMonitor.prototype.log = function (limit) {
        var n = Math.min(this._ringCount, RING_CAPACITY);
        if (limit !== undefined && limit < n) n = limit;
        var out = [];
        for (var i = 0; i < n; i++) {
            var idx = (this._ringHead - 1 - i + RING_CAPACITY) % RING_CAPACITY;
            var entry = this._ring[idx];
            if (!entry) break;
            var msg = null;
            // Resolve msgId back to message table
            this._messages.forEach(function (v) {
                if (v.id === entry.msgId) msg = v;
            });
            if (msg) {
                out.push({ ts: entry.ts, type: msg.type, detail: msg.detail });
            }
        }
        return out;
    };

    /** Start random-interval heartbeat scans. */
    SecurityMonitor.prototype.startHeartbeat = function (minMs, maxMs) {
        if (minMs === undefined) minMs = 15000;
        if (maxMs === undefined) maxMs = 45000;
        var self = this;
        function scheduleNext() {
            var delay = minMs + Math.random() * (maxMs - minMs);
            self._heartbeatTimer = setTimeout(function () {
                self._checkT1();
                self._checkT4();
                if (Math.random() < 0.33) {
                    self._checkT2().catch(function () {});
                }
                scheduleNext();
            }, delay);
        }
        scheduleNext();
    };

    SecurityMonitor.prototype.stopHeartbeat = function () {
        if (this._heartbeatTimer !== null) {
            clearTimeout(this._heartbeatTimer);
            this._heartbeatTimer = null;
        }
    };

    // ── Backwards-compatible API (used by boot.js, sponsor.go) ───────────

    /** Map score to a 0–3 grade for callers that still use discrete grades. */
    SecurityMonitor.prototype.grade = function () {
        if (this._score <= 0)    return 0;
        if (this._score <= 0.1)  return 1;
        if (this._score <= 0.4)  return 2;
        return 3;
    };

    SecurityMonitor.prototype.gradeLabel = function () {
        var labels = ['OK', 'NOTICE', 'WARNING', 'DANGER'];
        return labels[this.grade()];
    };

    // ── Internal ─────────────────────────────────────────────────────────────

    SecurityMonitor.prototype._raise = function (weight, type, detail) {
        var key = strHash(type + ':' + detail);

        // Register message if new (bounded).
        if (!this._messages.has(key)) {
            if (this._messages.size >= MAX_MESSAGES) {
                // Table full — reuse a generic overflow entry.
                key = strHash('overflow');
                if (!this._messages.has(key)) {
                    this._messages.set(key, {
                        id: this._nextMsgId++,
                        type: type,
                        detail: '(additional findings suppressed)',
                        weight: WEIGHT_NOTICE,
                    });
                }
            } else {
                this._messages.set(key, {
                    id: this._nextMsgId++,
                    type: type,
                    detail: detail,
                    weight: weight,
                });
            }
        }

        var msg = this._messages.get(key);

        // Score increases only on first occurrence of each distinct finding.
        if (!this._scored.has(key)) {
            this._scored.add(key);
            this._score = Math.min(this._score + msg.weight, 1.0);
        }

        // Append to ring buffer (every occurrence gets a timestamped entry).
        this._ring[this._ringHead] = { msgId: msg.id, ts: Date.now() };
        this._ringHead = (this._ringHead + 1) % RING_CAPACITY;
        if (this._ringCount < RING_CAPACITY) this._ringCount++;

        // Notify Go-owned header UI.
        try {
            if (window.__oshUI && typeof window.__oshUI.setGrade === 'function') {
                window.__oshUI.setGrade(
                    this.grade(), this.gradeLabel(), detail);
            }
        } catch (_) {}

        // Dispatch DOM event for boot.js warning queue.
        try {
            document.dispatchEvent(new CustomEvent('osh-security-signal', {
                detail: { type: type, grade: this.grade(), detail: detail, ts: Date.now() },
                bubbles: false,
                cancelable: false,
            }));
        } catch (_) {}
    };

    // ── T1: Runtime Tampering ────────────────────────────────────────────────

    SecurityMonitor.prototype._checkT1 = function () {
        var orig = this._orig;
        var self = this;

        function checkRef(name, origRef, liveRef) {
            if (!origRef) return;
            if (liveRef === origRef) return;
            if (isNativeCode(liveRef)) {
                self._raise(WEIGHT_WARNING, 'T1',
                    name + ' reference changed (still reports native).');
            } else {
                self._raise(WEIGHT_DANGER, 'T1',
                    name + ' replaced with non-native code.');
            }
        }

        checkRef('window.fetch', orig.fetch, window.fetch);
        checkRef('XMLHttpRequest.prototype.open', orig.xhrOpen,
            XMLHttpRequest.prototype.open);
        checkRef('window.WebSocket', orig.WebSocket, window.WebSocket);

        if (orig.cryptoImportKey && window.crypto && window.crypto.subtle) {
            checkRef('crypto.subtle.importKey', orig.cryptoImportKey,
                window.crypto.subtle.importKey);
        }

        checkRef('Element.prototype.attachShadow', orig.attachShadow,
            Element.prototype.attachShadow);
    };

    // ── T2: DOM/SW Injection ─────────────────────────────────────────────────

    SecurityMonitor.prototype._checkT2 = async function () {
        var scripts = document.querySelectorAll('script[src]');
        var origin = window.location.origin;
        for (var i = 0; i < scripts.length; i++) {
            try {
                var src = scripts[i].src;
                if (src && !src.startsWith(origin) && !src.startsWith('blob:')) {
                    this._raise(WEIGHT_WARNING, 'T2',
                        'Foreign script element: ' + src.slice(0, 80));
                }
            } catch (_) {}
        }

        if (navigator.serviceWorker) {
            try {
                var regs = await navigator.serviceWorker.getRegistrations();
                for (var j = 0; j < regs.length; j++) {
                    var sw = regs[j].active || regs[j].installing || regs[j].waiting;
                    if (sw) {
                        var swUrl = sw.scriptURL || '';
                        if (swUrl && !swUrl.startsWith(origin)) {
                            this._raise(WEIGHT_WARNING, 'T2',
                                'Foreign service worker: ' + swUrl.slice(0, 80));
                        }
                    }
                }
            } catch (_) {}
        }
    };

    // ── T4: Network Interference ─────────────────────────────────────────────

    SecurityMonitor.prototype._checkT4 = function () {
        var orig = this._orig;
        if (!orig.RTCPeerConnection) return;
        if (window.RTCPeerConnection === orig.RTCPeerConnection) return;
        if (isNativeCode(window.RTCPeerConnection)) {
            this._raise(WEIGHT_WARNING, 'T4',
                'RTCPeerConnection reference changed (still reports native).');
        } else {
            this._raise(WEIGHT_DANGER, 'T4',
                'RTCPeerConnection replaced — Snowflake transport may be intercepted.');
        }
    };

    // ── T5: Environment Fingerprinting ───────────────────────────────────────

    SecurityMonitor.prototype._checkT5 = function () {
        try {
            if (window.chrome && window.chrome.runtime && window.chrome.runtime.id) {
                this._raise(WEIGHT_NOTICE, 'T5',
                    'Chrome extension environment detected.');
            }
        } catch (_) {}

        try {
            if (navigator.webdriver === true) {
                this._raise(WEIGHT_NOTICE, 'T5',
                    'Automated browser detected (navigator.webdriver).');
            }
        } catch (_) {}
    };

    // ── Export ────────────────────────────────────────────────────────────────

    window.SecurityMonitor = SecurityMonitor;

}());
