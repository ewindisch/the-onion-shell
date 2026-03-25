/**
 * page-mocks.js — Shared Playwright mock helpers.
 *
 * All helpers accept a Playwright `page` object and either:
 *   - Call page.addInitScript() to inject mocks before any page scripts run, OR
 *   - Call page.route() to intercept network requests.
 *
 * Import and compose these in beforeEach blocks.
 */
import { gzipSync } from 'zlib';

// Minimal valid WASM module (magic + version only).
const MINIMAL_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
// Gzip-compressed minimal WASM for osh.wasm.gz interception.
const MINIMAL_WASM_GZ = gzipSync(MINIMAL_WASM);

// ─── Base mocks (required by all non-real-Tor tests) ─────────────────────────

/**
 * Inject the minimum set of mocks to let the page load without real WASM or Tor:
 *   - disclaimer cookie (skip the modal)
 *   - window.__oshCaps = { ok: true }
 *   - OshDialingModal stub
 *   - Arti WASM stub + dispatch arti-ready
 *   - Go runtime stub (Go.run triggers wanix-ready)
 *   - WebAssembly.instantiateStreaming stub
 */
export async function addBaseMocks(page) {
    await page.addInitScript(() => {
        // Skip disclaimer
        document.cookie = 'osh-accepted=1; SameSite=Strict; max-age=31536000';

        // Stub globalThis.fs — wasm_exec.js normally provides this as part of
        // the Go JS bridge, but that script has an SRI integrity hash in index.html
        // so our route stub (different content) is silently blocked by the browser.
        // boot.js calls globalThis.fs.writeSync.bind(globalThis.fs) before go.run(),
        // so we set it here before any page scripts execute.
        if (!globalThis.fs) {
            globalThis.fs = {
                constants: { O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_TRUNC: 512, O_APPEND: 1024, O_EXCL: 128 },
                writeSync: (fd, buf) => buf.length,
                read: (fd, buffer, offset, length, position, callback) => callback(null, 0, buffer),
                open: (path, flags, mode, callback) => callback(null, -1),
                close: (fd, callback) => callback(null),
                write: (fd, buf, offset, length, position, callback) => callback(null, length, buf),
            };
        }

        // Capability check passes
        window.__oshCaps = { ok: true };

        // Stub dialing modal — boot.js calls new OshDialingModal().show() etc.
        window.OshDialingModal = class {
            show() {}
            hide() {}
            step(_name) {}
            progress(_f, _m) {}
            async complete() {}
            error(_m) {}
            dismiss() {}
        };

        // Stub Arti WASM
        window.arti = {
            ArtiBridge: class {
                constructor() {}
                async connect_onion(_jsConn, _addr) { return 99; }
                async read(_connId, _size) { return new Uint8Array([1, 2, 3]); }
                async write(_connId, data) { return data.length; }
                async close(_connId) {}
            },
        };
        document.dispatchEvent(new Event('arti-ready'));

        // Stub Go runtime — boot.js calls new Go(), go.run(instance)
        // run() must trigger wanix-ready and install createPort on the wanix instance.
        window.Go = class {
            get importObject() { return { env: {} }; }
            async run(_instance) {
                const inst = window.__wanix?.pending?.[0];
                if (inst) {
                    inst.createPort = () => {
                        const mc = new MessageChannel();
                        return mc.port1;
                    };
                }
                window.__wanixReady = true;
                document.dispatchEvent(new Event('wanix-ready'));
            }
        };

        // Stub WebAssembly.instantiateStreaming so loadWasm() doesn't fail.
        WebAssembly.instantiateStreaming = async () => ({
            instance: { exports: {} },
            module: null,
        });
    });

    // Intercept Go WASM binary (gzip-compressed)
    await page.route('**/osh.wasm.gz', async (route) => {
        await route.fulfill({
            status: 200,
            contentType: 'application/gzip',
            body: MINIMAL_WASM_GZ,
        });
    });

    // Intercept any raw .wasm fetches (e.g. arti_bridge_bg.wasm.gz fallback)
    await page.route('**/*.wasm', async (route) => {
        await route.fulfill({
            status: 200,
            contentType: 'application/wasm',
            body: MINIMAL_WASM,
        });
    });

    // Intercept sw-register.js — the real script registers the service worker
    // which triggers a controllerchange event and calls window.location.reload().
    // This reload causes a second navigation where the SW serves cached real
    // scripts (bypassing page.route intercepts), overriding addInitScript stubs.
    // Returning an empty stub prevents the SW registration entirely.
    await page.route('**/js/sw-register.js', async (route) => {
        await route.fulfill({
            contentType: 'application/javascript',
            body: '// sw-register stub',
        });
    });

    // Intercept wasm_exec.js — the real file overwrites window.Go with the
    // full Go WASM runtime.  Returning an empty stub keeps the addInitScript
    // window.Go mock intact so go.run() dispatches wanix-ready without crashing.
    // globalThis.fs is now set in the addInitScript block above (SRI on the real
    // wasm_exec.js would block this route stub's content anyway).
    await page.route('**/wasm_exec.js', async (route) => {
        await route.fulfill({
            contentType: 'application/javascript',
            body: '// wasm_exec stub',
        });
    });

    // Intercept dialing.js — the real DialingModal.complete() waits for a CSS
    // animationend event that may never fire in headless Chromium. The
    // addInitScript stub resolves complete() immediately.
    await page.route('**/js/dialing.js', async (route) => {
        await route.fulfill({
            contentType: 'application/javascript',
            body: '// dialing stub',
        });
    });
}

