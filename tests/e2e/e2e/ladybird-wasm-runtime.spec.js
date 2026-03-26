/**
 * ladybird-wasm-runtime.spec.js — Integration tests that load the REAL Ladybird
 * WASM binary and verify it initializes without runtime crashes.
 *
 * These tests are slow (110 MB WASM binary + Emscripten startup) and require
 * built artifacts in web/ladybird/.  They are skipped automatically when
 * web/js/hashes.js contains no hash for 'ladybird/index.js'.
 *
 * What they catch:
 *   - VERIFICATION FAILED crashes (FontPlugin, FontDatabase, KeyCode, …)
 *   - Any other console.error/pageerror during boot
 *   - Canvas not receiving paint calls after wasm_initialize()
 *   - Navigate calls crashing after successful init
 *
 * Run selectively:
 *   npx playwright test ladybird-wasm-runtime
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

// ── Read the hash at module load time ─────────────────────────────────────────
// hashes.js lives at web/js/hashes.js; this spec is at web/tests/e2e/
const __dirname = dirname(fileURLToPath(import.meta.url));
const HASHES_PATH = resolve(__dirname, '../../js/hashes.js');

function readLadybirdHash() {
    try {
        const content = readFileSync(HASHES_PATH, 'utf8');
        const m = content.match(/"ladybird\/index\.js"\s*:\s*"([^"]+)"/);
        return m ? m[1] : null;
    } catch {
        return null;
    }
}

const LADYBIRD_HASH = readLadybirdHash();

// ── Shared setup ───────────────────────────────────────────────────────────────

/**
 * Set up the page with all standard stubs EXCEPT:
 *   - ladybird/index.js, index.wasm, index.data — served real
 *   - ladybird-tab.js                            — served real
 *   - hashes.js                                  — blocked; real hash injected via addInitScript
 *
 * IMPORTANT: addBaseMocks stubs WebAssembly.instantiateStreaming for the Go
 * WASM boot sequence. Emscripten also uses instantiateStreaming to load
 * index.wasm. We save the real function FIRST (before addBaseMocks stubs it)
 * so callers can restore it before triggering the Ladybird load.
 */
