/**
 * tor-bridge.spec.js — TorBridge tests running against the real production
 * code in-browser via Playwright.
 *
 * Replaces the vitest unit tests (tor-bridge.test.js) which tested a separate
 * module extract that could diverge from the actual tor-bridge.js.
 */
import { test, expect } from '@playwright/test';
import { addBaseMocks, routeWanixHandleStub } from './fixtures/page-mocks.js';

async function setupPage(page) {
    await addBaseMocks(page);
    await routeWanixHandleStub(page);

    // Inject mock Arti before tor-bridge.js auto-inits.
    await page.addInitScript(() => {
        window.arti = {
            ArtiBridge: class {
                constructor() {}
                async connect_onion(_jsConn, _address) { return 42; }
                async read(_connId, _size) { return new Uint8Array([1, 2, 3]); }
                async write(_connId, data) { return data.length; }
                async close(_connId) {}
            },
        };

        window.__mockSfConn = {
            read:  (_size) => Promise.resolve({ data: new Uint8Array([1, 2, 3]) }),
            write: (data)  => Promise.resolve({ written: data.length }),
            close: ()      => Promise.resolve({}),
        };
    });
}

test.describe('TorBridge (in-browser)', () => {
    test.beforeEach(async ({ page }) => {
        await setupPage(page);
        await page.goto('/');
        await page.waitForFunction(() => window.torBridge?.artiBridge != null, { timeout: 10_000 });
    });

    test('auto-initializes from window.arti', async ({ page }) => {
        const initialized = await page.evaluate(() => window.torBridge.getStatus().initialized);
        expect(initialized).toBe(true);
    });

    test('getStatus() initial state', async ({ page }) => {
        const status = await page.evaluate(() => window.torBridge.getStatus());
        expect(status.initialized).toBe(true);
        expect(status.snowflakeConnected).toBe(false);
        expect(status.activeConnections).toBe(0);
    });

    test('getStatus() reflects snowflakeConnected', async ({ page }) => {
        const connected = await page.evaluate(() => {
            window.torBridge.snowflakeConn = window.__mockSfConn;
            return window.torBridge.getStatus().snowflakeConnected;
        });
        expect(connected).toBe(true);
    });

    test('connectToOnion() throws without snowflakeConn', async ({ page }) => {
        const err = await page.evaluate(async () => {
            try {
                await window.torBridge.connectToOnion('test.onion:22');
                return null;
            } catch (e) { return e.message; }
        });
        expect(err).toContain('Snowflake');
    });

    test('connectToOnion() returns connection ID', async ({ page }) => {
        const id = await page.evaluate(async () => {
            window.torBridge.snowflakeConn = window.__mockSfConn;
            return await window.torBridge.connectToOnion('test.onion:22');
        });
        expect(typeof id).toBe('number');
    });

    test('getStatus() counts active connections', async ({ page }) => {
        const count = await page.evaluate(async () => {
            window.torBridge.snowflakeConn = window.__mockSfConn;
            await window.torBridge.connectToOnion('test.onion:80');
            return window.torBridge.getStatus().activeConnections;
        });
        expect(count).toBe(1);
    });

    test('close() decrements active connections', async ({ page }) => {
        const count = await page.evaluate(async () => {
            window.torBridge.snowflakeConn = window.__mockSfConn;
            const id = await window.torBridge.connectToOnion('test.onion:80');
            await window.torBridge.close(id);
            return window.torBridge.getStatus().activeConnections;
        });
        expect(count).toBe(0);
    });

    test('read() delegates to artiBridge', async ({ page }) => {
        const data = await page.evaluate(async () => {
            return Array.from(await window.torBridge.read(1, 128));
        });
        expect(data).toEqual([1, 2, 3]);
    });

    test('write() delegates to artiBridge', async ({ page }) => {
        const written = await page.evaluate(async () => {
            return await window.torBridge.write(1, new Uint8Array([10, 20, 30]));
        });
        expect(written).toBe(3);
    });

    test('exposeConnection() populates __artiConns', async ({ page }) => {
        const accessible = await page.evaluate(async () => {
            window.torBridge.snowflakeConn = window.__mockSfConn;
            const id = await window.torBridge.connectToOnion('test.onion:22');
            await window.torBridge.exposeConnection(id);
            return window.__artiConns && window.__artiConns[String(id)] !== undefined;
        });
        expect(accessible).toBe(true);
    });

    test('getCircuitInfo() returns bridge info', async ({ page }) => {
        const info = await page.evaluate(async () => {
            window.torBridge.snowflakeConn = window.__mockSfConn;
            return await window.torBridge.getCircuitInfo();
        });
        expect(info).toHaveProperty('bridge');
    });
});
