/**
 * Quick diagnostic test to see which [wasm_step] logs appear before the freeze.
 * Run with: npx playwright test ladybird-diag --reporter=list
 */
import { test, expect } from '@playwright/test';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { addBaseMocks, routeTorBridgeStub, routeWanixHandleStub, addMockWFS } from './fixtures/page-mocks.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HASHES_PATH = resolve(__dirname, '../../js/hashes.js');
const content = readFileSync(HASHES_PATH, 'utf8');
const hashMatch = content.match(/"ladybird\/index\.js"\s*:\s*"([^"]+)"/);
const LADYBIRD_HASH = hashMatch ? hashMatch[1] : null;

test.describe('Ladybird WASM diagnostic', () => {
    test.skip(!LADYBIRD_HASH, 'No hash');
    test.setTimeout(120_000);

    test('wasm-step logs before freeze', async ({ page }) => {
        const logs = [];
        // Print every console message immediately to stdout
        page.on('console', msg => {
            const text = msg.text();
            process.stdout.write('[console.' + msg.type() + '] ' + text.substring(0, 400) + '\n');
            logs.push(text);
        });
        page.on('pageerror', err => process.stdout.write('[pageerror] ' + err.message + '\n'));

        // Standard mocks
        await page.addInitScript(() => { window.__realInstantiateStreaming = WebAssembly.instantiateStreaming; });
        await addBaseMocks(page);
        await routeTorBridgeStub(page);
        await routeWanixHandleStub(page);
        await addMockWFS(page);

        await page.route('**/js/hashes.js', r => r.fulfill({ contentType: 'application/javascript', body: '// stub' }));
        await page.addInitScript((h) => {
            window.__oshHashes = { 'osh.wasm.gz': 'sha256-bypass', 'arti-pkg/arti_bridge_bg.wasm.gz': 'sha256-bypass', 'ladybird/index.js': h };
        }, LADYBIRD_HASH);
        await page.route('**/js/connection-config.js', r => r.fulfill({ contentType: 'application/javascript', body: '// stub' }));
        await page.addInitScript(() => { window.showConnectionConfig = async () => ({ rendezvous: 'amp', sqsQueue: '', sqsCreds: '', iceAddresses: [], max: 2 }); });
        await page.route('**/js/wasm-loader.js', r => r.fulfill({ contentType: 'application/javascript',
            body: 'self.onmessage = async e => { const m = await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0])); try{self.postMessage({module:m},[m]);}catch(_){self.postMessage({module:m});} };' }));

        // Let real Ladybird files through
        await page.route('**/ladybird/index.wasm', r => r.continue());
        await page.route('**/ladybird/index.data', r => r.continue());
        await page.route('**/ladybird/index.js',   r => r.continue());

        await page.goto('/');
        await page.evaluate(() => { if (window.__realInstantiateStreaming) WebAssembly.instantiateStreaming = window.__realInstantiateStreaming; });

        process.stdout.write('[diag] Clicking browser tab...\n');
        await page.locator('#tab-browser').click();
        process.stdout.write('[diag] Tab clicked. Waiting 90s for WASM logs...\n');

        // Just wait 90s for logs to flow in - no evaluate() to avoid hanging
        await new Promise(r => setTimeout(r, 90_000));

        process.stdout.write('[diag] Done. Total logs captured: ' + logs.length + '\n');
        process.stdout.write('[diag] All tagged logs:\n');
        logs.filter(l => l.includes('wasm_step') || l.includes('wasm_init') || l.includes('realm_init') || l.includes('wasm_app')).forEach(l =>
            process.stdout.write('  ' + l + '\n'));
        process.stdout.write('[diag] All non-empty logs:\n');
        logs.filter(l => l.trim().length > 0).forEach(l =>
            process.stdout.write('  [LOG] ' + l.substring(0, 300) + '\n'));
        
        // Test always passes - we just want the logs
        expect(true).toBe(true);
    });
});
