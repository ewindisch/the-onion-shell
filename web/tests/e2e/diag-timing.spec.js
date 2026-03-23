/**
 * Diagnostic test: measures JS thread responsiveness during Ladybird WASM loading.
 */

import { test, expect } from '@playwright/test';
import { readFileSync, appendFileSync } from 'fs';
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
const LOG_FILE = '/tmp/diag-log.txt';

function readLadybirdHash() {
    try {
        const content = readFileSync(HASHES_PATH, 'utf8');
        const m = content.match(/"ladybird\/index\.js"\s*:\s*"([^"]+)"/);
        return m ? m[1] : null;
    } catch { return null; }
}
const LADYBIRD_HASH = readLadybirdHash();

function log(msg) {
    const line = `${msg}\n`;
    process.stdout.write(line);
    appendFileSync(LOG_FILE, line);
}

test('Timing diagnostic', async ({ page }) => {
    test.setTimeout(120_000);
    test.skip(!LADYBIRD_HASH, 'No hash - LADYBIRD_HASH is null');

    // Clear log file
    appendFileSync(LOG_FILE, `\n\n=== NEW RUN ${new Date().toISOString()} ===\n`);

    const t0 = Date.now();
    const ts = () => `t=${((Date.now() - t0) / 1000).toFixed(1)}s`;

    page.on('console', (msg) => {
        const text = msg.text();
        if (text.includes('[rust_int]') || text.includes('[wasm') || text.includes('[Ladybird]') ||
            text.includes('VERIFICATION') || text.includes('Aborted')) {
            log(`${ts()} [${msg.type()}] ${text.slice(0, 200)}`);
        }
    });
    page.on('pageerror', (e) => log(`${ts()} [pageerror] ${e.message.slice(0, 200)}`));

    await page.addInitScript(() => {
        window.__realInstantiateStreaming = WebAssembly.instantiateStreaming;
    });
    await addBaseMocks(page);
    await routeTorBridgeStub(page);
    await routeWanixHandleStub(page);
    await addMockWFS(page);
    await page.route('**/js/hashes.js', (r) =>
        r.fulfill({ contentType: 'application/javascript', body: '// stub' }));
    await page.addInitScript((hash) => {
        window.__oshHashes = {
            'osh.wasm.gz': 'sha256-bypass',
            'arti-pkg/arti_bridge_bg.wasm.gz': 'sha256-bypass',
            'ladybird/index.js': hash,
        };
    }, LADYBIRD_HASH);
    await page.route('**/js/wasm-loader.js', (r) => r.fulfill({
        contentType: 'application/javascript',
        body: `self.onmessage = async function({ data: { url } }) {
    try {
        const resp = await fetch(url); const gz = await resp.arrayBuffer();
        const s = new DecompressionStream('gzip'); const w = s.writable.getWriter();
        w.write(new Uint8Array(gz)); w.close();
        const buf = await new Response(s.readable).arrayBuffer();
        const m = await WebAssembly.compile(buf);
        try { self.postMessage({ module: m }, [m]); } catch(_) { self.postMessage({ module: m }); }
    } catch(e) {
        const m = await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0]));
        self.postMessage({ module: m });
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

    log(`${ts()} starting goto`);
    await page.goto('/');
    log(`${ts()} goto done`);

    await page.evaluate(() => {
        if (window.__realInstantiateStreaming)
            WebAssembly.instantiateStreaming = window.__realInstantiateStreaming;
    });
    log(`${ts()} restored instantiateStreaming`);

    await page.locator('#tab-browser').click();
    log(`${ts()} clicked tab`);

    // Ping every 10s using Promise.race with timeout
    for (let i = 0; i < 10; i++) {
        log(`${ts()} starting ping ${i}`);
        const pingStart = Date.now();

        let pingResult = 'PENDING';
        const evalPromise = page.evaluate(() => ({
            initialized: !!(window.Ladybird && window.Ladybird.initialized),
        })).then(v => { pingResult = v; return v; }).catch(e => { pingResult = `ERR:${e.message}`; return pingResult; });

        // Wait up to 30s
        await new Promise(resolve => setTimeout(resolve, 30000));
        const elapsed = Date.now() - pingStart;

        if (pingResult === 'PENDING') {
            log(`${ts()} ping ${i}: HANGING (${elapsed}ms elapsed)`);
        } else {
            log(`${ts()} ping ${i}: ${JSON.stringify(pingResult)} (${elapsed}ms)`);
            if (pingResult && pingResult.initialized) break;
        }
    }

    log(`${ts()} test done`);
    expect(true).toBe(true);
});
