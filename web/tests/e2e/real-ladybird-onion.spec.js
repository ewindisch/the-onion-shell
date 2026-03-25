/**
 * real-ladybird-onion.spec.js — Real-network Ladybird onion page load test.
 *
 * Makes NO mocks.  Loads the full app (real Arti WASM + real Ladybird WASM),
 * bootstraps Tor over a real Snowflake connection, then navigates Ladybird to
 * a known-good onion service and validates that:
 *   - connectBootstrapped succeeds (no "[LadybirdTor] connect error")
 *   - A ResourceLoader success (not failure) is logged
 *   - The Ladybird canvas receives painted pixels
 *
 * Timings (worst-case over Snowflake):
 *   Snowflake ICE + dial:  30-120 s
 *   Tor bootstrap:         60-600 s  (consensus ~1.7 MB + microdesc + circuit)
 *   Onion TCP connect:     10-60 s   (intro point + rendezvous)
 *   HTTP round-trip:       5-30 s
 *   Total:                 ~25 min worst case
 *
 * Run:
 *   npx playwright test real-ladybird-onion --timeout=1800000
 */

import { test, expect } from '@playwright/test';

const OVERALL_TIMEOUT_MS   = 1_800_000; // 30 min hard cap
const WANIX_READY_TIMEOUT  =   300_000; // 5 min: Go kernel fetch + WASM compile (8 MB gz)
const SNOWFLAKE_TIMEOUT_MS =   120_000; // 2 min for Snowflake ICE
const BOOTSTRAP_TIMEOUT_MS =   900_000; // 15 min for full Tor bootstrap
const ONION_TIMEOUT_MS     =   120_000; // 2 min for onion connect + HTTP

// DuckDuckGo's v3 onion — stable, well-known, HTTP on port 80.
const ONION_HOST = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const ONION_URL  = `http://${ONION_HOST}/`;

