const { chromium } = require('@playwright/test');
const http = require('http');
const fs = require('fs');
const path = require('path');

const WEB_ROOT = '/home/birdetta/tor/wanix-tor/web';
const hashContent = fs.readFileSync(path.join(WEB_ROOT, 'js/hashes.js'), 'utf8');
const hashMatch = hashContent.match(/"ladybird\/index\.js"\s*:\s*"([^"]+)"/);
const LADYBIRD_HASH = hashMatch ? hashMatch[1] : null;

const server = http.createServer((req, res) => {
    const fp = path.join(WEB_ROOT, req.url.split('?')[0]);
    try {
        const data = fs.readFileSync(fp);
        const ext = path.extname(fp);
        const types = {'.js':'application/javascript','.wasm':'application/wasm','.html':'text/html','.css':'text/css','.gz':'application/gzip','.png':'image/png'};
        res.writeHead(200, {'Content-Type': types[ext]||'application/octet-stream'});
        res.end(data);
    } catch(e) { res.writeHead(404); res.end(e.message); }
});

let browser;
// Hard kill after 90 seconds
const killTimer = setTimeout(async () => {
    console.log('\n[TIMEOUT] 90s elapsed, killing browser');
    if (browser) await browser.close().catch(()=>{});
    server.close();
    process.exit(0);
}, 90000);

server.listen(9093, async () => {
    console.log('[diag] server on 9093, hash=' + LADYBIRD_HASH);
    browser = await chromium.launch({ headless: true, args: ['--disable-web-security', '--no-sandbox'] });
    const page = await browser.newPage();

    // Real-time log output - no buffering
    page.on('console', msg => {
        const text = msg.text();
        process.stdout.write('[' + msg.type() + '] ' + text.substring(0, 400) + '\n');
    });
    page.on('pageerror', err => process.stdout.write('[pageerror] ' + err.message.substring(0, 400) + '\n'));
    page.on('crash', () => { process.stdout.write('[CRASH]\n'); process.exit(1); });

    // Setup mocks
    await page.addInitScript(() => { window.__realInstantiateStreaming = WebAssembly.instantiateStreaming; });
    await page.addInitScript((h) => {
        window.__oshHashes = { 'osh.wasm.gz': 'sha256-bypass', 'arti-pkg/arti_bridge_bg.wasm.gz': 'sha256-bypass', 'ladybird/index.js': h };
    }, LADYBIRD_HASH);
    await page.route('**/js/hashes.js', r => r.fulfill({ contentType: 'application/javascript', body: '// stub' }));
    await page.route('**/js/wasm-loader.js', r => r.fulfill({ contentType: 'application/javascript',
        body: 'self.onmessage = async e => { const m = await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0])); try{self.postMessage({module:m},[m]);}catch(_){self.postMessage({module:m});} };' }));
    await page.route('**/js/connection-config.js', r => r.fulfill({ contentType: 'application/javascript', body: '// stub' }));
    await page.addInitScript(() => {
        window.showConnectionConfig = async () => ({ rendezvous: 'amp', sqsQueue: '', sqsCreds: '', iceAddresses: [], max: 2 });
        window.torBridge = {
            connectBootstrapped: async (addr) => { console.log('[mock] connectBootstrapped ' + addr); return 'mock-1'; },
            exposeConnection: (c) => { console.log('[mock] exposeConnection ' + c); return { read: async()=>null, write: async()=>{}, close: ()=>{} }; }
        };
    });

    console.log('[diag] loading page...');
    await page.goto('http://localhost:9093/index.html', { timeout: 30000 });
    await page.evaluate(() => { if (window.__realInstantiateStreaming) WebAssembly.instantiateStreaming = window.__realInstantiateStreaming; });

    console.log('[diag] clicking browser tab...');
    await page.locator('#tab-browser').click({ timeout: 10000 });
    console.log('[diag] tab clicked, waiting for WASM logs (90s total)...');
    // Just wait - logs come in real-time, no evaluate() needed
});
