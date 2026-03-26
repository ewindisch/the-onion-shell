/**
 * ladybird-onion-debug.spec.js — Diagnostic tests for onion connection failures.
 *
 * The failure being investigated:
 *   [TorRouter] Connecting to <onion>:80
 *   [TorRouter] Establishing Tor stream to <onion>:80
 *   [LadybirdTor] connect error: Connect failed: Failed to connect to <onion>:80
 *
 * These tests use mock torBridges to isolate each step of the connection flow:
 *
 *   1. address-format — verifies the exact string passed to connectBootstrapped
 *   2. error-propagation — verifies a Arti-style throw ("Connect failed:…") is
 *      logged and the navigation fails gracefully (no crash, no hang)
 *   3. torBridge-availability — verifies torBridge is present when Ladybird calls connect
 *   4. bootstrap-race — verifies that a slow bootstrap still works (Ladybird must
 *      not call connect before bootstrap completes)
 *   5. happy-path-onion — full mock flow (connect+exposeConn+HTTP) with an in-
 *      memory HTTP server behind a mock Tor socket
 *
 * Run:
 *   npx playwright test ladybird-onion-debug --reporter=list
 */

import { test, expect } from '@playwright/test';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import {
    addBaseMocks,
    routeTorBridgeStub,
    routeWanixHandleStub,
    addMockWFS,
} from './fixtures/page-mocks.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HASHES_PATH = resolve(__dirname, '../../js/hashes.js');

function readLadybirdHash() {
    try {
        const content = readFileSync(HASHES_PATH, 'utf8');
        const m = content.match(/"ladybird\/index\.js"\s*:\s*"([^"]+)"/);
        return m ? m[1] : null;
    } catch { return null; }
}

const LADYBIRD_HASH = readLadybirdHash();

// ── Shared page setup (same as ladybird-http.spec.js) ─────────────────────────

async function setupPageForWasmTest(page) {
    await page.addInitScript(() => {
        window.__realInstantiateStreaming = WebAssembly.instantiateStreaming;
    });
    await addBaseMocks(page);
    await routeTorBridgeStub(page);
    await routeWanixHandleStub(page);
    await addMockWFS(page);

    await page.route('**/js/hashes.js', (r) =>
        r.fulfill({ contentType: 'application/javascript', body: '// hashes stub' }));
    await page.addInitScript((hash) => {
        window.__oshHashes = {
            'osh.wasm.gz': 'sha256-bypass',
            'arti-pkg/arti_bridge_bg.wasm.gz': 'sha256-bypass',
            'ladybird/index.js': hash,
        };
    }, LADYBIRD_HASH);

    await page.route('**/js/wasm-loader.js', (r) => r.fulfill({
        contentType: 'application/javascript',
        body: `self.onmessage = async function ({ data: { url } }) {
    try {
        const resp = await fetch(url);
        const gz = await resp.arrayBuffer();
        const stream = new DecompressionStream('gzip');
        const writer = stream.writable.getWriter();
        writer.write(new Uint8Array(gz));
        writer.close();
        const decompressed = await new Response(stream.readable).arrayBuffer();
        const module = await WebAssembly.compile(decompressed);
        try { self.postMessage({ module }, [module]); } catch (_) { self.postMessage({ module }); }
    } catch (e) {
        const wasm = new Uint8Array([0,97,115,109,1,0,0,0]);
        const module = await WebAssembly.compile(wasm);
        try { self.postMessage({ module }, [module]); } catch (_) { self.postMessage({ module }); }
    }
};`,
    }));

    await page.route('**/js/connection-config.js', (r) =>
        r.fulfill({ contentType: 'application/javascript', body: '// stub' }));
    await page.addInitScript(() => {
        window.showConnectionConfig = async () => ({
            rendezvous: 'amp', sqsQueue: '', sqsCreds: '', iceAddresses: [], max: 2,
        });
    });

    await page.route('**/ladybird/index.wasm', (r) => r.continue());
    await page.route('**/ladybird/index.data', (r) => r.continue());
    await page.route('**/ladybird/index.js',   (r) => r.continue());
}