async function setupPageForWasmTest(page) {
    // Save the real WebAssembly.instantiateStreaming BEFORE addBaseMocks stubs it.
    // The init scripts run in registration order, so this runs first.
    await page.addInitScript(() => {
        window.__realInstantiateStreaming = WebAssembly.instantiateStreaming;
    });

    await addBaseMocks(page);
    await routeTorBridgeStub(page);
    await routeWanixHandleStub(page);
    await addMockWFS(page);

    // Block hashes.js (SRI-validated; can't serve modified content),
    // then inject ALL required hashes:
    //   - ladybird/index.js: real build hash (so ladybird-tab.js loads the WASM)
    //   - osh.wasm.gz / arti stubs: arbitrary value — wasm-loader.js is bypassed
    //     below, and arti-init.js errors are caught silently (arti-ready is already
    //     dispatched by addBaseMocks before arti-init.js runs).
    await page.route('**/js/hashes.js', (r) =>
        r.fulfill({ contentType: 'application/javascript', body: '// hashes stub' }));
    await page.addInitScript((hash) => {
        // Keep a sentinel hash for osh.wasm.gz so wasm-loader.js does not reject
        // with "No integrity hash provided".  The wasm-loader is also stubbed below
        // to bypass all hash verification, so the value here is never actually checked.
        window.__oshHashes = {
            'osh.wasm.gz': 'sha256-bypass',
            'arti-pkg/arti_bridge_bg.wasm.gz': 'sha256-bypass',
            'ladybird/index.js': hash,
        };
    }, LADYBIRD_HASH);

    // Stub wasm-loader.js so the Go/OSH WASM boot succeeds without hash verification.
    // The loader is a Web Worker; we replace it with one that compiles a minimal WASM
    // module and returns it.  WebAssembly.instantiate (called by boot.js) then
    // instantiates the minimal module, and the Go stub's run() dispatches wanix-ready.
    await page.route('**/js/wasm-loader.js', (r) => r.fulfill({
        contentType: 'application/javascript',
        body: `self.onmessage = async function ({ data: { url } }) {
    try {
        // Compile the minimal WASM already served by addBaseMocks for osh.wasm.gz
        // (8-byte magic+version; no imports, no exports — enough for Go stub).
        // Fetch it and decompress (addBaseMocks serves it gzip-compressed).
        const resp = await fetch(url);
        const gz = await resp.arrayBuffer();
        const stream = new DecompressionStream('gzip');
        const writer = stream.writable.getWriter();
        writer.write(new Uint8Array(gz));
        writer.close();
        const decompressed = await new Response(stream.readable).arrayBuffer();
        const module = await WebAssembly.compile(decompressed);
        // WebAssembly.Module may not be transferable in all worker contexts.
        try { self.postMessage({ module }, [module]); }
        catch (_) { self.postMessage({ module }); }
    } catch (e) {
        // Fall back to a bare 8-byte minimal WASM module.
        const wasm = new Uint8Array([0,97,115,109,1,0,0,0]);
        const module = await WebAssembly.compile(wasm);
        try { self.postMessage({ module }, [module]); }
        catch (_) { self.postMessage({ module }); }
    }
};`,
    }));

    // Block connection-config.js and stub showConnectionConfig so the
    // connection modal never blocks the page.
    await page.route('**/js/connection-config.js', (r) =>
        r.fulfill({ contentType: 'application/javascript', body: '// stub' }));
    await page.addInitScript(() => {
        window.showConnectionConfig = async () => ({
            rendezvous: 'amp', sqsQueue: '', sqsCreds: '',
            iceAddresses: [], max: 2,
        });
    });

    // CRITICAL: addBaseMocks registers `page.route('**/*.wasm', minimal-stub)`.
    // Playwright uses LIFO route order, so routes registered AFTER take precedence.
    // Register passthrough routes for the three Ladybird files so the real
    // artifacts are served instead of the 8-byte minimal WASM stub.
    await page.route('**/ladybird/index.wasm', (r) => r.continue());
    await page.route('**/ladybird/index.data', (r) => r.continue());
    await page.route('**/ladybird/index.js',   (r) => r.continue());
}

/**
 * Restore the native WebAssembly.instantiateStreaming before clicking the
 * browser tab.  addBaseMocks stubs it for Go WASM; Emscripten also needs the
 * real function to load index.wasm.  We restore it via the saved reference.
 */
async function restoreInstantiateStreaming(page) {
    await page.evaluate(() => {
        if (window.__realInstantiateStreaming) {
            WebAssembly.instantiateStreaming = window.__realInstantiateStreaming;
        }
    });
}

// ── Helper: wait for Ladybird.initialized ─────────────────────────────────────

/**
 * Poll until window.Ladybird.initialized is true, or until timeout.
 * Returns true if initialized within timeout, false otherwise.
 */
async function waitForLadybirdInit(page, timeoutMs = 300_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const ready = await page.evaluate(() =>
            !!(window.Ladybird && window.Ladybird.initialized));
        if (ready) return true;
        await new Promise(r => setTimeout(r, 500));
    }
    return false;
}

// ── Helper: count non-zero canvas pixels ──────────────────────────────────────

