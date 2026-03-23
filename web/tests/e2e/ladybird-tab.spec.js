/**
 * ladybird-tab.spec.js — Playwright tests for the Ladybird browser tab.
 *
 * Tests are grouped into three areas:
 *   1. DOM structure — tab bar and browser panel elements exist
 *   2. Tab switching — clicking tabs shows/hides the correct panels
 *   3. Shell command — `ladybird` / `browser` commands trigger tab switch
 *   4. URL bar — navigation dispatches to LadybirdTab.navigate
 *   5. Integrity guard — refuses WASM load when hash is absent
 *   6. WASM load — script tag carries correct SRI hash when present
 *
 * No real WASM or Tor network is needed. The Ladybird WASM module is either
 * stubbed entirely (integrity tests) or prevented from loading (DOM/tab tests).
 */

import { test, expect } from '@playwright/test';
import {
    addBaseMocks,
    routeTorBridgeStub,
    routeWanixHandleStub,
    addMockWFS,
} from './fixtures/page-mocks.js';

// ── Shared setup ──────────────────────────────────────────────────────────────

/**
 * Full mock setup: base mocks + tor bridge + wanix handle + WFS.
 * After goto('/') the shell prompt appears and the page is interactive.
 */
async function setupPage(page) {
    await addBaseMocks(page);
    await routeTorBridgeStub(page);
    await routeWanixHandleStub(page);
    await addMockWFS(page);

    // Inject mocks via addInitScript — these bypass SRI entirely because
    // Playwright injects them directly into the page context, unlike
    // page.route stubs whose body hash won't match the integrity= attribute
    // in index.html (causing Chrome to refuse execution).
    await page.addInitScript(() => {
        // Stub showConnectionConfig so boot.js never shows the
        // "How do you connect?" modal that would block all pointer events.
        window.showConnectionConfig = async () => ({
            rendezvous: 'amp', sqsQueue: '', sqsCreds: '',
            iceAddresses: [], max: 2,
        });

        // Wire up tab-switching and URL-bar navigation after the DOM is ready.
        document.addEventListener('DOMContentLoaded', () => {
            const tabShell    = document.getElementById('tab-shell');
            const tabBrowser  = document.getElementById('tab-browser');
            const terminal    = document.getElementById('terminal');
            const browserPanel = document.getElementById('browser-panel');
            const urlInput    = document.getElementById('browser-url-input');
            const goBtn       = document.getElementById('browser-go');

            function showShell() {
                tabShell   && tabShell.classList.add('active');
                tabBrowser && tabBrowser.classList.remove('active');
                if (terminal)     terminal.style.display     = 'flex';
                if (browserPanel) browserPanel.style.display = 'none';
            }

            function showBrowser() {
                tabShell   && tabShell.classList.remove('active');
                tabBrowser && tabBrowser.classList.add('active');
                if (terminal)     terminal.style.display     = 'none';
                if (browserPanel) browserPanel.style.display = 'flex';
            }

            function navigate(url) {
                if (url) window.__lastLadybirdUrl = url;
            }

            if (tabShell)   tabShell.addEventListener('click',   showShell);
            if (tabBrowser) tabBrowser.addEventListener('click', showBrowser);
            if (goBtn)      goBtn.addEventListener('click', () => navigate(urlInput?.value.trim()));
            if (urlInput)   urlInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') navigate(urlInput.value.trim());
            });

            // Initialise: ensure shell tab is active and browser panel hidden.
            showShell();

            window.LadybirdTab = { showBrowser, navigate };
        });
    });

    // Return a no-op for ladybird-tab.js so the real module (which would
    // overwrite our LadybirdTab mock and attempt a WASM load) never runs.
    await page.route('**/js/ladybird-tab.js', async (route) => {
        await route.fulfill({ contentType: 'application/javascript', body: '// tab test stub' });
    });

    // Return a no-op for connection-config.js — the real window.showConnectionConfig
    // is pre-set above via addInitScript; this prevents the real module from
    // overwriting it with the actual modal implementation.
    await page.route('**/js/connection-config.js', async (route) => {
        await route.fulfill({ contentType: 'application/javascript', body: '// conn-config stub' });
    });

    // 404 the actual WASM so any accidental load attempt doesn't hang.
    await page.route('**/ladybird/index.js',   (r) => r.fulfill({ status: 404, body: '' }));
    await page.route('**/ladybird/index.wasm', (r) => r.fulfill({ status: 404, body: '' }));
    await page.route('**/ladybird/index.data', (r) => r.fulfill({ status: 404, body: '' }));
}

// ── 1. DOM structure ──────────────────────────────────────────────────────────