// ─── TorBridge stub ──────────────────────────────────────────────────────────

/**
 * Route tor-bridge.js to a minimal stub that:
 *   - Exposes window.TorBridge (full class with all methods boot.js calls)
 *   - Auto-inits when window.arti is already available
 *   - startBootstrap immediately calls the callback with 100% progress
 *   - connectBootstrapped returns a fake connId (42)
 */
export async function routeTorBridgeStub(page) {
    // The registry IIFE must run before any page scripts (including the SRI-checked
    // tor-bridge.js) to ensure __artiRegisterConn is available.  addInitScript runs
    // before page scripts, bypassing SRI integrity checks on the script tag.
    await page.addInitScript(() => {
        const _store = new Map();
        Object.defineProperty(window, '__artiRegisterConn', {
            value: Object.freeze(function(connId, connObj) {
                const id = typeof connId === 'number' ? connId : Number(connId);
                if (!isNaN(id)) _store.set(id, Object.freeze(connObj));
            }),
            writable: false, configurable: false, enumerable: false,
        });
        const proxy = new Proxy({}, {
            get(_t, prop) {
                if (typeof prop !== 'string') return undefined;
                if (prop === 'get') return (id) => _store.get(Number(id));
                if (prop === 'delete') return (id) => _store.delete(Number(id));
                if (prop === 'has') return (id) => _store.has(Number(id));
                if (prop === '') return undefined;
                const n = Number(prop); if (!isNaN(n)) return _store.get(n);
                return undefined;
            },
            set(_t, prop, value) {
                if (typeof prop !== 'string') return false;
                const n = Number(prop);
                if (!isNaN(n) && n >= 0) { _store.set(n, Object.freeze(value)); return true; }
                return false;
            },
            deleteProperty(_t, prop) {
                if (typeof prop !== 'string') return true;
                const n = Number(prop); if (!isNaN(n)) return _store.delete(n);
                return true;
            },
            has(_t, prop) {
                if (typeof prop !== 'string') return false;
                const n = Number(prop); if (!isNaN(n)) return _store.has(n);
                return false;
            },
            ownKeys() { return []; },
            getOwnPropertyDescriptor() { return undefined; },
        });
        Object.defineProperty(window, '__artiConns', {
            value: proxy, writable: false, configurable: false, enumerable: false,
        });
    });

    await page.route('**/js/tor-bridge.js', async (route) => {
        await route.fulfill({
            contentType: 'application/javascript',
            body: TOR_BRIDGE_STUB,
        });
    });
}

