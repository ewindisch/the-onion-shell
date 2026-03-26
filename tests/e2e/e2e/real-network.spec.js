/**
 * Real-network Tor circuit establishment test.
 *
 * This test makes NO mocks. It:
 *  1. Loads the real page with real Arti WASM + real wanix-tor.wasm
 *  2. Uses WanixHandle (duplex VFS client) to dial a real Snowflake bridge
 *  3. Waits for window.__sfConns to be populated (our Option A wire-up)
 *  4. Calls TorBridge.connectToOnionViaJsConn to establish a real Tor circuit
 *     to DuckDuckGo's .onion (a stable, well-known hidden service)
 *
 * Snowflake dial: ~30-90 s
 * Tor circuit:    ~30-60 s
 * Total timeout:  5 minutes
 *
 * Run with:
 *   npx playwright test e2e/real-network.spec.js --timeout=300000
 */

import { test, expect } from '@playwright/test';

const ONION_ADDR = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion:80';
const SNOWFLAKE_TIMEOUT_MS = 120_000;  // 2 min — broker round-trip + WebRTC ICE
const CIRCUIT_TIMEOUT_MS  = 1_080_000; // 18 min — full bootstrap + onion over snowflake (consensus ~1.7MB + microdesc + circuit + possible SF reconnects)
const OVERALL_TIMEOUT_MS  = 1_260_000; // 21 min hard cap (2 min snowflake + 18 min circuit + 1 min margin)

// Helper: poll an async check() every intervalMs until it returns truthy or timeoutMs elapses.
async function pollUntil(check, timeoutMs, intervalMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const result = await check();
        if (result) return result;
        await new Promise(r => setTimeout(r, intervalMs));
    }
    return null;
}

test('Snowflake dials, __sfConns populated, Tor circuit established to DuckDuckGo onion', async ({ page }) => {
    test.setTimeout(OVERALL_TIMEOUT_MS);
    const logs = [];
    page.on('console', msg => {
        const text = `[${msg.type()}] ${msg.text()}`;
        logs.push(text);
        // Mirror to test runner output in real time
        console.log(`  PAGE: ${text}`);
    });
    page.on('pageerror', err => {
        console.error(`  PAGE ERROR: ${err.message}`);
    });

    // ── 1. Load the real page ──────────────────────────────────────────────
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    // ── 2. Wait for wanix WASM to be ready ────────────────────────────────
    console.log('[test] waiting for wanix-ready...');
    await page.waitForFunction(() => window.__wanixReady === true, { timeout: 30_000 });
    console.log('[test] wanix ready');

    // ── 3. Build a WanixHandle over the kernel's createPort() ─────────────
    // Inject the ESM bundle and hook it up.
    const wfsReady = await page.evaluate(async () => {
        try {
            const { WanixHandle } = await import('/js/wanix-handle.bundle.js');
            // Find the first wanix instance
            const inst = window.__wanix?.pending?.[0] ?? Object.values(window.__wanix ?? {}).find(v => v?.createPort);
            if (!inst?.createPort) return { ok: false, error: 'no createPort' };
            const port = inst.createPort();
            window.__wfs = new WanixHandle(port);
            return { ok: true };
        } catch (e) {
            return { ok: false, error: e.message };
        }
    });
    expect(wfsReady.ok, `WanixHandle setup failed: ${wfsReady.error}`).toBe(true);
    console.log('[test] WanixHandle connected to VFS');

    // ── 4. Allocate a snowflake cap ────────────────────────────────────────
    const capNum = await page.evaluate(async () => {
        const raw = await window.__wfs.readText('cap/new/snowflake');
        return raw.trim();
    });
    expect(capNum).toMatch(/^\d+$/);
    console.log(`[test] snowflake cap allocated: #${capNum}`);

    // ── 5. Read the JS-side capID from the id file ─────────────────────────
    const sfCapID = await page.evaluate(async (capNum) => {
        const raw = await window.__wfs.readText(`cap/${capNum}/id`);
        return raw.trim();
    }, capNum);
    expect(sfCapID).toMatch(/^sf\d+$/);
    console.log(`[test] JS capID: ${sfCapID}`);

    // ── 6. Trigger the dial ───────────────────────────────────────────────
    console.log('[test] dialing Snowflake (this may take 30-90 seconds)...');
    await page.evaluate(async (capNum) => {
        await window.__wfs.writeFile(`cap/${capNum}/ctl`, new TextEncoder().encode('dial\n'));
    }, capNum);

    // ── 7. Poll status until connected or error ───────────────────────────
    const snowflakeStatus = await page.evaluate(
        async ({ capNum, timeoutMs }) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const s = (await window.__wfs.readText(`cap/${capNum}/status`)).trim();
                if (s === 'connected' || s.startsWith('error')) return s;
                await new Promise(r => setTimeout(r, 2000));
            }
            return 'timeout';
        },
        { capNum, timeoutMs: SNOWFLAKE_TIMEOUT_MS }
    );
    console.log(`[test] snowflake status: ${snowflakeStatus}`);
    expect(snowflakeStatus, `Snowflake did not connect: ${snowflakeStatus}`).toBe('connected');

    // ── 8. Confirm window.__sfConns[sfCapID] was populated ────────────────
    const connPublished = await page.evaluate((sfCapID) => {
        const conn = window.__sfConns?.[sfCapID];
        return conn != null && typeof conn.read === 'function';
    }, sfCapID);
    expect(connPublished, `window.__sfConns['${sfCapID}'] not populated`).toBe(true);
    console.log(`[test] window.__sfConns[${sfCapID}] confirmed`);

    // ── 9. Wait for TorBridge to auto-init ────────────────────────────────
    console.log('[test] waiting for TorBridge...');
    const torBridgeReady = await page.waitForFunction(
        () => window.torBridge?.artiBridge != null,
        { timeout: 30_000 }
    ).then(() => true).catch(() => false);
    expect(torBridgeReady, 'TorBridge did not initialise').toBe(true);
    console.log('[test] TorBridge ready');

    // ── 10. Establish Tor circuit via connectToOnionViaJsConn ─────────────
    console.log(`[test] establishing Tor circuit to ${ONION_ADDR} (30-120 seconds)...`);
    const circuitResult = await page.evaluate(
        async ({ sfCapID, onionAddr, timeoutMs }) => {
            const jsConn = window.__sfConns?.[sfCapID];
            if (!jsConn) return { error: `no jsConn for ${sfCapID}` };

            const racePromise = Promise.race([
                window.torBridge.connectToOnionViaJsConn(jsConn, onionAddr),
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('circuit timeout')), timeoutMs)
                ),
            ]);

            try {
                const connId = await racePromise;
                return { connId, activeConnections: window.torBridge.getStatus().activeConnections };
            } catch (e) {
                return { error: e.message };
            }
        },
        { sfCapID, onionAddr: ONION_ADDR, timeoutMs: CIRCUIT_TIMEOUT_MS }
    );

    console.log(`[test] circuit result: ${JSON.stringify(circuitResult)}`);
    expect(circuitResult.error, `Circuit failed: ${circuitResult.error}`).toBeUndefined();
    expect(typeof circuitResult.connId).toBe('number');
    expect(circuitResult.activeConnections).toBe(1);
    console.log(`[test] ✓ Tor circuit established! connection ID: ${circuitResult.connId}`);
});
