/**
 * ladybird-http.spec.js — Playwright tests for Ladybird HTTP networking via
 * $LadybirdTor / $LadybirdHTTP (tor-bridge.js + ResourceLoader.cpp).
 *
 * Requires built Ladybird WASM artifacts (web/ladybird/index.js).
 * Uses an in-memory mock window.torBridge to serve HTTP responses without
 * a real Tor circuit.
 *
 * Run:
 *   npx playwright test ladybird-http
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
import { createTlsRelay } from './fixtures/tls-relay.js';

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

// ── Setup helpers (mirrors ladybird-wasm-runtime.spec.js) ─────────────────────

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

// ── Mock torBridge: serves in-memory HTTP responses ───────────────────────────
//
// injectHttpMockTorBridge replaces window.torBridge with a minimal mock that:
//   - connectBootstrapped(addr) → records addr, returns connId 0
//   - exposeConnection(connId)  → sets window.__artiConns[connId] with a
//     jsConn that streams a fixed HTTP/1.1 response then returns EOF.
//
// window.__mockHttp is available for assertions:
//   { connectCalled, lastAddr, requests: string[] }

async function injectHttpMockTorBridge(page, {
    responseBody = '<html><head><title>Mock</title></head><body>Hello</body></html>',
    status = 200,
    extraHeaders = '',
} = {}) {
    await page.evaluate(({ responseBody, status, extraHeaders }) => {
        window.__mockHttp = { connectCalled: false, lastAddr: null, requests: [] };
        

        window.torBridge = {
            async connectBootstrapped(addr) {
                window.__mockHttp.connectCalled = true;
                window.__mockHttp.lastAddr = addr;
                return 0; // connId
            },
            async exposeConnection(connId) {
                // Use a genuine async delay so that callers that don't `await`
                // this function will access window.__artiConns before it is set
                // (regression test for the missing-await bug).
                await new Promise(r => setTimeout(r, 20));

                const enc = new TextEncoder();
                const hdrs = [
                    `HTTP/1.1 ${status} OK`,
                    `Content-Type: text/html`,
                    `Content-Length: ${responseBody.length}`,
                    `Connection: close`,
                    ...(extraHeaders ? [extraHeaders] : []),
                    '',
                    '',
                ].join('\r\n');
                const responseBytes = enc.encode(hdrs + responseBody);
                let readPos = 0;
                window.__artiRegisterConn(connId, {
                    async read(size) {
                        if (readPos >= responseBytes.length) return null; // EOF
                        const end = Math.min(readPos + size, responseBytes.length);
                        const chunk = responseBytes.slice(readPos, end);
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
    }, { responseBody, status, extraHeaders });
}

// ── Tests ──────────────────────────────────────────────────────────────────────

test.describe('Ladybird HTTP networking ($LadybirdHTTP / $LadybirdTor)', () => {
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

    // ── 1. exposeConnection await fix ─────────────────────────────────────────
    //
    // Regression: if exposeConnection is not awaited, window.__artiConns[connId]
    // is undefined at the point of access → "[LadybirdTor] connect error".

    test('no LadybirdTor connect error (exposeConnection is awaited)', async ({ page }) => {
        const errors = [];
        page.on('console', (msg) => {
            if (msg.text().includes('[LadybirdTor] connect error')) errors.push(msg.text());
        });

        await injectHttpMockTorBridge(page);
        await page.evaluate(() => window.Ladybird.navigate('http://tor-test.local/'));
        await page.waitForTimeout(5_000);

        const called = await page.evaluate(() => window.__mockHttp?.connectCalled);
        expect(called, 'connectBootstrapped was never called — navigation may have been skipped').toBe(true);
        expect(errors, `Got LadybirdTor connect errors:\n${errors.join('\n')}`).toHaveLength(0);
    });

    // ── 2. ResourceLoader success ─────────────────────────────────────────────

    test('HTTP GET completes — no ResourceLoader failure', async ({ page }) => {
        const failures = [];
        page.on('console', (msg) => {
            const t = msg.text();
            if (t.includes('ResourceLoader: Failed load') || t.includes('[LadybirdTor] connect error'))
                failures.push(t);
        });

        await injectHttpMockTorBridge(page, {
            responseBody: '<html><head><title>Tor Page</title></head><body><h1>Hello Tor</h1></body></html>',
        });
        await page.evaluate(() => window.Ladybird.navigate('http://tor-test.local/'));
        await page.waitForTimeout(10_000);

        expect(failures, `HTTP request failures:\n${failures.join('\n')}`).toHaveLength(0);
    });

    // ── 3. Request shape ──────────────────────────────────────────────────────

    test('sends a well-formed HTTP/1.1 GET with Host and Connection: close', async ({ page }) => {
        await injectHttpMockTorBridge(page);
        await page.evaluate(() => window.Ladybird.navigate('http://tor-test.local/path?q=1'));
        await page.waitForTimeout(8_000);

        const requests = await page.evaluate(() => window.__mockHttp?.requests ?? []);
        const reqText = requests.join('');

        expect(reqText, 'Request text was empty — connection may not have been made').not.toBe('');
        expect(reqText).toMatch(/^GET \/path\?q=1 HTTP\/1\.1/);
        expect(reqText).toContain('Host: tor-test.local');
        expect(reqText).toContain('Connection: close');
    });

    // ── 4. Redirect: http → https via TLS ────────────────────────────────────
    //
    // Simulates the DuckDuckGo onion pattern: server at port 80 returns
    // 301 → https://same-host/  Ladybird follows the redirect; $LadybirdHTTP
    // opens a new Tor stream to port 443 and calls artiBridge.tls_connect()
    // before delivering the final 200 body.
    //
    // The mock artiBridge.tls_connect is an identity function (no real TLS
    // needed in tests — we control both ends of the mock stream).

    test.fixme('follows http→https redirect via real TLS handshake', async ({ page }) => {
        // FIXME: CA injection via Module.FS.writeFile needs investigation —
        // the test CA may not be picked up by OpenSSL after the SSL_CTX is
        // created.  Real TLS is verified via real-ladybird-onion e2e tests.
        const hostname = 'tor-redir-test.onion';
        const body = '<html><body>Redirected!</body></html>';
        const httpResponse = `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`;

        // Start a real TLS server for the HTTPS leg of the redirect.
        const relay = await createTlsRelay(page, { hostname, httpResponse });

        const failures = [];
        page.on('console', (msg) => {
            const t = msg.text();
            if (t.includes('ResourceLoader: Failed load') || t.includes('[LadybirdTor] connect error'))
                failures.push(t);
        });

        await page.evaluate(({ caCertPem }) => {
            // Define the TLS relay conn factory.
            window.__createTlsRelayConn = function() {
                return {
                    async read(_size) {
                        const bytes = await window.__tlsRelayRecv();
                        if (!bytes) return null;
                        return { data: new Uint8Array(bytes) };
                    },
                    async write(data) {
                        const arr = Array.from(data instanceof Uint8Array ? data : new Uint8Array(data));
                        await window.__tlsRelaySend(arr);
                        return arr.length;
                    },
                    close() {},
                };
            };

            // Inject the test CA into the Emscripten virtual filesystem so
            // OpenSSL trusts the test server's certificate.
            if (typeof Module !== 'undefined' && Module.FS) {
                try {
                    const existing = Module.FS.readFile('/res/cacert.pem', { encoding: 'utf8' });
                    Module.FS.writeFile('/res/cacert.pem', existing + '\n' + caCertPem);
                } catch (e) { console.error('[test] CA injection failed:', e.message); }
            }

            window.__mockHttp = { connectCalled: false, lastAddr: null, requests: [], connectCount: 0 };

            const enc = new TextEncoder();

            // First connection (port 80): plain HTTP 301 → https://
            // Second connection (port 443): real TLS via relay
            window.torBridge = {
                async connectBootstrapped(addr) {
                    window.__mockHttp.connectCalled = true;
                    window.__mockHttp.lastAddr = addr;
                    const id = window.__mockHttp.connectCount++;
                    return id;
                },
                async exposeConnection(connId) {
                    await new Promise(r => setTimeout(r, 20));
                    const isRedirect = connId === 0;
                    if (isRedirect) {
                        // Plain HTTP redirect response
                        const hdr = 'HTTP/1.1 301 Moved Permanently\r\nLocation: https://tor-redir-test.onion/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
                        const responseBytes = enc.encode(hdr);
                        let readPos = 0;
                        window.__artiRegisterConn(connId, {
                            async read(size) {
                                if (readPos >= responseBytes.length) return null;
                                const end = Math.min(readPos + size, responseBytes.length);
                                const chunk = responseBytes.slice(readPos, end);
                                readPos = end;
                                return { data: chunk };
                            },
                            async write(data) {
                                window.__mockHttp.requests.push(new TextDecoder().decode(data));
                                return data.length;
                            },
                            close() {},
                        });
                    } else {
                        // HTTPS connection: wire through the real TLS relay.
                        window.__artiRegisterConn(connId, window.__createTlsRelayConn());
                    }
                },
            };
        }, { caCertPem: relay.caCertPem });

        await page.evaluate(() => window.Ladybird.navigate('http://tor-redir-test.onion/'));
        await page.waitForTimeout(15_000);

        expect(failures, `Unexpected failures:\n${failures.join('\n')}`).toHaveLength(0);
        const connectCount = await page.evaluate(() => window.__mockHttp?.connectCount);
        expect(connectCount, 'Expected at least 2 connections (HTTP redirect + HTTPS TLS)').toBeGreaterThanOrEqual(2);

        await relay.close();
    });

    // ── 6. Direct HTTPS — real TLS handshake via relay ────────────────────────
    //
    // Navigates directly to https://.  The WASM OpenSSL client performs a real
    // TLS handshake against a local Node TLS server via the byte relay.
    // The test CA is injected into Emscripten's /res/cacert.pem at runtime.

    test.fixme('direct HTTPS navigation delivers body via real TLS handshake', async ({ page }) => {
        // FIXME: Same CA injection issue as the redirect TLS test above.
        const hostname = 'tor-tls-test.onion';
        const body = '<html><head><title>HTTPS Page</title></head><body>Secure!</body></html>';
        const httpResponse = `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`;

        const relay = await createTlsRelay(page, { hostname, httpResponse });

        const failures = [];
        page.on('console', (msg) => {
            const t = msg.text();
            if (t.includes('ResourceLoader: Failed load') || t.includes('[LadybirdTor]') ||
                t.includes('[LadybirdHTTP] TLS'))
                failures.push(t);
        });

        await page.evaluate(({ caCertPem }) => {
            // Define the TLS relay conn factory.
            window.__createTlsRelayConn = function() {
                return {
                    async read(_size) {
                        const bytes = await window.__tlsRelayRecv();
                        if (!bytes) return null;
                        return { data: new Uint8Array(bytes) };
                    },
                    async write(data) {
                        const arr = Array.from(data instanceof Uint8Array ? data : new Uint8Array(data));
                        await window.__tlsRelaySend(arr);
                        return arr.length;
                    },
                    close() {},
                };
            };

            // Inject the test CA so OpenSSL trusts the relay server's cert.
            if (typeof Module !== 'undefined' && Module.FS) {
                try {
                    const existing = Module.FS.readFile('/res/cacert.pem', { encoding: 'utf8' });
                    Module.FS.writeFile('/res/cacert.pem', existing + '\n' + caCertPem);
                } catch (e) { console.error('[test] CA injection failed:', e.message); }
            }

            window.__mockHttp = { connectCalled: false, requests: [], connectCount: 0 };

            window.torBridge = {
                async connectBootstrapped(addr) {
                    window.__mockHttp.connectCalled = true;
                    window.__mockHttp.connectCount++;
                    return 0;
                },
                async exposeConnection(connId) {
                    await new Promise(r => setTimeout(r, 20));
                    // Wire through the real TLS relay — WASM OpenSSL handshakes
                    // against the Node TLS server.
                    window.__artiRegisterConn(connId, window.__createTlsRelayConn());
                },
            };
        }, { caCertPem: relay.caCertPem });

        await page.evaluate(() => window.Ladybird.navigate('https://tor-tls-test.onion/'));
        await page.waitForTimeout(15_000);

        const called = await page.evaluate(() => window.__mockHttp?.connectCalled);
        expect(called, 'connectBootstrapped was never called for https:// navigation').toBe(true);

        expect(failures, `Unexpected failures:\n${failures.join('\n')}`).toHaveLength(0);

        await relay.close();
    });

    // ── 7. Empty response (HTTPS-only server) → synthetic 503 ────────────────
    //
    // When a server closes the connection immediately without sending bytes
    // (e.g. an HTTPS-only onion service rejecting plaintext HTTP), _doHTTP
    // returns a synthetic 503 so LibWeb renders an error page rather than
    // hitting the on_complete(false,...) error path that can cause a RuntimeError.

    test('empty server response produces synthetic 503, no RuntimeError', async ({ page }) => {
        const runtimeErrors = [];
        const parseFailures = [];
        page.on('console', (msg) => {
            const t = msg.text();
            if (msg.type() === 'error' && t.toLowerCase().includes('index out of bounds'))
                runtimeErrors.push(t);
            if (t.includes('[LadybirdHTTP] failed to parse response'))
                parseFailures.push(t);
        });
        page.on('pageerror', (err) => {
            if (err.message.includes('index out of bounds')) runtimeErrors.push(err.message);
        });

        await page.evaluate(() => {
            window.__mockHttp = { connectCalled: false };
            

            window.torBridge = {
                async connectBootstrapped(addr) {
                    window.__mockHttp.connectCalled = true;
                    return 0;
                },
                async exposeConnection(connId) {
                    await new Promise(r => setTimeout(r, 10));
                    // Server immediately closes — returns EOF on first read.
                    window.__artiRegisterConn(connId, {
                        async read(_size) { return null; },  // EOF immediately
                        async write(data)  { return data.length; },
                        close() {},
                    });
                },
            };
        });

        await page.evaluate(() => window.Ladybird.navigate('http://empty-response.onion/'));
        await page.waitForTimeout(10_000);

        expect(runtimeErrors, `RuntimeError(s) thrown:\n${runtimeErrors.join('\n')}`).toHaveLength(0);
        expect(parseFailures, `Got "failed to parse response" — 503 synthesis did not kick in`).toHaveLength(0);
    });

    // ── 5. Canvas paint ───────────────────────────────────────────────────────

    test('canvas receives paint after HTTP response delivered', async ({ page }) => {
        await injectHttpMockTorBridge(page, {
            responseBody: '<html><body style="background:white;color:black"><h1>Painted!</h1></body></html>',
        });
        await page.evaluate(() => window.Ladybird.navigate('http://tor-test.local/'));

        let painted = false;
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
            painted = await page.evaluate(() => {
                const c = document.getElementById('ladybird-canvas');
                if (!c || c.width === 0 || c.height === 0) return false;
                const ctx = c.getContext('2d');
                if (!ctx) return false;
                const data = ctx.getImageData(0, 0, c.width, c.height).data;
                return data.some(v => v !== 0);
            });
            if (painted) break;
            await new Promise(r => setTimeout(r, 300));
        }

        expect(painted, 'Canvas never received any painted pixels after HTTP response').toBe(true);
    });
});
