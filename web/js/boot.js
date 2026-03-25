/**
 * Osh Boot Script
 *
 * Boot sequence:
 *  1. Load xterm.js terminal
 *  2. Wait for Arti WASM (arti-ready)
 *  3. Wait for TorBridge init (torbridge-ready)
 *  4. Load Wanix WASM kernel
 *  5. Connect WanixHandle to VFS
 *  6. Dial Snowflake
 *  7. Bootstrap Tor with progress updates → status widget
 *  8. Start interactive shell ($ prompt)
 *     - "ssh [-l user] user@host" → SSH over Tor
 *     - other commands → "command not found"
 */

(function () {
    'use strict';

    const CONFIG = { wasm: './osh.wasm.gz', debug: localStorage.getItem('osh-debug') === '1' };

    // C3: Closure-private boot flag — cannot be pre-seeded by a content script.
    // Set to true only when Go WASM calls _wasmReady() from inside the WASM boundary.
    // assertSponsorPresent() checks this instead of window.__wanixReady.
    let _wasmBooted = false;
    let dialing = null;   // OshDialingModal instance — persistent for the session

    /** Shorthand — falls back to key if i18n not yet loaded. */
    function t(key, params) {
        return window.i18n ? window.i18n.t(key, params) : key;
    }

    // ── Security event relay ──────────────────────────────────────────────────
    // Queues security warnings until the terminal is ready, then flushes inline.
    // Receives signals from SecurityMonitor (osh-security-signal) and Go WASM
    // tamper detection (osh-tamper-detected).

    // Security signals are handled by the header pill/log UI (sponsor.go +
    // security-monitor.js).  No terminal output — it would corrupt running
    // apps (SSH sessions, editors, etc.).

    // ── Terminal ──────────────────────────────────────────────────────────────

    let term = null;
    let fitAddon = null;      // kept so startShell can re-fit after WASM boot
    let resizeHandler = null; // kept so it can be removed on terminal teardown

    // ── Terminal input ownership ──────────────────────────────────────────────
    // Only one onData handler is registered at a time.  Callers transfer
    // ownership by calling setTermHandler(); the previous handler is disposed
    // before the new one is registered.  null = no handler (input silently
    // ignored while a handshake or async operation is in progress).
    let _termDisposer = null;
    let shellInputFn  = null; // restored by handleSSH's finally

    function setTermHandler(fn) {
        _termDisposer?.dispose();
        _termDisposer = fn ? term.onData(fn) : null;
    }

    function initTerminal() {
        const el = document.getElementById('terminal');
        if (!el || !window.Terminal) return null;
        term = new Terminal({
            cursorBlink: false,
            cursorStyle: 'block',
            fontSize: 15,
            lineHeight: 1.1,
            fontFamily: "'Fira Code', 'Cascadia Code', 'Menlo', 'Monaco', 'Courier New', monospace",
            scrollback: 5000,
            theme: {
                background:          '#0d0d1a',
                foreground:          '#c8d3f5',
                cursor:              '#ecc94b',
                cursorAccent:        '#0d0d1a',
                selectionBackground: '#3a4a6a',
                black:   '#1a1a2e', red:     '#ff5f57', green:   '#5af78e',
                yellow:  '#f3f99d', blue:    '#57c7ff', magenta: '#ff6ac1',
                cyan:    '#9aedfe', white:   '#c8d3f5',
                brightBlack:   '#686868', brightRed:     '#ff5f57',
                brightGreen:   '#5af78e', brightYellow:  '#f3f99d',
                brightBlue:    '#57c7ff', brightMagenta: '#ff6ac1',
                brightCyan:    '#9aedfe', brightWhite:   '#ffffff',
            },
        });
        fitAddon = new FitAddon.FitAddon();
        term.loadAddon(fitAddon);
        term.open(el);

        // Use WebGL renderer for hardware-accelerated glyph rendering.
        // Falls back to the default canvas renderer on GPU context loss.
        if (window.WebglAddon) {
            try {
                const webgl = new WebglAddon.WebglAddon();
                webgl.onContextLoss(() => { webgl.dispose(); });
                term.loadAddon(webgl);
            } catch (e) {
                console.warn('[Terminal] WebGL unavailable:', e.message);
            }
        }

        fitAddon.fit();
        let lastCols = term.cols, lastRows = term.rows;
        resizeHandler = () => {
            fitAddon.fit();
            if (term.cols !== lastCols || term.rows !== lastRows) {
                lastCols = term.cols; lastRows = term.rows;
            }
        };
        window.addEventListener('resize', resizeHandler);
        window.addEventListener('pagehide', () => {
            if (resizeHandler) { window.removeEventListener('resize', resizeHandler); resizeHandler = null; }
            term?.dispose();
        }, { once: true });
        window.term = term;
        return term;
    }

    function termWrite(s) { if (term) term.write(s); }
    function termWriteln(s) { if (term) term.writeln(s); }

    // ── waitForYN ─────────────────────────────────────────────────────────────
    // Captures the next y/n/Enter keypress. Returns Promise<bool>.

    function waitForYN() {
        return new Promise((resolve) => {
            setTermHandler((key) => {
                const ch = key.toLowerCase();
                if (ch === 'y') {
                    termWrite('y');
                    setTermHandler(null);
                    resolve(true);
                } else if (ch === 'n' || key.charCodeAt(0) === 13) {
                    termWrite('N');
                    setTermHandler(null);
                    resolve(false);
                }
            });
        });
    }

    // ── SecurityMonitor ───────────────────────────────────────────────────────

    let monitor = null;

    // ── createPortConn ────────────────────────────────────────────────────────
    // Wraps a MessagePort with Promise-based read/write for Go WASM.

    function createPortConn(port) {
        const readBuffer = [];
        const readWaiters = [];
        let closed = false;

        function onData(chunk) {
            if (readWaiters.length > 0) {
                readWaiters.shift().resolve(chunk);
            } else {
                readBuffer.push(chunk);
            }
        }

        port.onmessage = (ev) => {
            const d = ev.data;
            if (d instanceof ArrayBuffer) onData(new Uint8Array(d));
            else if (d instanceof Uint8Array) onData(d);
            else if (d && d.buffer) onData(new Uint8Array(d.buffer));
        };
        port.start();

        return {
            read(buffer) {
                return new Promise((resolve, reject) => {
                    if (closed) { resolve(null); return; }
                    if (readBuffer.length > 0) {
                        const chunk = readBuffer.shift();
                        const n = Math.min(chunk.length, buffer.length);
                        buffer.set(chunk.subarray(0, n));
                        if (chunk.length > n) readBuffer.unshift(chunk.subarray(n));
                        resolve(n);
                    } else {
                        readWaiters.push({
                            resolve: (chunk) => {
                                if (!chunk) { resolve(null); return; }
                                const n = Math.min(chunk.length, buffer.length);
                                buffer.set(chunk.subarray(0, n));
                                if (chunk.length > n) readBuffer.unshift(chunk.subarray(n));
                                resolve(n);
                            },
                            reject,
                        });
                    }
                });
            },
            write(buffer) {
                return new Promise((resolve, reject) => {
                    if (closed) { reject(new Error('connection closed')); return; }
                    const copy = new Uint8Array(buffer.length);
                    copy.set(buffer);
                    port.postMessage(copy.buffer, [copy.buffer]);
                    resolve(buffer.length);
                });
            },
            close() {
                closed = true;
                while (readWaiters.length > 0) readWaiters.shift().resolve(null);
                port.close();
            },
        };
    }

    // ── Wanix instance ────────────────────────────────────────────────────────

    function createWanixInstance() {
        const sys = new MessageChannel();
        const instance = {
            _id: Math.random().toString(36).slice(2),
            _sys: sys,
            config: CONFIG,
            _wasmReady() {
                if (CONFIG.debug) console.log('[Boot] Wanix WASM ready');
                _wasmBooted = true;           // C3: closure-private flag
                window.__wanixReady = true;   // kept for test infrastructure
                document.dispatchEvent(new Event('wanix-ready'));
            },
            _portConn(port) { return createPortConn(port); },
            createPort() { console.warn('[Boot] createPort called before WASM ready'); },
        };
        if (!window.__wanix) window.__wanix = { pending: [] };
        window.__wanix.pending.push(instance);
        window.__wanix[instance._id] = instance;
        return instance;
    }

    // ── waitFor ───────────────────────────────────────────────────────────────

    function waitFor(check, eventName, timeoutMs = 0) {
        return new Promise(resolve => {
            if (check()) { resolve(true); return; }
            let done = false;
            let tid = null;
            const handler = () => {
                if (done) return;
                if (!check()) return;
                done = true;
                document.removeEventListener(eventName, handler);
                if (tid) clearTimeout(tid);
                resolve(true);
            };
            document.addEventListener(eventName, handler);
            const poll = () => { if (!done) { handler(); if (!done) requestAnimationFrame(poll); } };
            requestAnimationFrame(poll);
            if (timeoutMs > 0) {
                tid = setTimeout(() => {
                    if (!done) {
                        done = true;
                        document.removeEventListener(eventName, handler);
                        resolve(false);
                    }
                }, timeoutMs);
            }
        });
    }

    // ── loadWasm ──────────────────────────────────────────────────────────────
    // Compiles the gzip-compressed WASM in a Web Worker (fetch + decompress +
    // WebAssembly.compileStreaming all happen off the main thread), then
    // instantiates the pre-compiled module on the main thread.
    //
    // This prevents the DecompressionStream microtask pump and WASM compilation
    // from starving the main-thread event loop and freezing the UI.

    async function loadWasm(path) {
        // ── Off-thread: fetch → decompress → compile ──────────────────────────
        const absURL = new URL(path, document.baseURI).href;
        const module = await new Promise((resolve, reject) => {
            const worker = new Worker(
                new URL('js/wasm-loader.js', document.baseURI)
            );
            worker.onmessage = ({ data }) => {
                worker.terminate();
                data.error ? reject(new Error(data.error)) : resolve(data.module);
            };
            worker.onerror = (e) => {
                worker.terminate();
                reject(new Error(e.message || 'Worker error'));
            };
            worker.postMessage({ url: absURL, expectedHash: window.__oshHashes?.['osh.wasm.gz'] });
        });

        // ── Main thread: intercept Go output, then instantiate ────────────────
        // Intercept globalThis.fs.writeSync to capture all Go log/panic output.
        // wasm_exec.js routes both stdout and stderr through this single method.
        // Use a streaming TextDecoder so multi-byte chars split across calls are
        // reassembled correctly.
        const outputBuf = [];
        const decoder = new TextDecoder('utf-8', { fatal: false });
        const origWriteSync = globalThis.fs.writeSync.bind(globalThis.fs);
        globalThis.fs.writeSync = (fd, buf) => {
            outputBuf.push(decoder.decode(buf, { stream: true }));
            // Mirror to browser console in debug mode; swallow in production.
            if (CONFIG.debug) return origWriteSync(fd, buf);
            return buf.length;
        };

        let exitCode = null;
        const go = new Go();
        go.exit = (code) => {
            exitCode = code;
            globalThis.fs.writeSync = origWriteSync;
            const tail = decoder.decode();
            if (tail) outputBuf.push(tail);
            if (code !== 0) {
                console.warn('[Kernel] exit code:', code);
                console.error('[Kernel panic output]\n' + outputBuf.join(''));
            }
        };

        // C2: Freeze only the namespace containers in importObject.
        // deepFreeze()ing the full tree can corrupt Go's closed-over _values/_ids tables.
        Object.keys(go.importObject).forEach(ns => {
            const v = go.importObject[ns];
            if (v && (typeof v === 'object' || typeof v === 'function')) Object.freeze(v);
        });
        Object.freeze(go.importObject);

        // Instantiation is fast — the module is already compiled.
        // Note: WebAssembly.instantiate(Module, importObject) returns a
        // WebAssembly.Instance directly, not {module, instance} like the
        // buffer-source overload does.
        const instance = await WebAssembly.instantiate(module, go.importObject);

        // Freeze the WASM exports so JS cannot replace them after instantiation.
        try { Object.freeze(instance.exports); } catch (_) {}

        // Wrap go.run() so `await loadWasm()` does NOT chase the inner Promise.
        const exit = go.run(instance).then(() => ({
            code: exitCode ?? 0,
            output: outputBuf.join(''),
        }));
        return { exit };
    }

    // ── WanixHandle bootstrap ─────────────────────────────────────────────────

    async function setupVFS() {
        const { WanixHandle } = await import(new URL('js/wanix-handle.bundle.js', document.baseURI).href);
        const inst = window.__wanix?.pending?.[0]
            ?? Object.values(window.__wanix ?? {}).find(v => v?.createPort);
        if (!inst?.createPort) throw new Error('no createPort on wanix instance');
        const port = inst.createPort();
        window.__wfs = new WanixHandle(port);
    }

    // ── Tor connection (reusable) ───────────────────────────────────────────

    // Tracks the last userConfig so reconnect can reuse it.
    let _lastUserConfig = null;
    let _connectingPromise = null;

    /** Format circuit info object as readable key: value lines. */
    function formatCircuitInfo(info) {
        if (!info) return '';
        if (typeof info === 'string') return info;
        return Object.keys(info).map(k => `${k}: ${info[k]}`).join('\n');
    }

    /**
     * connectTor — dial Snowflake + bootstrap Tor.  Cancellable via the
     * dialing modal's cancel button.  Promise-based reentrancy guard prevents
     * concurrent invocations from modal, shell, and header.
     */
    function connectTor(userConfig) {
        if (_connectingPromise) return _connectingPromise;
        _connectingPromise = _doConnectTor(userConfig).finally(() => { _connectingPromise = null; });
        return _connectingPromise;
    }

    async function _doConnectTor(userConfig) {
        _lastUserConfig = userConfig;
        const wfs = window.__wfs;

        // Reset cancel signal for this connection attempt.
        if (dialing) dialing.resetCancel();

        // Show cancel action in modal.
        if (dialing) {
            dialing.resetSteps();
            dialing.setActions([{ label: t('dialing.cancel') || 'Cancel', handler: () => {
                if (dialing._cancelReject) dialing._cancelReject();
            }}]);
            dialing.showCancel();
        }

        try {
            const { sfCapID } = await Promise.race([
                dialSnowflake(wfs, userConfig),
                dialing ? dialing.cancelSignal : new Promise(() => {}),
            ]);

            await Promise.race([
                bootstrapTor(sfCapID, (frac, msg) => {
                    if (dialing) {
                        dialing.progress(frac, msg);
                    }
                }),
                dialing ? dialing.cancelSignal : new Promise(() => {}),
            ]);

            // Connected — show circuit info and action buttons in modal.
            window.__oshUI?.setState?.('connected');
            const circuitInfo = await window.torBridge.getCircuitInfo();
            if (dialing) {
                dialing.hideCancel();
                dialing.fadeSteps(true);
                dialing.setCircuitInfo(formatCircuitInfo(circuitInfo));
                dialing.setActions([
                    { label: 'New Circuit', handler: async () => {
                        if (window.torBridge) {
                            await window.torBridge.newCircuit();
                            const newInfo = await window.torBridge.getCircuitInfo();
                            dialing.setCircuitInfo(formatCircuitInfo(newInfo));
                        }
                    }},
                    { label: 'Disconnect Tor', style: 'danger', id: 'disconnect', confirm: true,
                      confirmText: 'Confirm? Sessions will close',
                      handler: () => {
                        window.__oshUI?.setState?.('idle');
                        if (dialing) {
                            dialing.resetSteps();
                            dialing.setCircuitInfo(null);
                            dialing.setActions([
                                { label: 'Connect', handler: async () => {
                                    const cfg = _lastUserConfig || await window.showConnectionConfig();
                                    if (cfg) {
                                        dialing.show();
                                        try { await connectTor(cfg); } catch (_) {}
                                    }
                                }},
                                { label: 'Change…', handler: async () => {
                                    const cfg = await window.showConnectionConfig();
                                    if (cfg) {
                                        dialing.show();
                                        try { await connectTor(cfg); } catch (_) {}
                                    }
                                }},
                            ]);
                        }
                    }},
                ]);
            }
        } catch (e) {
            if (e.message === 'Cancelled') {
                window.__oshUI?.setState?.('idle');
            } else {
                window.__oshUI?.setState?.('error');
            }
            if (dialing) {
                dialing.hideCancel();
                dialing.setActions([
                    { label: 'Retry', handler: async () => {
                        dialing.show();
                        try { await connectTor(_lastUserConfig); } catch (_) {}
                    }},
                    { label: 'Reconfigure…', handler: async () => {
                        const cfg = await window.showConnectionConfig();
                        if (cfg) {
                            dialing.show();
                            try { await connectTor(cfg); } catch (_) {}
                        }
                    }},
                ]);
            }
            throw e;
        }
    }

    // ── Status chip click handler ────────────────────────────────────────────

    document.addEventListener('osh-status-click', () => {
        if (dialing) dialing.toggle();
    });

    // ── Snowflake dial ────────────────────────────────────────────────────────

    // ── Sponsor gate ──────────────────────────────────────────────────────────
    // Go WASM sets window.__oshSponsorOk() once the sponsor element is live.
    // Fails closed: if the function is absent or returns false, the connection
    // is refused.  The authoritative gate is the WASM-internal allocationGuard
    // on cap/new/snowflake, which cannot be bypassed from JS.
    //
    // __wanixReady is checked first to ensure __oshSponsorOk was written by
    // the running WASM instance, not pre-seeded by a content script before WASM
    // started.  By the time __wanixReady is true, InitSponsor() has registered
    // the real function and overwritten any earlier value.
    function assertSponsorPresent() {
        // C3: check closure-private _wasmBooted — cannot be pre-seeded by a content script.
        if (!_wasmBooted) {
            throw new Error('WASM not ready — cannot verify sponsor');
        }
        if (typeof window.__oshSponsorOk !== 'function' || !window.__oshSponsorOk()) {
            throw new Error('sponsor element not present — connection refused');
        }
    }

    async function dialSnowflake(wfs, userConfig) {
        assertSponsorPresent();

        // Allocate cap
        const capNum = (await wfs.readText('cap/new/snowflake')).trim();
        const sfCapID = (await wfs.readText(`cap/${capNum}/id`)).trim();

        if (CONFIG.debug) console.log(`[Boot] Snowflake cap=${capNum} sfCapID=${sfCapID}`);

        // Apply user config before dialing
        if (userConfig) {
            const lines = [`rendezvous=${userConfig.rendezvous}`];
            if (userConfig.rendezvous === 'amp' && userConfig.ampProxy) {
                lines.push(`ampproxy=${userConfig.ampProxy}`);
            }
            if (userConfig.rendezvous === 'sqs') {
                if (userConfig.sqsQueue) lines.push(`sqs=${userConfig.sqsQueue}`);
                if (userConfig.sqsCreds) lines.push(`sqscreds=${userConfig.sqsCreds}`);
            }
            // Only send ice= when the user explicitly overrides STUN servers.
            // When absent, Go uses hardcoded defaults from DefaultConfig().
            if (userConfig.iceAddresses?.length) {
                lines.push(`ice=${userConfig.iceAddresses.join(',')}`);
            }
            if (userConfig.max) lines.push(`max=${userConfig.max}`);
            const configText = lines.join('\n') + '\n';
            await wfs.writeFile(`cap/${capNum}/config`, new TextEncoder().encode(configText));
        }

        window.__oshUI?.setState?.('connecting');
        termWriteln(t('boot.dialing'));

        // Re-check immediately before the dial command — closes the timing gap
        // between the initial check and the async config-write operations above.
        assertSponsorPresent();
        await wfs.writeFile(`cap/${capNum}/ctl`, new TextEncoder().encode('dial\n'));

        // Poll until connected
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
            const s = (await wfs.readText(`cap/${capNum}/status`)).trim();
            if (s === 'connected') break;
            if (s.startsWith('error')) throw new Error(`Snowflake: ${s}`);
            await new Promise(r => setTimeout(r, 2000));
        }

        const conn = window.__sfConns?.[sfCapID];
        if (!conn) throw new Error(`window.__sfConns['${sfCapID}'] not populated`);

        termWriteln(`\x1b[1;32m${t('boot.snowflake_connected')}\x1b[0m`);
        return { capNum, sfCapID };
    }

    // ── Tor bootstrap ─────────────────────────────────────────────────────────

    async function bootstrapTor(sfCapID, onProgress) {
        termWriteln(t('boot.bootstrapping'));

        await window.torBridge.startBootstrap(sfCapID, ({ frac, msg }) => {
            window.__oshUI?.setProgress?.(frac, msg);
            onProgress?.(frac, msg);
            // Overwrite the last progress line (use CR to go to start of line)
            termWrite(`\r  ${msg.padEnd(60)}`);
        });

        termWrite('\r' + ' '.repeat(70) + '\r'); // clear progress line
        termWriteln(`\x1b[1;32m${t('boot.tor_connected')}\x1b[0m`);
    }

    // ── WebAuthn / FIDO2 bridge ─────────────────────────────────────────────
    // PRF-derived ed25519 keys: the hardware key produces a deterministic
    // secret via the PRF extension.  That secret is used as an ed25519 seed,
    // so the SSH public key is standard ssh-ed25519.  The derived private key
    // exists only transiently in JS memory during Sign().

    // Fixed, deterministic salt — same credential always derives the same keypair.
    const _webauthnSaltInput = new TextEncoder().encode('osh-ssh-ed25519-v1');
    let _webauthnSalt = null; // lazy-init SHA-256 of saltInput

    async function _getWebAuthnSalt() {
        if (!_webauthnSalt) {
            _webauthnSalt = new Uint8Array(
                await crypto.subtle.digest('SHA-256', _webauthnSaltInput)
            );
        }
        return _webauthnSalt;
    }

    // PKCS8 DER prefix for Ed25519 private key (seed).
    const _ed25519Pkcs8Prefix = new Uint8Array([
        0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05,
        0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
    ]);

    /** Wrap a 32-byte ed25519 seed in PKCS8 DER for Web Crypto import. */
    function _ed25519SeedToPkcs8(seed) {
        const der = new Uint8Array(_ed25519Pkcs8Prefix.length + 32);
        der.set(_ed25519Pkcs8Prefix);
        der.set(seed, _ed25519Pkcs8Prefix.length);
        return der;
    }

    /** Decode base64url string to Uint8Array. */
    function _base64urlDecode(s) {
        const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
    }

    /**
     * Create a WebAuthn credential with PRF extension and derive an ed25519 keypair.
     * Returns { credentialId: Uint8Array, publicKey: Uint8Array(32) }.
     */
    window.__webauthnCreate = async function () {
        if (!navigator.credentials) {
            throw new Error('WebAuthn API not available (requires HTTPS)');
        }

        const salt = await _getWebAuthnSalt();

        const credential = await navigator.credentials.create({
            publicKey: {
                challenge: crypto.getRandomValues(new Uint8Array(32)),
                rp: { name: 'Osh Shell', id: location.hostname },
                user: {
                    id: crypto.getRandomValues(new Uint8Array(16)),
                    name: 'osh-ssh-key',
                    displayName: 'Osh SSH Key',
                },
                pubKeyCredParams: [
                    { type: 'public-key', alg: -8 },   // EdDSA
                    { type: 'public-key', alg: -7 },   // ES256 (common fallback)
                    { type: 'public-key', alg: -257 },  // RS256
                ],
                authenticatorSelection: {
                    userVerification: 'discouraged',
                    residentKey: 'discouraged',
                },
                extensions: { prf: { eval: { first: salt.buffer } } },
                timeout: 60000,
            },
        });

        const prfResult = credential.getClientExtensionResults().prf;
        if (!prfResult || !prfResult.enabled) {
            throw new Error(
                "Your browser or security key doesn't support the PRF extension. " +
                'Hardware keys require Chrome 116+, Edge 116+, or Safari 18+. ' +
                'Firefox is not supported.'
            );
        }

        // Some browsers return PRF results inline with create(); others require
        // a separate get() assertion.  Use ArrayBuffer for the salt — some
        // implementations reject Uint8Array despite the spec allowing BufferSource.
        const saltBuf = salt.buffer;
        let prfOutput;
        if (prfResult.results && prfResult.results.first) {
            prfOutput = new Uint8Array(prfResult.results.first);
        } else {
            // PRF enabled but no results in create — second touch required.
            const assertion = await navigator.credentials.get({
                publicKey: {
                    challenge: crypto.getRandomValues(new Uint8Array(32)),
                    allowCredentials: [{
                        type: 'public-key',
                        id: credential.rawId,
                        transports: ['usb', 'ble', 'nfc', 'internal'],
                    }],
                    extensions: { prf: { eval: { first: saltBuf } } },
                    userVerification: 'discouraged',
                    timeout: 60000,
                },
            });
            const assertPrf = assertion.getClientExtensionResults().prf;
            if (!assertPrf?.results?.first) {
                throw new Error(
                    'PRF extension enabled but did not return a result. ' +
                    'Your security key may not fully support PRF. Try again — ' +
                    'some keys need a second attempt after initial credential creation.'
                );
            }
            prfOutput = new Uint8Array(assertPrf.results.first);
        }

        // Derive ed25519 keypair from PRF output (used as seed).
        const pkcs8 = _ed25519SeedToPkcs8(prfOutput);
        let privKey;
        try {
            privKey = await crypto.subtle.importKey(
                'pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']
            );
        } catch (_) {
            prfOutput.fill(0);
            pkcs8.fill(0);
            throw new Error(
                'Ed25519 not supported by your browser. ' +
                'Hardware keys require Chrome 113+, Edge 113+, or Safari 17+.'
            );
        }

        // Extract 32-byte public key from JWK export.
        const jwk = await crypto.subtle.exportKey('jwk', privKey);
        const publicKey = _base64urlDecode(jwk.x);

        // Zero sensitive material.
        prfOutput.fill(0);
        pkcs8.fill(0);

        return {
            credentialId: new Uint8Array(credential.rawId),
            publicKey: publicKey,
        };
    };

    /**
     * Sign arbitrary data using a WebAuthn PRF-derived ed25519 key.
     * Called from Go's WebAuthnSigner.Sign() during SSH auth.
     * @param {string} credentialIdB64 - Base64-encoded credential ID
     * @param {Uint8Array} challengeBytes - Data to sign (SSH challenge)
     * @returns {Uint8Array} 64-byte ed25519 signature
     */
    window.__webauthnSign = async function (credentialIdB64, challengeBytes) {
        const credentialId = Uint8Array.from(atob(credentialIdB64), c => c.charCodeAt(0));
        const salt = await _getWebAuthnSalt();

        const assertion = await navigator.credentials.get({
            publicKey: {
                challenge: crypto.getRandomValues(new Uint8Array(32)),
                allowCredentials: [{
                    type: 'public-key',
                    id: credentialId.buffer,
                    transports: ['usb', 'ble', 'nfc', 'internal'],
                }],
                extensions: { prf: { eval: { first: salt.buffer } } },
                userVerification: 'discouraged',
                timeout: 60000,
            },
        });

        const prfResult = assertion.getClientExtensionResults().prf;
        if (!prfResult?.results?.first) {
            throw new Error('PRF extension did not return a result');
        }

        const prfOutput = new Uint8Array(prfResult.results.first);
        const pkcs8 = _ed25519SeedToPkcs8(prfOutput);

        let privKey;
        try {
            privKey = await crypto.subtle.importKey(
                'pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']
            );
        } catch (_) {
            prfOutput.fill(0);
            pkcs8.fill(0);
            throw new Error('Ed25519 not supported by your browser');
        }

        const signature = await crypto.subtle.sign(
            { name: 'Ed25519' }, privKey, challengeBytes
        );

        // Zero sensitive material.
        prfOutput.fill(0);
        pkcs8.fill(0);

        return new Uint8Array(signature);
    };

    // ── SSH key management helpers ──────────────────────────────────────────

    // Tracks ephemeral key IDs (session-only, not in IndexedDB).
    const _ephemeralKeyIDs = new Set();

    /** Prompt for a passphrase, echoing '*' per character. */
    function readPassphrase(promptText) {
        return new Promise((resolve) => {
            termWrite(promptText);
            let buf = '';
            setTermHandler((data) => {
                const code = data.charCodeAt(0);
                if (code === 13) { // Enter
                    termWrite('\r\n');
                    setTermHandler(null);
                    resolve(buf);
                } else if (code === 127) { // Backspace
                    if (buf.length > 0) { buf = buf.slice(0, -1); termWrite('\b \b'); }
                } else if (code === 3) { // Ctrl-C
                    termWrite('\r\n');
                    setTermHandler(null);
                    resolve(null);
                } else if (code >= 32) {
                    buf += data;
                    termWrite('*');
                }
            });
        });
    }

    /** Read multi-line input until Ctrl-D. */
    function readUntilCtrlD(promptText) {
        return new Promise((resolve) => {
            termWriteln(promptText);
            let buf = '';
            let line = '';
            setTermHandler((data) => {
                const code = data.charCodeAt(0);
                if (code === 4) { // Ctrl-D
                    if (line.length) buf += line + '\n';
                    termWrite('\r\n');
                    setTermHandler(null);
                    resolve(buf);
                } else if (code === 13) { // Enter
                    buf += line + '\n';
                    line = '';
                    termWrite('\r\n');
                } else if (code === 127) { // Backspace
                    if (line.length > 0) { line = line.slice(0, -1); termWrite('\b \b'); }
                } else if (code >= 32) {
                    line += data;
                    termWrite(data);
                }
            });
        });
    }

    async function handleKeysList() {
        const wfs = window.__wfs;
        if (!wfs) { termWriteln('\x1b[1;31mVFS not ready\x1b[0m'); return; }

        // List ephemeral keys from VFS keymgr
        const capNum = (await wfs.readText('cap/new/keymgr')).trim();
        const listText = (await wfs.readText(`cap/${capNum}/list`)).trim();

        // List persistent keys from IndexedDB
        let persistent = [];
        if (window.SshKeystore) {
            persistent = await window.SshKeystore.list();
        }

        if (!listText && persistent.length === 0) {
            termWriteln('\x1b[2mNo keys loaded.\x1b[0m');
            return;
        }

        // Build a set of persistent IDs for marking
        const persistentIDs = new Set(persistent.map(k => k.id));

        if (listText) {
            termWriteln('\x1b[1mLoaded keys:\x1b[0m');
            for (const line of listText.split('\n')) {
                if (!line.trim()) continue;
                const sp = line.indexOf(' ');
                const id = sp > 0 ? line.slice(0, sp) : line;
                let rest = sp > 0 ? line.slice(sp + 1) : '';
                let hwTag = '';
                if (rest.startsWith('[hardware] ')) {
                    hwTag = '\x1b[0;35m[hardware]\x1b[0m ';
                    rest = rest.slice('[hardware] '.length);
                }
                const tag = persistentIDs.has(id) ? '\x1b[0;36m[saved]\x1b[0m'
                          : '\x1b[0;33m[ephemeral]\x1b[0m';
                termWriteln(`  \x1b[1;32m${id}\x1b[0m ${hwTag}${tag} ${rest}`);
            }
        }

        // Show persistent keys not currently loaded
        const loadedIDs = new Set(listText ? listText.split('\n').map(l => l.split(' ')[0]) : []);
        const unloaded = persistent.filter(k => !loadedIDs.has(k.id));
        if (unloaded.length > 0) {
            termWriteln('\x1b[1mSaved keys (not loaded):\x1b[0m');
            for (const k of unloaded) {
                const label = k.label ? ` "${k.label}"` : '';
                const hwTag = k.hardware ? ' \x1b[0;35m[hardware]\x1b[0m' : '';
                termWriteln(`  \x1b[2m${k.id}\x1b[0m \x1b[0;36m[saved]\x1b[0m${hwTag}${label}`);
            }
        }
    }

    async function handleSSHKeygen(args) {
        const wfs = window.__wfs;
        if (!wfs) { termWriteln('\x1b[1;31mVFS not ready\x1b[0m'); return; }

        let comment = '';
        let save = false;
        let keyType = 'ed25519';
        for (let i = 0; i < args.length; i++) {
            if (args[i] === '-C' && i + 1 < args.length) comment = args[++i];
            else if (args[i] === '-s') save = true;
            else if (args[i] === '-t' && i + 1 < args.length) keyType = args[++i];
        }

        if (keyType === 'sk') {
            await _handleSSHKeygenHardware(wfs, comment, save);
            return;
        }

        // Generate software key via VFS
        const capNum = (await wfs.readText('cap/new/keymgr')).trim();
        const genCmd = comment ? `generate ${comment}\n` : 'generate\n';
        await wfs.writeFile(`cap/${capNum}/ctl`, new TextEncoder().encode(genCmd));

        const keyID = (await wfs.readText(`cap/${capNum}/id`)).trim();
        const pubkey = (await wfs.readText(`cap/${capNum}/pubkey`)).trim();

        if (pubkey.startsWith('error:')) {
            termWriteln(`\x1b[1;31m${pubkey}\x1b[0m`);
            return;
        }

        termWriteln(`\x1b[1;32mKey generated:\x1b[0m ${keyID}`);
        termWriteln(`\x1b[2m${pubkey}\x1b[0m`);

        if (save) {
            if (!window.SshKeystore || !(await window.SshKeystore.available())) {
                termWriteln('\x1b[1;31mKey storage requires IndexedDB (available in installed PWA mode).\x1b[0m');
                termWriteln('\x1b[2mKey is loaded for this session. Use without -s.\x1b[0m');
                _ephemeralKeyIDs.add(keyID);
                termWriteln(`Use with: \x1b[1mssh -i ${keyID} user@host\x1b[0m`);
                return;
            }
            const pass = await readPassphrase('Passphrase (encrypt key): ');
            if (pass === null) { termWriteln('Cancelled.'); return; }
            if (pass === '') { termWriteln('\x1b[1;31mEmpty passphrase not allowed\x1b[0m'); return; }
            const pass2 = await readPassphrase('Confirm passphrase: ');
            if (pass2 !== pass) { termWriteln('\x1b[1;31mPassphrases do not match\x1b[0m'); return; }

            // Read the PEM from the cap
            const pemText = await wfs.readText(`cap/${capNum}/pubkey_pem`);
            if (pemText.startsWith('error:')) {
                termWriteln(`\x1b[1;31m${pemText.trim()}\x1b[0m`);
                return;
            }
            const pemBytes = new TextEncoder().encode(pemText);
            await window.SshKeystore.save(keyID, comment, pass, pemBytes);
            termWriteln(`\x1b[1;32mKey saved to keystore.\x1b[0m`);
        } else {
            _ephemeralKeyIDs.add(keyID);
            termWriteln('\x1b[2mEphemeral — will be lost on page reload. Use -s to save.\x1b[0m');
        }

        termWriteln(`Use with: \x1b[1mssh -i ${keyID} user@host\x1b[0m`);
    }

    /** Hardware security key generation (-t sk). */
    async function _handleSSHKeygenHardware(wfs, comment, save) {
        termWriteln(t('webauthn.touch_create'));

        try {
            // generate-webauthn triggers Go → JS → WebAuthn flow
            const capNum = (await wfs.readText('cap/new/keymgr')).trim();
            const genCmd = comment ? `generate-webauthn ${comment}\n` : 'generate-webauthn\n';
            await wfs.writeFile(`cap/${capNum}/ctl`, new TextEncoder().encode(genCmd));

            const keyID = (await wfs.readText(`cap/${capNum}/id`)).trim();
            const pubkey = (await wfs.readText(`cap/${capNum}/pubkey`)).trim();

            if (pubkey.startsWith('error:')) {
                termWriteln(`\x1b[1;31m${pubkey}\x1b[0m`);
                return;
            }

            termWriteln(`\x1b[1;32m${t('webauthn.key_generated')}\x1b[0m ${keyID}`);
            termWriteln(`\x1b[2m${pubkey}\x1b[0m`);

            if (save) {
                if (!window.SshKeystore || !(await window.SshKeystore.available())) {
                    termWriteln('\x1b[1;31mKey storage requires IndexedDB (available in installed PWA mode).\x1b[0m');
                    termWriteln('\x1b[2mKey is loaded for this session. Use without -s.\x1b[0m');
                    _ephemeralKeyIDs.add(keyID);
                    termWriteln(`Use with: \x1b[1mssh -i ${keyID} user@host\x1b[0m`);
                    return;
                }
                const pass = await readPassphrase('Passphrase (encrypt credential): ');
                if (pass === null) { termWriteln('Cancelled.'); return; }
                if (pass === '') { termWriteln('\x1b[1;31mEmpty passphrase not allowed\x1b[0m'); return; }
                const pass2 = await readPassphrase('Confirm passphrase: ');
                if (pass2 !== pass) { termWriteln('\x1b[1;31mPassphrases do not match\x1b[0m'); return; }

                // Read credential ID from cap
                const credB64 = (await wfs.readText(`cap/${capNum}/credential_id`)).trim();
                if (credB64.startsWith('error:')) {
                    termWriteln(`\x1b[1;31m${credB64}\x1b[0m`);
                    return;
                }
                const credentialId = Uint8Array.from(atob(credB64), c => c.charCodeAt(0));
                await window.SshKeystore.saveHardware(keyID, comment, pass, credentialId, pubkey);
                termWriteln(`\x1b[1;32m${t('webauthn.key_saved')}\x1b[0m`);
            } else {
                _ephemeralKeyIDs.add(keyID);
                termWriteln(`\x1b[2m${t('webauthn.ephemeral')}\x1b[0m`);
            }

            termWriteln(`Use with: \x1b[1mssh -i ${keyID} user@host\x1b[0m`);
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            termWriteln(`\x1b[1;31m${msg}\x1b[0m`);
        }
    }

    async function handleSSHImport(args) {
        const wfs = window.__wfs;
        if (!wfs) { termWriteln('\x1b[1;31mVFS not ready\x1b[0m'); return; }

        let comment = '';
        let save = false;
        for (let i = 0; i < args.length; i++) {
            if (args[i] === '-C' && i + 1 < args.length) comment = args[++i];
            else if (args[i] === '-s') save = true;
        }

        const pemText = await readUntilCtrlD('Paste PEM private key, then press Ctrl-D:');
        if (!pemText.trim()) { termWriteln('No input.'); return; }

        const capNum = (await wfs.readText('cap/new/keymgr')).trim();
        await wfs.writeFile(`cap/${capNum}/import`, new TextEncoder().encode(pemText));

        const keyID = (await wfs.readText(`cap/${capNum}/id`)).trim();
        const pubkey = (await wfs.readText(`cap/${capNum}/pubkey`)).trim();

        if (pubkey.startsWith('error:')) {
            termWriteln(`\x1b[1;31m${pubkey}\x1b[0m`);
            return;
        }

        if (comment) {
            // Update the registry metadata with the comment (not critical path)
        }

        termWriteln(`\x1b[1;32mKey imported:\x1b[0m ${keyID}`);
        termWriteln(`\x1b[2m${pubkey}\x1b[0m`);

        if (save) {
            if (!window.SshKeystore || !(await window.SshKeystore.available())) {
                termWriteln('\x1b[1;31mKey storage requires IndexedDB (available in installed PWA mode).\x1b[0m');
                termWriteln('\x1b[2mKey is loaded for this session. Use without -s.\x1b[0m');
                _ephemeralKeyIDs.add(keyID);
                termWriteln(`Use with: \x1b[1mssh -i ${keyID} user@host\x1b[0m`);
                return;
            }
            const pass = await readPassphrase('Passphrase (encrypt key): ');
            if (pass === null) { termWriteln('Cancelled.'); return; }
            if (pass === '') { termWriteln('\x1b[1;31mEmpty passphrase not allowed\x1b[0m'); return; }
            const pass2 = await readPassphrase('Confirm passphrase: ');
            if (pass2 !== pass) { termWriteln('\x1b[1;31mPassphrases do not match\x1b[0m'); return; }

            const pemBytes = new TextEncoder().encode(pemText);
            await window.SshKeystore.save(keyID, comment, pass, pemBytes);
            termWriteln(`\x1b[1;32mKey saved to keystore.\x1b[0m`);
        } else {
            _ephemeralKeyIDs.add(keyID);
            termWriteln('\x1b[2mEphemeral — will be lost on page reload. Use -s to save.\x1b[0m');
        }

        termWriteln(`Use with: \x1b[1mssh -i ${keyID} user@host\x1b[0m`);
    }

    // ── Interactive shell ─────────────────────────────────────────────────────

    function startShell() {
        let line = '';

        const prompt = () => termWrite('\r\n\x1b[1;36m$\x1b[0m ');

        shellInputFn = async (data) => {
            const code = data.charCodeAt(0);
            if (code === 13) { // Enter
                const cmd = line.trim();
                line = '';
                termWrite('\r\n');
                if (cmd) await handleCommand(cmd);
                setTermHandler(shellInputFn);
                prompt();
            } else if (code === 3) { // Ctrl-C — cancel current input
                if (line.length) termWrite('^C');
                line = '';
                prompt();
            } else if (code === 127) { // Backspace
                if (line.length > 0) { line = line.slice(0, -1); termWrite('\b \b'); }
            } else if (code >= 32) {
                line += data;
                termWrite(data);
            }
        };

        termWriteln(`\n${t('boot.ready')}`);
        setTermHandler(shellInputFn);
        prompt();
    }

    async function handleCommand(cmd) {
        const tokens = cmd.trim().split(/\s+/);
        if (tokens[0] === 'ssh') {
            let user = null, host = null, port = 22, keyID = null;
            const args = tokens.slice(1);
            for (let i = 0; i < args.length; i++) {
                if (args[i] === '-l' && i + 1 < args.length) {
                    user = args[++i];
                } else if (args[i] === '-p' && i + 1 < args.length) {
                    port = parseInt(args[++i], 10);
                } else if (args[i] === '-i' && i + 1 < args.length) {
                    keyID = args[++i];
                } else if (args[i].startsWith('-')) {
                    // ignore unknown flags (and their value if next token isn't a flag)
                } else if (!host) {
                    // first non-flag token: [user@]host
                    const at = args[i].indexOf('@');
                    if (at !== -1) {
                        if (!user) user = args[i].slice(0, at);
                        host = args[i].slice(at + 1);
                    } else {
                        host = args[i];
                    }
                }
                // remaining tokens after host = remote command, ignored
            }
            if (!host) {
                termWriteln(`\x1b[1;31musage: ssh [-i key-id] [-l user] [-p port] [user@]host\x1b[0m`);
                return;
            }
            // If a persistent key ID was specified, decrypt and load it first.
            if (keyID && !_ephemeralKeyIDs.has(keyID) && window.SshKeystore) {
                const stored = await window.SshKeystore.list();
                const keyInfo = stored.find(k => k.id === keyID);
                if (keyInfo) {
                    const pass = await readPassphrase(`Passphrase for key ${keyID}: `);
                    if (pass === null) { termWriteln('Cancelled.'); return; }
                    try {
                        if (keyInfo.hardware) {
                            // Hardware key — load credentialId and register WebAuthn signer
                            const record = await window.SshKeystore.loadHardware(keyID, pass);
                            const wfs = window.__wfs;
                            const kmCap = (await wfs.readText('cap/new/keymgr')).trim();
                            const credB64 = btoa(String.fromCharCode(...record.credentialId));
                            const payload = credB64 + '\n' + record.publicKeySSH + '\n';
                            await wfs.writeFile(`cap/${kmCap}/import_webauthn`,
                                new TextEncoder().encode(payload));
                        } else {
                            // Software key — existing PEM import flow
                            const pemBytes = await window.SshKeystore.load(keyID, pass);
                            const wfs = window.__wfs;
                            const kmCap = (await wfs.readText('cap/new/keymgr')).trim();
                            await wfs.writeFile(`cap/${kmCap}/import`, pemBytes);
                        }
                    } catch (e) {
                        termWriteln(`\x1b[1;31m${e.message}\x1b[0m`);
                        return;
                    }
                }
            }
            await handleSSH(user, host, port, keyID);
            return;
        }

        if (tokens[0] === 'ssh-keygen') {
            await handleSSHKeygen(tokens.slice(1));
            return;
        }

        if (tokens[0] === 'ssh-import') {
            await handleSSHImport(tokens.slice(1));
            return;
        }

        if (tokens[0] === 'keys') {
            await handleKeysList();
            return;
        }

        if (tokens[0] === 'connect') {
            if (window.torBridge?.artiBridge && dialing) {
                try {
                    const cfg = _lastUserConfig || await window.showConnectionConfig();
                    if (!cfg) { termWriteln('Cancelled.'); return; }
                    dialing.showAsPanel();
                    await connectTor(cfg);
                    termWriteln(`\x1b[1;32mConnected to Tor.\x1b[0m`);
                    dialing.dismiss();
                } catch (e) {
                    if (e.message === 'Cancelled') {
                        termWriteln(`\x1b[1;33mConnection cancelled.\x1b[0m`);
                    } else {
                        termWriteln(`\x1b[1;31mConnection failed: ${e.message}\x1b[0m`);
                    }
                }
            } else {
                termWriteln('\x1b[1;31mTor bridge not available.\x1b[0m');
            }
            return;
        }

        if (tokens[0] === 'ladybird' || tokens[0] === 'browser') {
            const url = tokens[1] || 'about:blank';
            window.LadybirdTab?.showBrowser();
            if (tokens[1]) window.LadybirdTab?.navigate(url);
            return;
        }

        if (cmd === 'help') {
            termWriteln(t('boot.help_header'));
            termWriteln(t('boot.help_ssh'));
            termWriteln('\x1b[0;32mssh-keygen [-t sk] [-s] [-C comment]\x1b[0m — generate key (-t sk for hardware key, -s to save)');
            termWriteln('\x1b[0;32mssh-import [-s] [-C comment]\x1b[0m — import PEM private key');
            termWriteln('\x1b[0;32mkeys\x1b[0m — list loaded and saved SSH keys');
            termWriteln('\x1b[0;32mconnect\x1b[0m — connect (or reconnect) to Tor');
            termWriteln('\x1b[0;32mladybird [url]\x1b[0m — open browser tab');
            termWriteln(t('boot.help_help'));
            return;
        }

        termWriteln(`\x1b[1;31m${t('boot.command_not_found', { cmd })}\x1b[0m`);
    }

    // ── promptHostKey ─────────────────────────────────────────────────────────
    // Reads the pending host key from VFS, checks the TOFU store in localStorage,
    // and prompts the user to accept/reject unknown or changed keys.
    // Returns Promise<bool> — true = accepted.

    // P4: Hash hostnames before using them as localStorage keys so that
    // osh-hostkeys does not store cleartext destination addresses.
    // A passive observer with device access sees only SHA-256 digests, not
    // the actual .onion addresses the user connected to.
    async function hashHost(host) {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(host));
        return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    async function promptHostKey(wfs, capNum, host) {
        const raw = await wfs.readText(`cap/${capNum}/hostkey`);
        const fields = {};
        for (const line of raw.trim().split('\n')) {
            const eq = line.indexOf('=');
            if (eq !== -1) fields[line.slice(0, eq)] = line.slice(eq + 1);
        }
        const fp      = fields.sha256  ?? '(unknown)';
        const keyType = fields.type    ?? 'unknown';

        const hostKey = await hashHost(host);
        let known = {};
        try { known = JSON.parse(localStorage.getItem('osh-hostkeys') || '{}'); } catch (_) {}
        const stored = known[hostKey];

        if (stored === fp) {
            termWriteln(`\x1b[2m${t('ssh.hostkey_known')}\x1b[0m`);
            return true;
        }

        if (stored && stored !== fp) {
            termWriteln(`\x1b[1;31m${t('ssh.hostkey_changed', { host })}\x1b[0m`);
            termWriteln(`\x1b[1;31m  Old: ${stored}\x1b[0m`);
            termWriteln(`\x1b[1;31m  New: ${fp}\x1b[0m`);
        } else {
            termWriteln(t('ssh.hostkey_prompt', { host, keyType, fingerprint: fp }));
        }
        termWrite(t('ssh.hostkey_confirm'));

        const accepted = await waitForYN();
        termWrite('\r\n');

        if (accepted) {
            known[hostKey] = fp;
            localStorage.setItem('osh-hostkeys', JSON.stringify(known));
            termWriteln(`\x1b[2m${t('ssh.hostkey_accepted')}\x1b[0m`);
        }
        return accepted;
    }

    async function handleSSH(user, host, port = 22, keyID = null) {
        if (!window.torBridge?.artiBridge) {
            termWriteln(`\x1b[1;31m${t('boot.not_connected')}\x1b[0m`);
            return;
        }

        const portSuffix = port !== 22 ? `:${port}` : '';
        const displayTarget = user ? `${user}@${host}${portSuffix}` : `${host}${portSuffix}`;
        termWriteln(t('boot.ssh_connecting', { target: displayTarget }));

        const wfs = window.__wfs;
        if (!wfs) { termWriteln(`\x1b[1;31m${t('boot.vfs_not_ready')}\x1b[0m`); return; }

        // Ctrl-C cancellation for the connection/handshake phase.
        // abortedP resolves (never rejects) on cancel; abortErr rejects so it
        // can be used in Promise.race to escape long awaits immediately.
        let _triggerAbort = () => {};
        const abortedP = new Promise(r => { _triggerAbort = r; });
        const abortErr  = abortedP.then(() => Promise.reject(new Error('Cancelled')));

        // During the connection phase we install a minimal handler so Ctrl-C
        // is still reachable even though the shell handler is suspended.
        setTermHandler(data => {
            if (data.charCodeAt(0) === 3) { // Ctrl-C
                termWrite('\r\n');
                _triggerAbort();
            }
        });

        let capNum = null;
        let connId = null;
        try {
            // 1. Open a Tor stream
            const torAddr = `${host}:${port}`;
            connId = await Promise.race([
                window.torBridge.connectBootstrapped(torAddr),
                abortErr,
            ]);
            termWriteln(t('boot.ssh_stream', { id: connId }));

            // 2. Expose the stream to Go
            await window.torBridge.exposeConnection(connId);

            // 3. Allocate an SSH capability
            capNum = (await wfs.readText('cap/new/ssh')).trim();
            await wfs.writeFile(`cap/${capNum}/user`, new TextEncoder().encode(user));
            await wfs.writeFile(`cap/${capNum}/host`, new TextEncoder().encode(host));
            if (keyID) {
                await wfs.writeFile(`cap/${capNum}/privkey_id`, new TextEncoder().encode(keyID));
            }
            await wfs.writeFile(`cap/${capNum}/ctl`, new TextEncoder().encode(`connect-arti ${connId}\n`));

            // 4. Wait for SSH to connect
            termWriteln(t('boot.ssh_handshake'));
            const deadline = Date.now() + 300_000;
            let status = '';
            let hostKeyHandled = false;
            while (Date.now() < deadline) {
                status = (await wfs.readText(`cap/${capNum}/status`)).trim();
                if (status === 'connected') break;
                if (status.startsWith('verifying_hostkey') && !hostKeyHandled) {
                    hostKeyHandled = true;
                    const accepted = await promptHostKey(wfs, capNum, host);
                    const reply = accepted ? 'accept\n' : 'reject\n';
                    await wfs.writeFile(`cap/${capNum}/hostkey_ctl`, new TextEncoder().encode(reply));
                    if (!accepted) {
                        termWriteln(`\x1b[1;33m${t('ssh.hostkey_rejected')}\x1b[0m`);
                        return;
                    }
                    continue; // re-poll immediately; don't wait 500 ms
                }
                if (status.startsWith('error')) {
                    termWriteln(`\x1b[1;31m${t('boot.ssh_error', { status })}\x1b[0m`);
                    return;
                }
                if (status && status !== 'connecting' && status !== 'verifying_hostkey' && status !== 'authenticating') {
                    termWriteln(`\x1b[1;31mSSH: unexpected status: ${status}\x1b[0m`);
                    return;
                }
                await Promise.race([new Promise(r => setTimeout(r, 500)), abortErr]);
            }

            if (status !== 'connected') {
                termWriteln(`\x1b[1;31m${t('boot.ssh_timeout_conn')}\x1b[0m`);
                return;
            }
            termWriteln(`\x1b[1;32m${t('boot.ssh_connected')}\x1b[0m`);

            // 5. Wire terminal → SSH PTY (takes over input ownership)
            setTermHandler(null);
            await runSSHSession(wfs, capNum);

        } catch (e) {
            if (e.message === 'Cancelled') {
                termWriteln(`\x1b[1;33mCancelled.\x1b[0m`);
            } else {
                termWriteln(`\x1b[1;31m${t('boot.ssh_failed', { msg: e.message })}\x1b[0m`);
            }
        } finally {
            // Clean up SSH cap so the Go-side connection is closed.
            // Race against a 2s timeout — if the VFS write hangs (Go side
            // in a bad state after disconnect), don't block the shell.
            if (capNum) {
                Promise.race([
                    wfs.writeFile(`cap/${capNum}/ctl`, new TextEncoder().encode('close\n')),
                    new Promise(r => setTimeout(r, 2000)),
                ]).catch(() => {});
            }
            setTermHandler(shellInputFn);
        }
    }

    async function runSSHSession(wfs, capNum) {
        const done = { v: false };

        // ── Terminal resize → SSH WindowChange ────────────────────────────────
        const sendResize = (cols, rows) => {
            if (done.v) return;
            wfs.writeFile(`cap/${capNum}/ctl`,
                new TextEncoder().encode(`resize ${cols} ${rows}\n`))
                .catch(() => {});
        };
        // Send current size immediately so the remote PTY matches xterm.
        sendResize(term.cols, term.rows);
        const resizeDisposer = term.onResize(({ cols, rows }) => sendResize(cols, rows));

        // ── Input: buffer keystrokes and flush every 8 ms ─────────────────────
        // Coalesces rapid paste sequences into a single VFS write.
        // setTermHandler gives SSH exclusive ownership of terminal input;
        // the shell handler is restored by handleSSH's finally block.
        const enc = new TextEncoder();
        let inputChunks = [];
        let inputTimer = null;
        const flushInput = async () => {
            inputTimer = null;
            if (done.v || inputChunks.length === 0) return;
            const total = inputChunks.reduce((s, c) => s + c.length, 0);
            const buf = new Uint8Array(total);
            let off = 0;
            for (const c of inputChunks) { buf.set(c, off); off += c.length; }
            inputChunks = [];
            try { await wfs.writeFile(`cap/${capNum}/pty`, buf); } catch (_) { /* session ended */ }
        };
        setTermHandler((data) => {
            if (done.v) return;
            inputChunks.push(enc.encode(data));
            if (!inputTimer) inputTimer = setTimeout(flushInput, 8);
        });

        // ── Output: RAF-batch PTY chunks for smooth 60 Hz rendering ──────────
        // openReadable returns a ReadableStream; we hold the reader so we can
        // cancel it on session end, preventing the pump from blocking forever.
        let pending = null;
        let rafScheduled = false;
        const flushOutput = () => {
            rafScheduled = false;
            if (!done.v && pending) { term.write(pending); pending = null; }
        };
        let ptyReader = null;
        const pump = async () => {
            try {
                const rd = await wfs.openReadable(`cap/${capNum}/pty`);
                ptyReader = rd.getReader();
                while (true) {
                    const { done: streamDone, value: chunk } = await ptyReader.read();
                    if (streamDone || done.v) break;
                    if (!chunk || chunk.length === 0) continue;
                    if (pending === null) {
                        pending = chunk;
                    } else {
                        const merged = new Uint8Array(pending.length + chunk.length);
                        merged.set(pending); merged.set(chunk, pending.length);
                        pending = merged;
                    }
                    if (!rafScheduled) {
                        rafScheduled = true;
                        requestAnimationFrame(flushOutput);
                    }
                }
            } catch (_) {
                // session ended or stream cancelled — normal exit
            } finally {
                try { ptyReader?.releaseLock(); } catch (_) {}
            }
        };
        const pumpDone = pump();

        // ── Wait for disconnection (with 10-minute safety timeout) ────────────
        // Track timeout via explicit flag set only on natural loop expiry,
        // not on early-break paths (VFS error, clean disconnect) that may
        // coincidentally run after the deadline has elapsed.
        let timedOut = false;
        const sessionDeadline = Date.now() + 600_000;
        while (Date.now() < sessionDeadline) {
            let s;
            try { s = (await wfs.readText(`cap/${capNum}/status`)).trim(); }
            catch (_) {
                if (Date.now() >= sessionDeadline) timedOut = true;
                break; // VFS stall / WASM crash — bail out
            }
            if (s === 'disconnected' || s.startsWith('error')) break;
            await new Promise(r => setTimeout(r, 500));
            if (Date.now() >= sessionDeadline) { timedOut = true; break; }
        }

        done.v = true;
        resizeDisposer.dispose();
        if (inputTimer) { clearTimeout(inputTimer); inputTimer = null; }
        setTermHandler(null); // release SSH input; handleSSH's finally restores shell
        // Cancel the pty stream: closes the Go-side pty fd, which broadcasts on
        // the pipe.Buffer cond-var and causes the blocked Read to return EOF.
        // Await the cancel so the VFS Close RPC completes before we proceed.
        // releaseLock() is called in pump's finally block after cancel resolves.
        if (ptyReader) { try { await ptyReader.cancel(); } catch (_) {} }
        await Promise.race([pumpDone, new Promise(r => setTimeout(r, 200))]);
        // If the remote TUI activated the alternate screen (ESC[?1049h) and the
        // connection dropped before sending ESC[?1049l, xterm.js is still on the
        // alt buffer.  Force-return to the normal screen so our status messages
        // and the subsequent shell prompt are written to the right buffer.
        // Use Promise.race so we don't hang forever if xterm.js's internal
        // write-queue setTimeout gets stuck (e.g. during Playwright inter-test
        // transitions where the page event loop may be briefly throttled).
        await Promise.race([
            new Promise(resolve => term.write('\x1b[?1049l\x1b[0m', resolve)),
            new Promise(r => setTimeout(r, 500)),
        ]);
        const endMsg = timedOut
            ? `\r\n\x1b[1;31m${t('boot.ssh_session_timeout')}\x1b[0m`
            : `\r\n\x1b[1;33m${t('boot.ssh_session_ended')}\x1b[0m`;
        termWriteln(endMsg);
    }

    // ── Main boot ─────────────────────────────────────────────────────────────

    async function boot() {
        // Abort if capability check failed — error UI already shown by compat.js
        if (!window.__oshCaps?.ok) return;

        let dialing = null;

        try {
            initTerminal();

            // Instantiate SecurityMonitor immediately so event listeners are live
            // before any other code runs.  Full scan happens after i18nReady.
            if (window.SecurityMonitor) {
                monitor = new window.SecurityMonitor(window.__oshCaps);
            }

            // Wait for i18n to be ready before writing any localised strings
            await window.i18nReady;

            // Show AOL-style dialing modal for the full connection sequence
            dialing = new window.OshDialingModal();
            delete window.OshDialingModal; // prevent external construction
            dialing.show();

            termWriteln(`\x1b[1;35m${t('boot.title')}\x1b[0m`);
            termWriteln(`${t('boot.initializing')}\n`);

            // ── Show disclaimer immediately (no heavy assets needed) ──────────
            const accepted = await window.showDisclaimer();
            if (!accepted) {
                termWriteln(`\r\n\x1b[1;33m${t('boot.declined')}\x1b[0m`);
                window.__oshUI?.setState?.('idle');
                await dialing.dismiss();
                return;
            }

            // ── Security environment scan ─────────────────────────────────────
            // Run before the kernel loads so any T1/T2/T4/T5 issues are visible
            // in the terminal before heavy assets download.
            if (monitor) {
                dialing.step('security');
                const grade = await monitor.scan();
                window.__oshUI?.setGrade?.(grade, monitor.gradeLabel(), null);
                // Start random-jitter heartbeat (15–45 s) for ongoing monitoring.
                monitor.startHeartbeat();
            }

            // ── Start kernel loading NOW, in parallel with the config modal ───
            // The Go WASM is the heaviest asset on the page. Starting the
            // fetch + decompression + compilation here means the browser works
            // through it while the user is reading and choosing their connection
            // method, eliminating the otherwise-unavoidable frozen-page period
            // that would otherwise follow the config modal.
            termWriteln(t('boot.loading_kernel'));
            createWanixInstance();
            const kernelLoadPromise = loadWasm(CONFIG.wasm); // non-blocking

            // ── Show connection config modal (step: config) ───────────────────
            // Shown immediately while the kernel loads in the background.
            // By the time the user clicks Connect, the kernel is typically ready.
            dialing.step('config');
            const userConfig = await window.showConnectionConfig();
            if (!userConfig) {
                termWriteln(`\r\n\x1b[1;33m${t('boot.declined')}\x1b[0m`);
                window.__oshUI?.setState?.('idle');
                await dialing.dismiss();
                return;
            }

            // ── Wait for Arti — should be done by now ─────────────────────────
            // arti-init.js started loading on page load; typical load time is
            // well under the time the user spends reading disclaimer + config.
            if (!window.arti) {
                if (window.__artiFailed) throw new Error('Arti WASM failed to initialize (check console for details)');
                const ok = await Promise.race([
                    waitFor(() => window.arti, 'arti-ready', 30_000),
                    new Promise((_, reject) => document.addEventListener('arti-failed', () =>
                        reject(new Error('Arti WASM failed to initialize (check console for details)')), { once: true })),
                ]);
                if (!ok) throw new Error('Arti WASM did not load within 30 s');
            }
            dialing.step('arti');

            if (!window.torBridge?.artiBridge) {
                const ok = await waitFor(() => window.torBridge?.artiBridge, 'torbridge-ready', 10_000);
                if (!ok) throw new Error('TorBridge did not initialise within 10 s');
            }

            // ── Wait for kernel (often already done) ──────────────────────────
            dialing.step('kernel');
            const { exit: wasmExit } = await kernelLoadPromise;

            // Wait for wanix-ready; fail immediately if the WASM process exits
            // before signalling ready (e.g. Go panic / log.Fatal at startup).
            const kernelReady = await Promise.race([
                waitFor(() => _wasmBooted, 'wanix-ready', 15_000),
                wasmExit.then(() => false),
            ]);
            if (!kernelReady) {
                // Give the kernel 2 s to exit and fill outputBuf before we give up.
                // If it never exits (alive-but-stuck), resolve with what we have.
                const sentinel = { code: -1, output: '' };
                const { code, output } = await Promise.race([
                    wasmExit,
                    new Promise(r => setTimeout(() => r(sentinel), 2_000)),
                ]);
                // Show the last ≤10 non-empty lines of Go output (log, panic) in the terminal.
                const lines = output.split('\n').filter(l => l.trim()).slice(-10);
                if (lines.length) termWriteln(`\r\n\x1b[2;31m${lines.join('\r\n')}\x1b[0m`);
                const exitMsg = code > 0
                    ? `Kernel exit ${code} — see output above`
                    : code === 0
                        ? 'Kernel stopped before ready'
                        : 'Kernel did not start within 15 s';
                throw new Error(exitMsg);
            }
            termWriteln(`\x1b[1;32m${t('boot.kernel_ready')}\x1b[0m`);

            // Set up VFS handle
            await setupVFS();

            // ── Connection phase (connectTor manages modal actions internally) ──
            dialing.step('snowflake');
            await connectTor(userConfig);

            // "You've got Tor!" moment — complete() animates then hides modal
            await dialing.complete();

            // Start interactive shell; re-fit in case layout settled after WASM boot
            startShell();
            fitAddon?.fit();

        } catch (err) {
            const msg = err.message || String(err);
            if (msg === 'Cancelled') {
                termWriteln(`\r\n\x1b[1;33mConnection cancelled.\x1b[0m`);
                // connectTor already set idle state and wired Retry/Reconfigure actions
                startShell();
                fitAddon?.fit();
            } else {
                dialing?.error(msg);
                termWriteln(`\r\n\x1b[1;31m${t('boot.error', { msg })}\x1b[0m`);
                window.__oshUI?.setState?.('error');
                console.error('[Boot] fatal:', err);
            }
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