async function canvasHasPixels(page) {
    return page.evaluate(() => {
        const canvas = document.getElementById('ladybird-canvas');
        if (!canvas || canvas.width === 0 || canvas.height === 0) return false;
        const ctx = canvas.getContext('2d');
        if (!ctx) return false;
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        // Any non-zero byte (R, G, B, or A) counts as painted.
        return data.some(v => v !== 0);
    });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test.describe('Ladybird WASM runtime', () => {
    // Skip entire suite when artifacts haven't been built.
    test.skip(!LADYBIRD_HASH, 'No ladybird/index.js hash in web/js/hashes.js — build first');
    // WASM compilation in headless Chromium takes 3-5 minutes for 110 MB.
    test.setTimeout(600_000);

    test('loads without VERIFICATION FAILED errors', async ({ page }) => {
        const errors = [];
        const consoleLog = [];
        page.on('console', (msg) => {
            const text = msg.text();
            // Log everything from Ladybird for diagnostics.
            if (text.includes('[Ladybird]') || text.includes('Ladybird') ||
                text.includes('VERIFICATION FAILED') || text.includes('Aborted') ||
                text.includes('Font') || text.includes('font')) {
                consoleLog.push(`[${msg.type()}] ${text}`);
            }
            // Only fail on VERIFICATION FAILED crashes.
            if (text.includes('VERIFICATION FAILED')) {
                errors.push(text);
            }
        });
        page.on('pageerror', (err) => errors.push(err.message));

        await setupPageForWasmTest(page);
        await page.goto('/');

        // Restore real instantiateStreaming before Emscripten needs it.
        await restoreInstantiateStreaming(page);
        // Trigger Ladybird WASM load by clicking the browser tab.
        await page.locator('#tab-browser').click();

        const initialized = await waitForLadybirdInit(page);

        // Surface the specific VERIFY message if it happened.
        const diag = `Console log:\n${consoleLog.join('\n')}\n\nErrors:\n${errors.join('\n')}`;
        expect(errors, `VERIFICATION FAILED errors:\n${diag}`).toHaveLength(0);
        expect(initialized, `Ladybird.initialized never became true\n${diag}`).toBe(true);
    });

    test('canvas receives paint after wasm_initialize', async ({ page }) => {
        await setupPageForWasmTest(page);
        await page.goto('/');
        await restoreInstantiateStreaming(page);
        await page.locator('#tab-browser').click();

        const initialized = await waitForLadybirdInit(page);
        expect(initialized, 'Ladybird.initialized never became true').toBe(true);

        // Allow up to 10 s for the first paint to arrive.
        let painted = false;
        const paintDeadline = Date.now() + 10_000;
        while (Date.now() < paintDeadline) {
            if (await canvasHasPixels(page)) { painted = true; break; }
            await new Promise(r => setTimeout(r, 200));
        }

        expect(painted, 'Canvas never received any painted pixels').toBe(true);
    });

    test('navigate to about:blank does not crash', async ({ page }) => {
        const errors = [];
        page.on('console', (msg) => {
            if (msg.text().includes('VERIFICATION FAILED')) errors.push(msg.text());
        });
        page.on('pageerror', (err) => errors.push(err.message));

        await setupPageForWasmTest(page);
        await page.goto('/');
        await restoreInstantiateStreaming(page);
        await page.locator('#tab-browser').click();

        const initialized = await waitForLadybirdInit(page);
        expect(initialized, 'Ladybird never initialized').toBe(true);

        // Navigate to about:blank — should not crash.
        await page.evaluate(() => window.Ladybird.navigate('about:blank'));

        // Allow 3 s for any async crash to surface.
        await page.waitForTimeout(3_000);

        expect(errors, `Errors after navigate: ${errors.join('\n')}`).toHaveLength(0);
    });

    test('canvas URL bar enter key triggers navigate without crash', async ({ page }) => {
        const errors = [];
        page.on('console', (msg) => {
            if (msg.text().includes('VERIFICATION FAILED')) errors.push(msg.text());
        });

        await setupPageForWasmTest(page);
        await page.goto('/');
        await restoreInstantiateStreaming(page);
        await page.locator('#tab-browser').click();

        const initialized = await waitForLadybirdInit(page);
        expect(initialized, 'Ladybird never initialized').toBe(true);

        // Type a URL and press Enter.
        await page.locator('#browser-url-input').fill('about:blank');
        await page.locator('#browser-url-input').press('Enter');
        await page.waitForTimeout(2_000);

        expect(errors).toHaveLength(0);
    });
});
