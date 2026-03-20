/**
 * snowflake-arti.spec.js — Snowflake→Arti JS bridge integration tests.
 *
 * Tests the Option-A wire-up: window.__sfConns[sfCapID] is passed as a jsConn
 * to TorBridge.connectToOnionViaJsConn(), which forwards it unchanged to Arti's
 * connect_onion().
 *
 * Uses mocked Arti and a pre-populated window.__sfConns — no real Snowflake dial.
 * Connection-lifecycle tests (store/close/activeConnections) are covered by the
 * vitest unit tests in tor-bridge.test.js and are omitted here.
 */
import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        // Stub Go runtime
        window.Go = class {
            get importObject() { return { env: {} }; }
            run() {}
        };

        // Simulate a connected Snowflake cap published by the Go kernel.
        const mockSfConn = {
            read:  async (size)  => new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF].slice(0, size)),
            write: async (data)  => data.length,
            close: async ()      => {},
        };
        window.__sfConns = { sf1: mockSfConn };

        // Instrumented Arti mock — records what connect_onion receives.
        let capturedJsConn = null;
        let capturedAddress = null;

        window.arti = {
            ArtiBridge: class {
                constructor() {}
                connect_onion = async (jsConn, address) => {
                    capturedJsConn   = jsConn;
                    capturedAddress  = address;
                    return 99;
                };
                read  = async (_id, _size) => new Uint8Array([1]);
                write = async (_id, data)  => data.length;
                close = async (_id)        => {};
            },
        };

        window.__testCaptures = {
            get jsConn()   { return capturedJsConn;  },
            get address()  { return capturedAddress; },
        };

        document.dispatchEvent(new Event('arti-ready'));
        window.torterm = undefined;
    });

    await page.route('**/*.wasm', async (route) => {
        const minimal = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
        await route.fulfill({ status: 200, contentType: 'application/wasm', body: Buffer.from(minimal) });
    });
});

/** Wait for TorBridge to auto-initialize after arti-ready. */
async function waitForTorBridge(page) {
    await page.waitForFunction(
        () => window.torBridge?.artiBridge != null,
        { timeout: 5_000 },
    );
}

test('TorBridge auto-initializes when arti-ready fires', async ({ page }) => {
    await page.goto('/');
    const initialized = await page.evaluate(() =>
        new Promise(resolve => {
            if (window.torBridge?.artiBridge) { resolve(true); return; }
            document.addEventListener('torbridge-ready',
                () => resolve(window.torBridge?.artiBridge != null),
                { once: true });
            setTimeout(() => resolve(false), 5_000);
        })
    );
    expect(initialized).toBe(true);
});

test('window.__sfConns is pre-populated with the mock conn', async ({ page }) => {
    await page.goto('/');
    const has = await page.evaluate(() => typeof window.__sfConns?.sf1 === 'object');
    expect(has).toBe(true);
});

test('connectToOnionViaJsConn passes jsConn reference unchanged to Arti', async ({ page }) => {
    await page.goto('/');
    await waitForTorBridge(page);

    const result = await page.evaluate(async () => {
        const jsConn = window.__sfConns?.sf1;
        if (!jsConn) return { error: 'no sf1 in __sfConns' };
        const id = await window.torBridge.connectToOnionViaJsConn(jsConn, 'test.onion:22');
        return {
            id,
            capturedAddress:          window.__testCaptures?.address,
            capturedConnIsSameObject: window.__testCaptures?.jsConn === jsConn,
        };
    });

    expect(result.error).toBeUndefined();
    expect(result.id).toBe(99);
    expect(result.capturedAddress).toBe('test.onion:22');
    expect(result.capturedConnIsSameObject).toBe(true);
});

test('connectToOnionViaJsConn throws when Arti not initialized', async ({ page }) => {
    await page.goto('/');
    const errMsg = await page.evaluate(async () => {
        const b = new window.TorBridge();
        try {
            await b.connectToOnionViaJsConn({}, 'test.onion:22');
            return null;
        } catch (e) {
            return e.message;
        }
    });
    expect(errMsg).toContain('Arti bridge not initialized');
});

test('connectToOnionViaJsConn propagates errors from Arti', async ({ page }) => {
    await page.goto('/');
    await waitForTorBridge(page);

    const errMsg = await page.evaluate(async () => {
        window.torBridge.artiBridge.connect_onion = async () => {
            throw new Error('Tor circuit failed');
        };
        try {
            await window.torBridge.connectToOnionViaJsConn({}, 'fail.onion:22');
            return null;
        } catch (e) {
            return e.message;
        }
    });
    expect(errMsg).toBe('Tor circuit failed');
});

test('jsConn.read is called by Arti during connect_onion', async ({ page }) => {
    await page.goto('/');
    await waitForTorBridge(page);

    const result = await page.evaluate(async () => {
        let readCalled = false;
        const jsConn = {
            read:  async (size) => { readCalled = true; return new Uint8Array([0x01, 0x02]); },
            write: async (data) => data.length,
            close: async ()     => {},
        };
        window.torBridge.artiBridge.connect_onion = async (conn, _addr) => {
            await conn.read(2); // simulate Arti calling read
            return 77;
        };
        const id = await window.torBridge.connectToOnionViaJsConn(jsConn, 'test.onion:22');
        return { id, readCalled };
    });

    expect(result.id).toBe(77);
    expect(result.readCalled).toBe(true);
});