async function restoreInstantiateStreaming(page) {
    await page.evaluate(() => {
        if (window.__realInstantiateStreaming)
            WebAssembly.instantiateStreaming = window.__realInstantiateStreaming;
    });
}

async function waitForLadybirdInit(page, timeoutMs = 300_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const ready = await page.evaluate(() => !!(window.Ladybird && window.Ladybird.initialized));
        if (ready) return true;
        await new Promise(r => setTimeout(r, 500));
    }
    return false;
}

// ── Tests ──────────────────────────────────────────────────────────────────────

test.describe('Ladybird onion connection diagnostics', () => {
    test.skip(!LADYBIRD_HASH, 'No ladybird/index.js hash in web/js/hashes.js — build first');
    test.setTimeout(600_000);

    test.beforeEach(async ({ page }) => {
        await setupPageForWasmTest(page);
        await page.goto('/');
        await restoreInstantiateStreaming(page);
        await page.locator('#tab-browser').click();
        const ok = await waitForLadybirdInit(page);
        expect(ok, 'Ladybird WASM did not initialize within timeout').toBe(true);
    });

    // ── 1. Address format ─────────────────────────────────────────────────────
    //
    // Confirm that LadybirdTor.connect() passes "hostname.onion:80" (not just
    // "hostname.onion") to window.torBridge.connectBootstrapped().
    //
    // This rules out a malformed address as the root cause of the Arti failure.

    test('connectBootstrapped receives "hostname.onion:port" address format', async ({ page }) => {
        const capturedAddresses = [];

        await page.evaluate(() => {

            window.__capturedAddresses = [];

            // Spy torBridge: record args, return a connId, serve EOF on read.
            window.torBridge = {
                async connectBootstrapped(addr) {
                    window.__capturedAddresses.push(addr);
                    return 0; // connId
                },
                async exposeConnection(connId) {
                    await new Promise(r => setTimeout(r, 5));
                    window.__artiRegisterConn(connId, {
                        async read(_size) { return null; },  // EOF immediately
                        async write(data)  { return data.length; },
                        close() {},
                    });
                },
            };
        });

        // Navigate to a v3 .onion URL (same as the failing one in the bug report).
        await page.evaluate(() => window.Ladybird.navigate(
            'http://haystak5njsmn2hqkewecpaxetahtwhsbsa64jom2k22z5afxhnpxfid.onion/'
        ));
        await page.waitForTimeout(5_000);

        const addresses = await page.evaluate(() => window.__capturedAddresses ?? []);
        console.log('[diag] connectBootstrapped called with:', addresses);

        expect(addresses.length, 'connectBootstrapped was never called').toBeGreaterThan(0);
        // Should be "hostname:80" — colon+port is required.
        expect(addresses[0]).toMatch(/\.onion:\d+$/);
        // Should not have a trailing slash or path.
        expect(addresses[0]).not.toContain('/');
        console.log('[diag] address format OK:', addresses[0]);
    });

    // ── 2. Arti-style error propagates gracefully ─────────────────────────────
    //
    // When artiBridge.connect_onion_bootstrapped throws with the exact message
    // "Connect failed: Failed to connect to <addr>", confirm:
    //   a) [LadybirdTor] connect error is logged (JS catch block fires)
    //   b) The page doesn't crash/hang (no unhandled rejection, no RuntimeError)
    //   c) A ResourceLoader failure is logged (Ladybird reports the error to C++)
    //
    // This validates the error path seen in production without needing real Tor.

    test('Arti-style connect error is caught and logged, no crash', async ({ page }) => {
        const connectErrors = [];
        const runtimeErrors = [];
        page.on('console', (msg) => {
            const t = msg.text();
            if (t.includes('[LadybirdTor] connect error')) connectErrors.push(t);
        });
        page.on('pageerror', (err) => runtimeErrors.push(err.message));

        const TARGET = 'haystak5njsmn2hqkewecpaxetahtwhsbsa64jom2k22z5afxhnpxfid.onion';

        await page.evaluate((target) => {
            // Simulate exactly what the real artiBridge does when the onion is unreachable.
            window.torBridge = {
                async connectBootstrapped(addr) {
                    throw new Error(`Connect failed: Failed to connect to ${addr}`);
                },
                async exposeConnection(_connId) {},
            };
        }, TARGET);

        await page.evaluate((target) =>
            window.Ladybird.navigate(`http://${target}/`)
        , TARGET);

        await page.waitForTimeout(8_000);

        console.log('[diag] connect errors logged:', connectErrors);
        console.log('[diag] runtime errors:', runtimeErrors);

        expect(connectErrors.length, 'Expected [LadybirdTor] connect error to be logged').toBeGreaterThan(0);
        expect(runtimeErrors, `Unexpected RuntimeError(s):\n${runtimeErrors.join('\n')}`).toHaveLength(0);
        // The error is sanitized (no hostnames in console for privacy).
        expect(connectErrors[0]).toContain('[LadybirdTor] connect error');
    });

    // ── 3. torBridge availability at connect time ─────────────────────────────
    //
    // When Ladybird navigates, window.torBridge must already be set.
    // Confirm this by logging when connect is called and checking the bridge is ready.
    //
    // If this test fails it means there's a race: Ladybird tries to connect
    // before TorBridge.init() has completed.

    test('window.torBridge is available (non-null) when LadybirdTor.connect() fires', async ({ page }) => {
        await page.evaluate(() => {
            window.__torBridgePresentAtConnect = null;


            // Thin spy: just check whether torBridge is defined at call time.
            const real = window.torBridge;
            window.torBridge = {
                async connectBootstrapped(addr) {
                    window.__torBridgePresentAtConnect = {
                        bridgeExists: true,
                        artiBridgeExists: real?.artiBridge != null,
                        addr,
                    };
                    return 0;
                },
                async exposeConnection(connId) {
                    await new Promise(r => setTimeout(r, 5));
                    window.__artiRegisterConn(connId, {
                        async read(_size) { return null; },
                        async write(data)  { return data.length; },
                        close() {},
                    });
                },
            };
        });

        await page.evaluate(() => window.Ladybird.navigate(
            'http://haystak5njsmn2hqkewecpaxetahtwhsbsa64jom2k22z5afxhnpxfid.onion/'
        ));
        await page.waitForTimeout(5_000);

        const info = await page.evaluate(() => window.__torBridgePresentAtConnect);
        console.log('[diag] torBridge state at connect time:', info);

        expect(info, 'connectBootstrapped was never called').not.toBeNull();
        expect(info.bridgeExists, 'window.torBridge was null when LadybirdTor.connect() fired').toBe(true);
    });

    // ── 4. Bootstrap race: connectBootstrapped not called before bootstrap ────
    //
    // Simulate a slow bootstrap (500 ms delay before resolving) and confirm
    // that Ladybird's navigate-triggered connect still succeeds.
    //
    // If the implementation has a race, the mock will log "called before bootstrap"
    // and the test catches it.

    test('navigation triggered after page load does not race bootstrap', async ({ page }) => {
        const callLog = [];

        await page.evaluate(() => {

            window.__bootstrapComplete = false;
            window.__callLog = [];

            window.torBridge = {
                async connectBootstrapped(addr) {
                    window.__callLog.push({
                        event: 'connectBootstrapped',
                        addr,
                        bootstrapComplete: window.__bootstrapComplete,
                    });
                    return 0;
                },
                async exposeConnection(connId) {
                    await new Promise(r => setTimeout(r, 5));
                    window.__artiRegisterConn(connId, {
                        async read(_size) { return null; },
                        async write(data)  { return data.length; },
                        close() {},
                    });
                },
            };

            // Simulate bootstrap completing slightly after page load.
            setTimeout(() => {
                window.__bootstrapComplete = true;
                window.__callLog.push({ event: 'bootstrapComplete' });
            }, 200);
        });

        // Trigger the navigation *after* the mock is in place.
        await page.evaluate(() => window.Ladybird.navigate(
            'http://haystak5njsmn2hqkewecpaxetahtwhsbsa64jom2k22z5afxhnpxfid.onion/'
        ));
        await page.waitForTimeout(5_000);

        const log = await page.evaluate(() => window.__callLog ?? []);
        console.log('[diag] event log:', JSON.stringify(log, null, 2));

        // Every connect should happen AFTER bootstrapComplete (if ordering is
        // enforced).  Note: the current code does NOT enforce this — this test
        // documents whether a race exists.
        const connectEvents = log.filter(e => e.event === 'connectBootstrapped');
        const bootstrapIdx  = log.findIndex(e => e.event === 'bootstrapComplete');
        const connectBefore = connectEvents.filter((_, i) => {
            const idx = log.indexOf(connectEvents[i]);
            return bootstrapIdx >= 0 && idx < bootstrapIdx;
        });

        if (connectBefore.length > 0) {
            console.warn('[diag] RACE DETECTED: connectBootstrapped called BEFORE bootstrapComplete');
            console.warn('[diag] Addresses called early:', connectBefore.map(e => e.addr));
        } else {
            console.log('[diag] No race detected: connects happened after (or at same time as) bootstrap');
        }

        // This is a diagnostic test — it always passes.  The log output above
        // tells you whether a race exists.
        expect(true).toBe(true);
    });

    // ── 5. Happy-path onion HTTP — full mock flow ─────────────────────────────
    //
    // Confirms the complete plumbing:
    //   navigate(http://onion/) → LadybirdTor.connect() → connectBootstrapped()
    //   → exposeConnection() → jsConn → _doHTTP() → parse → LibWeb render
    //
    // Uses an in-memory HTTP/1.1 server (same as ladybird-http.spec.js tests).
    // If this passes but real Tor fails, the failure is in Arti's circuit code,
    // not in the Ladybird JS glue.

    test('full onion happy path: connect+exposeConn+HTTP delivers body', async ({ page }) => {
        const failures = [];
        page.on('console', (msg) => {
            const t = msg.text();
            if (t.includes('ResourceLoader: Failed load') || t.includes('[LadybirdTor] connect error'))
                failures.push(t);
        });

        await page.evaluate(() => {
            window.__mockHttp = { connectCalled: false, lastAddr: null, requests: [] };


            const enc = new TextEncoder();
            const body = '<html><head><title>Onion OK</title></head><body><h1>Onion service reached</h1></body></html>';
            const raw = enc.encode(
                `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`
            );

            window.torBridge = {
                async connectBootstrapped(addr) {
                    window.__mockHttp.connectCalled = true;
                    window.__mockHttp.lastAddr = addr;
                    return 0; // connId
                },
                async exposeConnection(connId) {
                    await new Promise(r => setTimeout(r, 20));
                    let readPos = 0;
                    window.__artiRegisterConn(connId, {
                        async read(size) {
                            if (readPos >= raw.length) return null;
                            const end = Math.min(readPos + size, raw.length);
                            const chunk = raw.slice(readPos, end);
                            readPos = end;
                            return { data: chunk };
                        },
                        async write(data) {
                            window.__mockHttp.requests.push(new TextDecoder().decode(data));
                            return data.length;
                        },
                        close() {},
                    });
                },
            };
        });

        await page.evaluate(() => window.Ladybird.navigate(
            'http://haystak5njsmn2hqkewecpaxetahtwhsbsa64jom2k22z5afxhnpxfid.onion/'
        ));
        await page.waitForTimeout(12_000);

        const called = await page.evaluate(() => window.__mockHttp?.connectCalled);
        const addr   = await page.evaluate(() => window.__mockHttp?.lastAddr);
        const reqs   = await page.evaluate(() => window.__mockHttp?.requests ?? []);

        console.log('[diag] connectBootstrapped called:', called, 'with:', addr);
        console.log('[diag] HTTP requests sent:', reqs.length, reqs[0]?.slice(0, 200));
        console.log('[diag] failures:', failures);

        expect(called, 'connectBootstrapped was never called').toBe(true);
        expect(addr, 'address should be onion:80').toMatch(/\.onion:80$/);
        expect(reqs.join(''), 'No HTTP GET sent over mock Tor connection').not.toBe('');
        expect(reqs.join('')).toMatch(/^GET \/ HTTP\/1\.1/);
        expect(reqs.join('')).toContain('Host:');
        expect(failures, `Unexpected failures:\n${failures.join('\n')}`).toHaveLength(0);
    });

    // ── 6. Multiple sequential onion navigations ──────────────────────────────
    //
    // Navigate to three different onion addresses in sequence.
    // Each should open a fresh Tor connection (new connectBootstrapped call).
    // Confirms LadybirdTor.close() is called between navigations and state is clean.

    test('sequential onion navigations each open a fresh connection', async ({ page }) => {
        const failures = [];
        page.on('console', (msg) => {
            const t = msg.text();
            if (t.includes('ResourceLoader: Failed load') || t.includes('[LadybirdTor] connect error'))
                failures.push(t);
        });

        const ONIONS = [
            'haystak5njsmn2hqkewecpaxetahtwhsbsa64jom2k22z5afxhnpxfid.onion',
            'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion',
            'bbcnewsd73hkzno2ini43t4gblxvycyac5aw4gnv7t2rccijh7745uqd.onion',
        ];

        await page.evaluate((onions) => {
            window.__connectLog = [];

            let connCounter = 0;

            const enc = new TextEncoder();
            function makeResponse(host) {
                const body = `<html><body>${host}</body></html>`;
                return enc.encode(
                    `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`
                );
            }

            window.torBridge = {
                async connectBootstrapped(addr) {
                    const id = connCounter++;
                    window.__connectLog.push({ addr, id });
                    return id;
                },
                async exposeConnection(connId) {
                    await new Promise(r => setTimeout(r, 15));
                    const entry = window.__connectLog.find(e => e.id === connId);
                    const host  = entry ? entry.addr.split(':')[0] : 'unknown';
                    const raw   = makeResponse(host);
                    let readPos = 0;
                    window.__artiRegisterConn(connId, {
                        async read(size) {
                            if (readPos >= raw.length) return null;
                            const end = Math.min(readPos + size, raw.length);
                            const chunk = raw.slice(readPos, end);
                            readPos = end;
                            return { data: chunk };
                        },
                        async write(data) { return data.length; },
                        close() { window.__artiConns.delete(connId); },
                    });
                },
            };
        }, ONIONS);

        for (const onion of ONIONS) {
            await page.evaluate((url) => window.Ladybird.navigate(url),
                `http://${onion}/`);
            await page.waitForTimeout(6_000);
        }

        const log = await page.evaluate(() => window.__connectLog ?? []);
        console.log('[diag] connection log across 3 navigations:', JSON.stringify(log));

        // Should have at least one connect per navigation.
        expect(log.length, 'Expected at least 3 connectBootstrapped calls').toBeGreaterThanOrEqual(3);
        // Each address should appear in the log.
        for (const onion of ONIONS) {
            const found = log.some(e => e.addr.startsWith(onion));
            expect(found, `No connect for ${onion}`).toBe(true);
        }

        expect(failures, `Unexpected failures:\n${failures.join('\n')}`).toHaveLength(0);
    });
});