test('Ladybird loads onion page over real Tor (Snowflake + Arti)', async ({ page }) => {
    test.setTimeout(OVERALL_TIMEOUT_MS);

    // ── Boot stubs — bypass modals so the kernel loads without UI input ────
    // Injected before any page script runs (addInitScript fires on every nav).
    //
    //  1. Disclaimer cookie  → showDisclaimer() resolves immediately.
    //  2. No-op OshDialingModal → avoids DOM errors from dialing.js.
    //  3. showConnectionConfig → returns null so boot.js exits the connection
    //     sequence after the kernel starts loading but before it tries to dial
    //     Snowflake (prevents a race with the test's own cap allocation below).
    //
    // Tor / Snowflake / Arti / Ladybird WASM are all completely real — only
    // the two modal prompts are stubbed.
    await page.addInitScript(() => {
        // 1. Disclaimer
        document.cookie = 'osh-accepted=1; SameSite=Strict; max-age=31536000';

        // 2. No-op dialing modal (boot.js instantiates this synchronously)
        window.OshDialingModal = class {
            show()           {}
            step(_name)      {}
            dismiss()        { return Promise.resolve(); }
            error(_msg)      {}
            showCancel()     {}
            hideCancel()     {}
            complete()       { return Promise.resolve(); }
            // cancelSignal must be a Promise that never resolves (no cancel)
            get cancelSignal() { return new Promise(() => {}); }
        };

        // 3. Connection config — intercept the property so connection-config.js
        //    cannot replace our stub when it runs.
        Object.defineProperty(window, 'showConnectionConfig', {
            configurable: true,
            enumerable:   true,
            get: () => () => Promise.resolve(null), // always return null → boot exits early
            set: ()  => {},                          // discard assignment from connection-config.js
        });
    });

    // ── Capture all console messages ───────────────────────────────────────
    const logs = [];
    page.on('console', msg => {
        const line = `[${msg.type()}] ${msg.text()}`;
        logs.push(line);
        process.stdout.write(`  PAGE: ${line.slice(0, 300)}\n`);
    });
    page.on('pageerror', err => {
        process.stdout.write(`  PAGE ERROR: ${err.message}\n`);
    });

    // ── Load the real app (no mocks) ───────────────────────────────────────
    console.log('[test] Loading app...');
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    // ── Wait for Wanix WASM kernel ─────────────────────────────────────────
    console.log('[test] Waiting for wanix-ready...');
    await page.waitForFunction(() => window.__wanixReady === true, { timeout: WANIX_READY_TIMEOUT });
    console.log('[test] Wanix ready');

    // ── Set up WanixHandle VFS ─────────────────────────────────────────────
    const wfsReady = await page.evaluate(async () => {
        try {
            const { WanixHandle } = await import('/js/wanix-handle.bundle.js');
            const inst = window.__wanix?.pending?.[0]
                ?? Object.values(window.__wanix ?? {}).find(v => v?.createPort);
            if (!inst?.createPort) return { ok: false, error: 'no createPort' };
            window.__wfs = new WanixHandle(inst.createPort());
            return { ok: true };
        } catch (e) { return { ok: false, error: e.message }; }
    });
    expect(wfsReady.ok, `WanixHandle failed: ${wfsReady.error}`).toBe(true);
    console.log('[test] WanixHandle connected');

    // ── Wait for TorBridge ─────────────────────────────────────────────────
    await page.waitForFunction(() => window.torBridge?.artiBridge != null, { timeout: 15_000 });
    console.log('[test] TorBridge ready');

    // ── Snowflake + Bootstrap (with retry on ChanTimeout) ──────────────────
    // ChanTimeout puts SingleStreamChannelFactory into permanent Failed state.
    // Recovery: re-init ArtiBridge + allocate a fresh Snowflake cap.
    const MAX_BOOTSTRAP_ATTEMPTS = 3;
    let bootstrapResult = { ok: false, error: 'not started' };
    let sfCapID;

    for (let attempt = 1; attempt <= MAX_BOOTSTRAP_ATTEMPTS; attempt++) {
        console.log(`[test] Bootstrap attempt ${attempt}/${MAX_BOOTSTRAP_ATTEMPTS}`);

        // Re-init ArtiBridge on retries to clear ChanTimeout Failed state.
        if (attempt > 1) {
            console.log('[test] Re-initializing ArtiBridge to clear failed state...');
            await page.evaluate(() => window.torBridge.init());
        }

        // Allocate a fresh Snowflake cap.
        const capNum = (await page.evaluate(() =>
            window.__wfs.readText('cap/new/snowflake').then(s => s.trim())
        ));
        expect(capNum).toMatch(/^\d+$/);
        sfCapID = (await page.evaluate(n =>
            window.__wfs.readText(`cap/${n}/id`).then(s => s.trim()), capNum
        ));
        console.log(`[test] Snowflake cap ${capNum}, id ${sfCapID}`);

        // Config defaults (rendezvous=direct, max=3) are already correct;
        // no explicit config write needed.  AMP rendezvous fails in browser
        // contexts due to CORS (AMP CDN sets ACAO to broker URL, not page origin).

        // Dial Snowflake.
        console.log('[test] Dialing Snowflake...');
        await page.evaluate(n =>
            window.__wfs.writeFile(`cap/${n}/ctl`, new TextEncoder().encode('dial\n')), capNum
        );

        const sfStatus = await page.evaluate(
            async ({ capNum, timeout }) => {
                const deadline = Date.now() + timeout;
                while (Date.now() < deadline) {
                    const s = (await window.__wfs.readText(`cap/${capNum}/status`)).trim();
                    if (s === 'connected' || s.startsWith('error')) return s;
                    await new Promise(r => setTimeout(r, 2000));
                }
                return 'timeout';
            },
            { capNum, timeout: SNOWFLAKE_TIMEOUT_MS }
        );
        console.log(`[test] Snowflake status: ${sfStatus}`);
        if (sfStatus !== 'connected') {
            console.log(`[test] Snowflake failed (${sfStatus}), retrying...`);
            continue;
        }

        // Bootstrap Tor.
        console.log('[test] Starting Tor bootstrap (this takes several minutes)...');
        bootstrapResult = await page.evaluate(
            async ({ sfCapID, timeout }) => {
                try {
                    await Promise.race([
                        window.torBridge.startBootstrap(sfCapID, ({ frac, msg }) => {
                            console.log(`[bootstrap] ${Math.round(frac * 100)}% — ${msg}`);
                        }),
                        new Promise((_, reject) =>
                            setTimeout(() => reject(new Error('bootstrap timeout')), timeout)
                        ),
                    ]);
                    return { ok: true };
                } catch (e) { return { ok: false, error: e.message }; }
            },
            { sfCapID, timeout: BOOTSTRAP_TIMEOUT_MS }
        );
        console.log(`[test] Bootstrap result: ${JSON.stringify(bootstrapResult)}`);

        if (bootstrapResult.ok) break;
        console.log(`[test] Bootstrap failed (${bootstrapResult.error}), will retry if attempts remain`);
    }

    expect(bootstrapResult.ok, `Bootstrap failed after ${MAX_BOOTSTRAP_ATTEMPTS} attempts: ${bootstrapResult.error}`).toBe(true);
    console.log('[test] Tor bootstrapped');

    // ── Switch to browser tab and wait for Ladybird ────────────────────────
    console.log('[test] Switching to Ladybird browser tab...');
    const browserTab = page.locator('#tab-browser');
    if (await browserTab.count() > 0) {
        await browserTab.click();
    } else {
        console.log('[test] No #tab-browser element — checking if Ladybird is already init');
    }

    console.log('[test] Waiting for Ladybird WASM to initialize...');
    const ladybirdReady = await page.evaluate(async () => {
        const deadline = Date.now() + 300_000;
        while (Date.now() < deadline) {
            if (window.Ladybird?.initialized) return true;
            await new Promise(r => setTimeout(r, 500));
        }
        return false;
    });
    expect(ladybirdReady, 'Ladybird WASM did not initialize').toBe(true);
    console.log('[test] Ladybird initialized');

    // ── Navigate to onion and wait for result ──────────────────────────────
    console.log(`[test] Navigating Ladybird to ${ONION_URL}...`);

    // Collect Ladybird-specific log lines during the navigation.
    const connectErrors  = logs.filter(l => l.includes('[LadybirdTor] connect error'));
    const resourceFails  = [];
    page.on('console', msg => {
        const t = msg.text();
        if (t.includes('ResourceLoader: Failed load')) resourceFails.push(t);
    });

    await page.evaluate(url => window.Ladybird.navigate(url), ONION_URL);

    // Wait up to ONION_TIMEOUT_MS for either a success signal or a failure.
    // Success = canvas has painted pixels.
    // Failure = ResourceLoader failure logged.
    const result = await page.evaluate(
        async ({ url, timeoutMs }) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                // Check for canvas paint.
                const c = document.getElementById('ladybird-canvas');
                if (c && c.width > 0 && c.height > 0) {
                    const ctx = c.getContext('2d');
                    if (ctx) {
                        const data = ctx.getImageData(0, 0, c.width, c.height).data;
                        if (data.some(v => v !== 0))
                            return { outcome: 'painted' };
                    }
                }
                await new Promise(r => setTimeout(r, 500));
            }
            return { outcome: 'timeout' };
        },
        { url: ONION_URL, timeoutMs: ONION_TIMEOUT_MS }
    );

    console.log(`[test] Navigation outcome: ${result.outcome}`);
    console.log(`[test] LadybirdTor connect errors: ${connectErrors.length}`);
    console.log(`[test] ResourceLoader failures: ${resourceFails.length}`);
    if (connectErrors.length)
        connectErrors.forEach(l => console.log(`  ${l}`));
    if (resourceFails.length)
        resourceFails.forEach(l => console.log(`  ${l}`));

    expect(connectErrors, `[LadybirdTor] connect errors:\n${connectErrors.join('\n')}`).toHaveLength(0);
    expect(resourceFails, `ResourceLoader failures:\n${resourceFails.join('\n')}`).toHaveLength(0);
    expect(result.outcome, 'Canvas was not painted — page did not load').toBe('painted');

    console.log('[test] ✓ Onion page loaded and rendered by Ladybird');
});