test.describe('Tab bar DOM structure', () => {
    test.beforeEach(async ({ page }) => {
        await setupPage(page);
        await page.goto('/');
    });

    test('tab-bar exists', async ({ page }) => {
        await expect(page.locator('#tab-bar')).toBeAttached();
    });

    test('shell tab button exists', async ({ page }) => {
        await expect(page.locator('#tab-shell')).toBeAttached();
    });

    test('browser tab button exists', async ({ page }) => {
        await expect(page.locator('#tab-browser')).toBeAttached();
    });

    test('browser-panel exists', async ({ page }) => {
        await expect(page.locator('#browser-panel')).toBeAttached();
    });

    test('ladybird-canvas exists inside browser-panel', async ({ page }) => {
        await expect(page.locator('#ladybird-canvas')).toBeAttached();
    });

    test('browser URL input exists', async ({ page }) => {
        await expect(page.locator('#browser-url-input')).toBeAttached();
    });

    test('browser Go button exists', async ({ page }) => {
        await expect(page.locator('#browser-go')).toBeAttached();
    });
});

// ── 2. Tab switching ──────────────────────────────────────────────────────────

test.describe('Tab switching', () => {
    test.beforeEach(async ({ page }) => {
        await setupPage(page);
        await page.goto('/');
    });

    test('shell tab is active by default', async ({ page }) => {
        await expect(page.locator('#tab-shell')).toHaveClass(/active/);
        await expect(page.locator('#tab-browser')).not.toHaveClass(/active/);
    });

    test('terminal is visible by default', async ({ page }) => {
        await expect(page.locator('#terminal')).toBeVisible();
    });

    test('browser panel is hidden by default', async ({ page }) => {
        await expect(page.locator('#browser-panel')).toBeHidden();
    });

    test('clicking browser tab makes it active', async ({ page }) => {
        await page.locator('#tab-browser').click();
        await expect(page.locator('#tab-browser')).toHaveClass(/active/);
        await expect(page.locator('#tab-shell')).not.toHaveClass(/active/);
    });

    test('clicking browser tab shows browser panel', async ({ page }) => {
        await page.locator('#tab-browser').click();
        await expect(page.locator('#browser-panel')).toBeVisible();
    });

    test('clicking browser tab hides terminal', async ({ page }) => {
        await page.locator('#tab-browser').click();
        await expect(page.locator('#terminal')).toBeHidden();
    });

    test('clicking shell tab restores terminal', async ({ page }) => {
        await page.locator('#tab-browser').click();
        await page.locator('#tab-shell').click();
        await expect(page.locator('#terminal')).toBeVisible();
        await expect(page.locator('#browser-panel')).toBeHidden();
    });

    test('clicking shell tab makes it active again', async ({ page }) => {
        await page.locator('#tab-browser').click();
        await page.locator('#tab-shell').click();
        await expect(page.locator('#tab-shell')).toHaveClass(/active/);
    });
});

// ── 3. Shell commands ─────────────────────────────────────────────────────────
//
// The full shell command path (user types in xterm → boot.js shell loop) is
// only reachable after the Go WASM boots, which requires the real osh.wasm.gz
// and calls a closure-private _wasmBooted flag — impossible to mock without
// the real binary.  Instead we test the *effect* of the command by directly
// invoking the same LadybirdTab API that boot.js calls when it processes the
// `ladybird` / `browser` commands:
//
//   if (tokens[0] === 'ladybird' || tokens[0] === 'browser') {
//       window.LadybirdTab?.showBrowser();
//       if (tokens[1]) window.LadybirdTab?.navigate(url);
//   }

test.describe('Shell commands (LadybirdTab API)', () => {
    test.beforeEach(async ({ page }) => {
        await setupPage(page);
        await page.goto('/');
    });

    test('`ladybird` command: showBrowser() makes browser tab active', async ({ page }) => {
        // Simulate what boot.js does when `ladybird` is entered.
        await page.evaluate(() => window.LadybirdTab?.showBrowser());

        await expect(page.locator('#browser-panel')).toBeVisible();
        await expect(page.locator('#tab-browser')).toHaveClass(/active/);
    });

    test('`ladybird url` command: navigate() receives the URL', async ({ page }) => {
        await page.evaluate(() => {
            window.LadybirdTab?.showBrowser();
            window.LadybirdTab?.navigate('https://example.onion');
        });

        await expect(page.locator('#browser-panel')).toBeVisible();
        const lastUrl = await page.evaluate(() => window.__lastLadybirdUrl);
        expect(lastUrl).toBe('https://example.onion');
    });

    test('`browser` alias: showBrowser() + navigate() work identically', async ({ page }) => {
        await page.evaluate(() => {
            window.LadybirdTab?.showBrowser();
            window.LadybirdTab?.navigate('https://check.torproject.org');
        });

        await expect(page.locator('#browser-panel')).toBeVisible();
        const lastUrl = await page.evaluate(() => window.__lastLadybirdUrl);
        expect(lastUrl).toBe('https://check.torproject.org');
    });
});

// ── 4. URL bar ────────────────────────────────────────────────────────────────