const TOR_BRIDGE_STUB = `
// NOTE: The hardened __artiConns / __artiRegisterConn registry is installed
// by page.addInitScript in routeTorBridgeStub() — it runs before page scripts,
// bypassing SRI integrity checks on the tor-bridge.js script tag.
// Do NOT duplicate the registry IIFE here (TypeError from configurable:false).

(function () {
    'use strict';

    class TorBridge {
        constructor() {
            this.artiBridge    = null;
            this.snowflakeConn = null;
            this.torConnections = new Map();
        }
        async init(arti) {
            if (!arti) throw new Error('Arti WASM module not loaded');
            this.artiBridge = new arti.ArtiBridge();
        }
        getStatus() {
            return {
                initialized:       !!this.artiBridge,
                snowflakeConnected: !!this.snowflakeConn,
                activeConnections:  this.torConnections.size,
            };
        }
        async startBootstrap(sfCapID, cb) {
            await new Promise(r => setTimeout(r, 0));
            cb({ frac: 1.0, msg: 'Connected' });
        }
        async connectBootstrapped(_addr) { return 42; }
        async exposeConnection(_connId) {}
        async getCircuitInfo() { return { exit: 'mock-exit.tor' }; }
        setConnected() {}
        async newCircuit() {}
        createJsConnectionWrapper(conn) {
            return {
                read(size) {
                    const r = conn.read(size);
                    if (r.error) throw new Error(r.error);
                    if (r.eof)   throw new Error('Connection closed (EOF)');
                    return r.data;
                },
                write(data) {
                    const r = conn.write(data);
                    if (r.error) throw new Error(r.error);
                    return r.written;
                },
                close() {
                    const r = conn.close();
                    if (r.error) throw new Error(r.error);
                },
            };
        }
        async connectToOnion(onionAddress) {
            if (!this.snowflakeConn)
                throw new Error('Snowflake connection not established');
            const w  = this.createJsConnectionWrapper(this.snowflakeConn);
            const id = await this.artiBridge.connect_onion(w, onionAddress);
            this.torConnections.set(id, { onionAddress });
            return id;
        }
        async connectToOnionViaJsConn(jsConn, onionAddress) {
            if (!this.artiBridge)
                throw new Error('Arti bridge not initialized');
            const id = await this.artiBridge.connect_onion(jsConn, onionAddress);
            this.torConnections.set(id, { onionAddress });
            return id;
        }
        async read(connId, size) {
            if (!this.artiBridge) throw new Error('Arti bridge not initialized');
            return this.artiBridge.read(connId, size);
        }
        async write(connId, data) {
            if (!this.artiBridge) throw new Error('Arti bridge not initialized');
            return this.artiBridge.write(connId, data);
        }
        async close(connId) {
            if (!this.artiBridge) throw new Error('Arti bridge not initialized');
            this.torConnections.delete(connId);
            return this.artiBridge.close(connId);
        }
    }

    window.TorBridge  = TorBridge;
    window.torBridge  = new TorBridge();

    function tryInit() {
        if (window.arti && !window.torBridge.artiBridge) {
            window.torBridge.init(window.arti).then(() => {
                document.dispatchEvent(new Event('torbridge-ready'));
            });
        }
    }
    if (window.arti) { tryInit(); }
    else { document.addEventListener('arti-ready', tryInit, { once: true }); }
})();
`;

// ─── WanixHandle stub ─────────────────────────────────────────────────────────

/**
 * Route wanix-handle.bundle.js so that `new WanixHandle(port)` returns
 * window.__wfs (the pre-configured mock VFS set by addMockWFS).
 *
 * boot.js does:
 *   const { WanixHandle } = await import('.../wanix-handle.bundle.js');
 *   window.__wfs = new WanixHandle(port);
 * Returning window.__wfs from the constructor is valid in JS.
 */
export async function routeWanixHandleStub(page) {
    await page.route('**/js/wanix-handle.bundle.js', async (route) => {
        await route.fulfill({
            contentType: 'application/javascript',
            body: 'export class WanixHandle { constructor(_p) { return window.__wfs; } }',
        });
    });
}

// ─── Mock WFS with SSH cap state machine ─────────────────────────────────────

/**
 * Inject a mock window.__wfs that drives the full boot + SSH cap state machine.
 *
 * Snowflake caps (cap/N where N=1):
 *   - 'dial' write → state transitions to 'connected' after 30 ms
 *
 * SSH caps (cap/N where N>=2):
 *   - 'connect-arti ...' write → state transitions to 'verifying_hostkey' after 50 ms,
 *     and cap.hostkey is set from window.__mockHostkeyFile
 *   - 'accept\n' write to hostkey_ctl → state transitions to 'connected' after 30 ms,
 *     then 'disconnected' after 1500 ms (ends the session naturally)
 *   - 'reject\n' write to hostkey_ctl → state transitions to 'error: rejected' after 30 ms
 *
 * The hostkey file must be set via window.__mockHostkeyFile before SSH connects.
 * Format: "hostname=x\ntype=ed25519\nmd5=\nsha256=FINGERPRINT\n"
 *
 * Also sets window.__sfConns so dialSnowflake can find the connection object.
 *
 * @param {object} opts
 * @param {string} opts.hostKeyFile - Content for cap/N/hostkey (Go wire format).
 */
