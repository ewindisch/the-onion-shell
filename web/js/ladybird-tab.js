/**
 * ladybird-tab.js — Tab switching + Ladybird WASM browser tab for Osh.
 *
 * Security notes:
 *  - T1: Snapshots/restores native function references around the Emscripten
 *    module init so SecurityMonitor does not see them as tampered.
 *  - Integrity guard: refuses to load ladybird/index.js if its hash is absent
 *    from window.__oshHashes (populated by build-web from hashes.js).
 *  - stringToNewUTF8 is used (allocateUTF8 was removed in Emscripten 3.2+).
 */

(function () {
    'use strict';

    // ── DOM refs ──────────────────────────────────────────────────────────────

    const tabShell   = document.getElementById('tab-shell');
    const tabBrowser = document.getElementById('tab-browser');
    const terminal   = document.getElementById('terminal');
    const browserPanel  = document.getElementById('browser-panel');
    const urlInput   = document.getElementById('browser-url-input');
    const goBtn      = document.getElementById('browser-go');
    const canvas     = document.getElementById('ladybird-canvas');

    if (!tabShell || !tabBrowser || !terminal || !browserPanel || !canvas) {
        // HTML not yet updated — no-op so boot.js can still reference LadybirdTab
        window.LadybirdTab = { showBrowser() {}, navigate() {} };
        return;
    }

    // ── State ─────────────────────────────────────────────────────────────────

    let ladybirdModule = null;      // createLadybirdModule instance
    let ladybirdReady  = false;
    let loading        = false;
    let pendingUrl     = null;

    // ── Tab switching ─────────────────────────────────────────────────────────

    function showShell() {
        tabShell.classList.add('active');
        tabBrowser.classList.remove('active');
        terminal.style.display = 'flex';
        browserPanel.style.display = 'none';
    }

    function showBrowser() {
        tabShell.classList.remove('active');
        tabBrowser.classList.add('active');
        terminal.style.display = 'none';
        browserPanel.style.display = 'flex';

        if (!ladybirdReady && !loading) {
            loadLadybird();
        }
        canvas.focus();
    }

    tabShell.addEventListener('click', showShell);
    tabBrowser.addEventListener('click', showBrowser);

    // ── URL bar ───────────────────────────────────────────────────────────────

    function navigate(url) {
        if (!url) return;
        // Ensure protocol prefix
        if (!/^[a-z][a-z0-9+\-.]*:/i.test(url))
            url = 'https://' + url;
        urlInput.value = url;
        if (ladybirdReady) {
            window.Ladybird.navigate(url);
        } else {
            pendingUrl = url;
        }
    }

    goBtn.addEventListener('click', () => navigate(urlInput.value.trim()));
    urlInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') navigate(urlInput.value.trim());
    });

    // ── Ladybird WASM loader ──────────────────────────────────────────────────

    function showUnavailable(reason) {
        // Draw a "not available" message directly on the canvas.
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const w = canvas.width  || canvas.offsetWidth  || 800;
        const h = canvas.height || canvas.offsetHeight || 600;
        canvas.width  = w;
        canvas.height = h;
        ctx.fillStyle = '#0d0d1a';
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = '#4a5568';
        ctx.font = 'bold 18px monospace';
        ctx.textAlign = 'center';
        ctx.fillText('Ladybird browser not available', w / 2, h / 2 - 16);
        ctx.fillStyle = '#718096';
        ctx.font = '14px monospace';
        ctx.fillText(reason, w / 2, h / 2 + 12);
    }

    async function loadLadybird() {
        if (loading) return;
        loading = true;

        // Integrity guard — refuse to load without a verified hash.
        const hash = window.__oshHashes && window.__oshHashes['ladybird/index.js'];
        if (!hash) {
            console.warn('[LadybirdTab] No integrity hash for ladybird/index.js — run build-ladybird-wasm.sh to build');
            showUnavailable('Run Meta/scripts/build-ladybird-wasm.sh to build the browser');
            loading = false;
            return;
        }

        // T1 protection: snapshot native functions Emscripten may wrap during init.
        const savedFetch        = window.fetch;
        const savedXHROpen      = XMLHttpRequest.prototype.open;
        const savedImportKey    = window.crypto && window.crypto.subtle &&
                                  window.crypto.subtle.importKey
                                  ? window.crypto.subtle.importKey.bind(window.crypto.subtle)
                                  : null;

        try {
            // Dynamically load createLadybirdModule with SRI.
            await new Promise((resolve, reject) => {
                const s = document.createElement('script');
                s.src = 'ladybird/index.js';
                s.integrity = hash;
                s.crossOrigin = 'anonymous';
                s.onload  = resolve;
                s.onerror = () => reject(new Error('Failed to load ladybird/index.js'));
                document.head.appendChild(s);
            });
        } finally {
            // Restore native references regardless of success/failure.
            window.fetch = savedFetch;
            XMLHttpRequest.prototype.open = savedXHROpen;
            if (savedImportKey && window.crypto && window.crypto.subtle)
                window.crypto.subtle.importKey = savedImportKey;
        }

        if (typeof createLadybirdModule !== 'function') {
            console.error('[LadybirdTab] createLadybirdModule not exported');
            loading = false;
            return;
        }

        // Initialise Emscripten module.
        ladybirdModule = await createLadybirdModule({
            locateFile: (path) => 'ladybird/' + path,
        });

        // Size canvas to browser panel.
        const rect = canvas.getBoundingClientRect();
        const w = Math.max(rect.width  || 800, 1) | 0;
        const h = Math.max(rect.height || 600, 1) | 0;

        // Ladybird.init is async (wasm_initialize may be Asyncified).
        let initOk;
        try {
            initOk = await window.Ladybird.init('ladybird-canvas', w, h);
        } catch (e) {
            console.error('[LadybirdTab] Ladybird.init threw:', e);
            loading = false;
            return;
        }
        if (!initOk) {
            console.error('[LadybirdTab] Ladybird.init failed');
            loading = false;
            return;
        }

        ladybirdReady = true;
        loading = false;

        if (pendingUrl) {
            window.Ladybird.navigate(pendingUrl);
            pendingUrl = null;
        }
    }

    // ── Resize observer ───────────────────────────────────────────────────────

    const ro = new ResizeObserver(() => {
        if (!ladybirdReady) return;
        const rect = browserPanel.getBoundingClientRect();
        const w = Math.max(rect.width  - 4, 1) | 0;
        const h = Math.max(rect.height - 36, 1) | 0; // subtract URL bar height
        window.Ladybird.resize(w, h);
    });
    ro.observe(browserPanel);

    // ── Public API ────────────────────────────────────────────────────────────

    window.LadybirdTab = { showBrowser, navigate };

}());