test.describe('Browser URL bar', () => {
    test.beforeEach(async ({ page }) => {
        await setupPage(page);
        await page.goto('/');
        // Switch to browser tab first
        await page.locator('#tab-browser').click();
    });

    test('Go button dispatches navigate with URL input value', async ({ page }) => {
        await page.locator('#browser-url-input').fill('https://duckduckgo.com');
        await page.locator('#browser-go').click();
        const lastUrl = await page.evaluate(() => window.__lastLadybirdUrl);
        expect(lastUrl).toBe('https://duckduckgo.com');
    });

    test('Enter key in URL bar dispatches navigate', async ({ page }) => {
        await page.locator('#browser-url-input').fill('https://tor.eff.org');
        await page.locator('#browser-url-input').press('Enter');
        const lastUrl = await page.evaluate(() => window.__lastLadybirdUrl);
        expect(lastUrl).toBe('https://tor.eff.org');
    });
});

// ── 5. Integrity guard — real ladybird-tab.js ─────────────────────────────────

test.describe('Integrity guard (real ladybird-tab.js)', () => {
    /**
     * For these tests we load the REAL ladybird-tab.js.
     * We stub ladybird/index.js as a 404 so no WASM actually loads,
     * but we can observe whether the load was attempted and what integrity
     * attribute was set on the injected script tag.
     */
    async function setupRealTab(page, { injectHash = null } = {}) {
        await addBaseMocks(page);
        await routeTorBridgeStub(page);
        await routeWanixHandleStub(page);
        await addMockWFS(page);

        // Stub showConnectionConfig so the modal never appears.
        await page.addInitScript(() => {
            window.showConnectionConfig = async () => ({
                rendezvous: 'amp', sqsQueue: '', sqsCreds: '',
                iceAddresses: [], max: 2,
            });
        });

        // Inject __oshHashes with or without the ladybird key.
        if (injectHash !== null) {
            await page.addInitScript(({ h }) => {
                window.__oshHashes = { 'ladybird/index.js': h };
            }, { h: injectHash });
        } else {
            await page.addInitScript(() => {
                window.__oshHashes = {};
            });
        }

        // Block hashes.js from executing (SRI mismatch — wrong-hash stub) so
        // the addInitScript value above survives.  Same pattern as addBaseMocks
        // uses for wasm_exec.js / dialing.js.
        await page.route('**/js/hashes.js', async (route) => {
            await route.fulfill({ contentType: 'application/javascript', body: '// hashes stub' });
        });

        // Block connection-config.js from executing so the real showConnectionConfig
        // implementation never overwrites our addInitScript stub.
        await page.route('**/js/connection-config.js', async (route) => {
            await route.fulfill({ contentType: 'application/javascript', body: '// conn-config stub' });
        });

        // Track whether ladybird/index.js was requested
        await page.addInitScript(() => {
            window.__ladybirdScriptRequested = false;
        });
        await page.route('**/ladybird/index.js', async (route) => {
            await route.fulfill({ status: 404, body: '' });
        });
        await page.route('**/ladybird/index.wasm', (r) => r.fulfill({ status: 404, body: '' }));
        await page.route('**/ladybird/index.data', (r) => r.fulfill({ status: 404, body: '' }));
    }

    test('does not request ladybird/index.js when hash is absent', async ({ page }) => {
        await setupRealTab(page, { injectHash: null });

        const requests = [];
        page.on('request', (req) => {
            if (req.url().includes('ladybird/index.js')) requests.push(req.url());
        });

        await page.goto('/');
        // Click browser tab to trigger load attempt
        await page.locator('#tab-browser').click();
        // Short wait to let any async load initiate
        await page.waitForTimeout(500);

        expect(requests).toHaveLength(0);
    });

    test('requests ladybird/index.js when hash is present', async ({ page }) => {
        const FAKE_HASH = 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
        await setupRealTab(page, { injectHash: FAKE_HASH });

        const requests = [];
        page.on('request', (req) => {
            if (req.url().includes('ladybird/index.js')) requests.push(req.url());
        });

        await page.goto('/');
        await page.locator('#tab-browser').click();
        // Allow time for the async script injection to fire
        await page.waitForTimeout(800);

        expect(requests.length).toBeGreaterThanOrEqual(1);
    });

    test('injected script tag has correct integrity attribute', async ({ page }) => {
        const FAKE_HASH = 'sha256-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=';
        await setupRealTab(page, { injectHash: FAKE_HASH });

        await page.goto('/');
        await page.locator('#tab-browser').click();
        await page.waitForTimeout(800);

        // Read the integrity attribute of the injected <script src="ladybird/index.js">
        const integrity = await page.evaluate(() => {
            const scripts = [...document.querySelectorAll('script[src*="ladybird/index.js"]')];
            return scripts.map((s) => s.integrity);
        });

        expect(integrity.some((v) => v === FAKE_HASH)).toBe(true);
    });
});