export async function addMockWFS(page, { hostKeyFile = '' } = {}) {
    await page.addInitScript(({ hostKeyFile }) => {
        window.__mockHostkeyFile = hostKeyFile;
        window.__sfConns = {
            sf1: {
                read:  (_size) => ({ data: new Uint8Array([1]) }),
                write: (data)  => ({ written: data.length }),
                close: ()      => ({}),
            },
        };

        // Self-contained SSH cap state machine.
        const caps = {};
        let counter = 0;

        window.__wfs = {
            async readText(path) {
                // Allocate a new cap
                if (path === 'cap/new/snowflake') {
                    counter++;
                    caps[counter] = { type: 'snowflake', state: 'idle' };
                    return String(counter);
                }
                if (path === 'cap/new/ssh') {
                    counter++;
                    caps[counter] = { type: 'ssh', state: 'connecting' };
                    return String(counter);
                }

                const m = path.match(/^cap\/(\d+)\/(.+)$/);
                if (!m) return '';
                const [, n, field] = m;
                const cap = caps[n];
                if (!cap) return 'error: unknown cap';

                if (field === 'id')      return `sf${n}`;
                if (field === 'status')  return cap.state;
                if (field === 'hostkey') return cap.hostkey || '';
                return '';
            },

            async writeFile(path, data) {
                const text = new TextDecoder().decode(data);
                const m = path.match(/^cap\/(\d+)\/(.+)$/);
                if (!m) return;
                const [, n, field] = m;
                const cap = caps[n];
                if (!cap) return;

                if (field === 'ctl') {
                    if (cap.type === 'snowflake' && text.startsWith('dial')) {
                        setTimeout(() => { cap.state = 'connected'; }, 30);
                    }
                    if (cap.type === 'ssh' && text.startsWith('connect-arti')) {
                        setTimeout(() => {
                            cap.hostkey = window.__mockHostkeyFile ||
                                'hostname=testhost\ntype=ed25519\nmd5=\nsha256=MOCKHOSTKEY\n';
                            cap.state = 'verifying_hostkey';
                        }, 50);
                    }
                }
                if (field === 'hostkey_ctl') {
                    if (text.trim() === 'accept') {
                        setTimeout(() => { cap.state = 'connected'; }, 30);
                        setTimeout(() => { cap.state = 'disconnected'; }, 1500);
                    } else {
                        setTimeout(() => { cap.state = 'error: rejected'; }, 30);
                    }
                }
                // user, host, pty writes — accepted silently
            },

            async openReadable(path) {
                if (path.endsWith('/pty')) {
                    // Emit a short banner so runSSHSession has output to display.
                    return new ReadableStream({
                        start(controller) {
                            setTimeout(() => {
                                controller.enqueue(
                                    new TextEncoder().encode('\r\nWelcome to mock SSH\r\n')
                                );
                            }, 100);
                            // Do not close — let the status-poll loop end the session.
                        },
                    });
                }
                return new ReadableStream({ start(c) { c.close(); } });
            },
        };
    }, { hostKeyFile });
}

// ─── Terminal helpers ────────────────────────────────────────────────────────

/**
 * Return all visible xterm.js terminal lines (normal + alternate buffer).
 */
export async function termLines(page) {
    return page.evaluate(() => {
        const term = window.term;
        if (!term) return [];
        const out = [];
        const normal = term.buffer.normal;
        for (let i = 0; i < normal.length; i++) {
            out.push(normal.getLine(i)?.translateToString() ?? '');
        }
        if (term.buffer.active !== term.buffer.normal) {
            const alt = term.buffer.active;
            for (let i = 0; i < alt.length; i++) {
                out.push(alt.getLine(i)?.translateToString() ?? '');
            }
        }
        return out;
    });
}

/**
 * Poll every 300 ms until any terminal line contains `text`, or timeout.
 * Returns true if found, false if timed out.
 */
export async function waitForTermText(page, text, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const lines = await termLines(page);
        if (lines.some(l => l.includes(text))) return true;
        await new Promise(r => setTimeout(r, 300));
    }
    return false;
}

/**
 * Wait for the shell prompt ('$') to appear in the terminal.
 * This indicates the full boot sequence (Snowflake + Tor bootstrap) completed.
 */
export async function waitForShellPrompt(page, timeoutMs = 15_000) {
    return waitForTermText(page, '$', timeoutMs);
}
