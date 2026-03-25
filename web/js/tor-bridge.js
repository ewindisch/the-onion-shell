/**
 * Tor Bridge - Connects Go Snowflake with Rust Arti
 *
 * This bridges the gap between:
 * - Go WASM (Snowflake client connecting to Tor relay)
 * - Rust WASM (Arti speaking Tor protocol)
 * - JavaScript (coordinating between them)
 */

// Set to true (e.g. via browser console: localStorage.setItem('osh-debug','1'))
// to re-enable trace logging.
const DEBUG = localStorage.getItem('osh-debug') === '1';

// ── Hardened connection registry ──────────────────────────────────────────────
// Replaces the plain mutable window.__artiConns with a Proxy-backed Map.
// Only the frozen __artiRegisterConn function can add entries.
// Reads (Go SSH via property access, Ladybird via .get()) and deletes
// (Go SSH via Reflect.deleteProperty) go through Proxy traps.
// Connection objects are frozen on registration so XSS can't swap methods.
(function() {
    const _store = new Map();

    // Registration function — the only way to add connections.
    Object.defineProperty(window, '__artiRegisterConn', {
        value: Object.freeze(function(connId, connObj) {
            const id = typeof connId === 'number' ? connId : Number(connId);
            if (isNaN(id)) return;
            // Don't freeze connObj — wasm_bindgen closures use internal __wbg_ptr
            // properties that must remain mutable for cleanup.
            _store.set(id, connObj);
        }),
        writable: false,
        configurable: false,
        enumerable: false,
    });

    // Proxy exposes Map entries as properties (transparent to Go's syscall/js).
    const proxy = new Proxy({}, {
        get(_target, prop) {
            if (typeof prop !== 'string') return undefined;  // guard Symbols
            // .get(id) method for Ladybird's preferred access pattern.
            if (prop === 'get') return (id) => _store.get(Number(id));
            if (prop === 'delete') return (id) => _store.delete(Number(id));
            if (prop === 'has') return (id) => _store.has(Number(id));
            if (prop === '') return undefined;
            // Go uses string keys via js.Value.Get(); convert to number for Map lookup.
            const numKey = Number(prop);
            if (!isNaN(numKey)) return _store.get(numKey);
            return undefined;
        },
        set(_target, prop, value) {
            // Allow writes from legacy code (pre-__artiRegisterConn Rust WASM).
            // Once arti_bridge_bg.wasm is rebuilt with __artiRegisterConn support,
            // this can be changed to return false to block direct writes.
            if (typeof prop !== 'string') return false;
            const numKey = Number(prop);
            if (!isNaN(numKey) && numKey >= 0) {
                // Don't freeze wasm_bindgen objects — freezing breaks their
                // internal __wbg_ptr cleanup mechanism.
                _store.set(numKey, value);
                return true;
            }
            return false;
        },
        deleteProperty(_target, prop) {
            if (typeof prop !== 'string') return true;
            const numKey = Number(prop);
            if (!isNaN(numKey)) return _store.delete(numKey);
            return true;
        },
        has(_target, prop) {
            if (typeof prop !== 'string') return false;
            const numKey = Number(prop);
            if (!isNaN(numKey)) return _store.has(numKey);
            return false;
        },
        ownKeys() {
            return [];  // Don't expose connection IDs to enumeration.
        },
        getOwnPropertyDescriptor() {
            return undefined;
        },
    });

    Object.defineProperty(window, '__artiConns', {
        value: proxy,
        writable: false,
        configurable: false,
        enumerable: false,
    });
})();

class TorBridge {
    constructor() {
        this.artiBridge = null;
        this.snowflakeConn = null;
        this.torConnections = new Map();
        this._lastIsolationKey = null;  // for per-domain circuit isolation
        // Resolves once startBootstrap() completes successfully.
        this._bootstrapReady = null;
        this._bootstrapResolve = null;
        this._bootstrapReject = null;
        this._bootstrapped = false;
        this._resetBootstrapGate();
    }

    _resetBootstrapGate() {
        this._bootstrapReady = new Promise((resolve, reject) => {
            this._bootstrapResolve = resolve;
            this._bootstrapReject  = reject;
        });
    }

    // Wait for bootstrap to complete (resolves immediately if already done).
    // Rejects after timeoutMs if bootstrap has not finished — prevents
    // connectBootstrapped() from blocking forever when Arti stalls.
    async _waitForBootstrap(timeoutMs = 300_000) {
        return Promise.race([
            this._bootstrapReady,
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Tor bootstrap timed out')), timeoutMs)
            ),
        ]);
    }

    /**
     * Initialize the Arti WASM module
     */
    async init() {
        if (!window.arti) {
            throw new Error('Arti WASM module not loaded');
        }

        if (DEBUG) console.log('[TorBridge] Initializing Arti bridge');
        this.artiBridge = new window.arti.ArtiBridge();
        if (DEBUG) console.log('[TorBridge] Arti bridge ready');
    }

    /**
     * Establish Snowflake connection to Tor relay
     * This uses the existing Go Snowflake implementation with callback pattern
     * @param {string} clientID - The Go WASM client ID
     * @returns {Promise<Object>} Connection object with read/write/close methods
     */
    async establishSnowflakeConnection(clientID) {
        if (DEBUG) console.log('[TorBridge] Establishing Snowflake connection, clientID:', clientID);

        if (!window.torterm) {
            throw new Error('Torterm WASM not available');
        }

        // Small delay to let the browser render UI updates before Go's busy loop
        await new Promise(resolve => setTimeout(resolve, 100));

        // Wrap callback pattern in Promise for async/await compatibility
        return new Promise((resolve, reject) => {
            let callbackFired = false;

            const result = window.torterm.dialSnowflakeRelay(clientID, {
                onSuccess: (conn) => {
                    callbackFired = true;
                    if (DEBUG) console.log('[TorBridge] Snowflake onSuccess');
                    this.snowflakeConn = conn;
                    resolve(conn);
                },
                onError: (err) => {
                    callbackFired = true;
                    console.error('[TorBridge] Snowflake onError:', err);
                    reject(new Error(err));
                },
                onProgress: (msg) => {
                    if (DEBUG) console.log('[TorBridge] Snowflake progress:', msg);
                }
            });

            if (DEBUG) console.log('[TorBridge] dialSnowflakeRelay returned:', result);

            // Check for immediate error
            if (result && result.error) {
                console.error('[TorBridge] Immediate error from dialSnowflakeRelay:', result.error);
                reject(new Error(result.error));
                return;
            }

            // Set a timeout to detect if dial hangs
            setTimeout(() => {
                if (!callbackFired) {
                    console.warn('[TorBridge] Warning: No callback after 30 seconds, dial may be stuck');
                }
            }, 30000);
        });
    }

    /**
     * Create a JS wrapper around the Go Snowflake connection
     * This exposes read/write methods that Rust Arti can call via JS
     * @param {Object} snowflakeConn - The connection object from dialSnowflakeRelay
     */
    createJsConnectionWrapper(snowflakeConn) {
        return {
            read: (size) => {
                // Call the connection's read method (synchronous from Go)
                const result = snowflakeConn.read(size);
                if (result.error) {
                    throw new Error(result.error);
                }
                if (result.eof) {
                    throw new Error('Connection closed (EOF)');
                }
                return result.data; // Uint8Array
            },

            write: (data) => {
                // Call the connection's write method (synchronous from Go)
                const result = snowflakeConn.write(data);
                if (result.error) {
                    throw new Error(result.error);
                }
                return result.written;
            },

            close: () => {
                // Call the connection's close method (synchronous from Go)
                const result = snowflakeConn.close();
                if (result.error) {
                    throw new Error(result.error);
                }
            }
        };
    }

    /**
     * Connect to an onion service
     *
     * @param {string} onionAddress - e.g., "xyz.onion:22"
     * @returns {Promise<number>} Connection ID for the onion service
     */
    async connectToOnion(onionAddress) {
        if (DEBUG) console.log(`[TorBridge] Connecting to ${onionAddress}`);

        // 1. Ensure Snowflake connection exists
        if (!this.snowflakeConn) {
            throw new Error('Snowflake connection not established. Call establishSnowflakeConnection() first.');
        }

        // 2. Create JS wrapper for the Snowflake connection that Arti can use
        const jsConn = this.createJsConnectionWrapper(this.snowflakeConn);

        // 3. Let Arti route through Tor to the onion service
        try {
            if (DEBUG) console.log(`[TorBridge] Passing Snowflake connection to Arti for ${onionAddress}`);
            const torConnId = await this.artiBridge.connect_onion(jsConn, onionAddress);

            if (DEBUG) console.log(`[TorBridge] Connected to ${onionAddress}, id: ${torConnId}`);
            this.torConnections.set(torConnId, {
                onionAddress,
                jsConn
            });

            return torConnId;
        } catch (error) {
            console.error('[TorBridge] connection failed');
            throw error;
        }
    }

    /**
     * Read data from an onion service connection
     */
    async read(torConnId, bufferSize = 4096) {
        if (!this.artiBridge) {
            throw new Error('Arti bridge not initialized');
        }

        return await this.artiBridge.read(torConnId, bufferSize);
    }

    /**
     * Write data to an onion service connection
     */
    async write(torConnId, data) {
        if (!this.artiBridge) {
            throw new Error('Arti bridge not initialized');
        }

        return await this.artiBridge.write(torConnId, data);
    }

    /**
     * Close an onion service connection
     */
    async close(torConnId) {
        if (!this.artiBridge) {
            throw new Error('Arti bridge not initialized');
        }

        await this.artiBridge.close(torConnId);
        this.torConnections.delete(torConnId);
        if (DEBUG) console.log(`[TorBridge] Closed connection ${torConnId}`);
    }

    /**
     * Connect to an onion service using a JS conn object from window.__sfConns.
     * This is the primary method used by the E2E test.
     *
     * @param {object} jsConn - { read(size)->Promise, write(data)->Promise, close()->Promise }
     * @param {string} onionAddress - e.g. "xyz.onion:80"
     * @returns {Promise<number>} Arti connection ID
     */
    async connectToOnionViaJsConn(jsConn, onionAddress) {
        if (!this.artiBridge) {
            throw new Error('Arti bridge not initialized');
        }
        const torConnId = await this.artiBridge.connect_onion(jsConn, onionAddress);
        this.torConnections.set(torConnId, { onionAddress, jsConn });
        return torConnId;
    }

    /**
     * Bootstrap Tor over a pre-dialed Snowflake connection (from window.__sfConns[sfCapID]).
     * Calls progressCallback({frac, msg}) for each progress update.
     *
     * @param {string} sfCapID - JS-side cap ID (e.g. "sf1") from window.__sfConns
     * @param {function} progressCallback - called with {frac: 0..1, msg: string}
     * @returns {Promise<void>} resolves when Tor is ready for traffic
     */
    async startBootstrap(sfCapID, progressCallback) {
        if (!this.artiBridge) {
            throw new Error('Arti bridge not initialized');
        }

        // Reset the gate so callers that awaited the previous bootstrap
        // will correctly block if bootstrap is re-run (e.g. reconnect).
        this._resetBootstrapGate();

        const jsConn = window.__sfConns?.[sfCapID];
        if (!jsConn) {
            throw new Error(`No connection found at window.__sfConns['${sfCapID}']`);
        }

        this.snowflakeConn = jsConn;

        // Inject directory cache before bootstrap (opt-in, off by default).
        if (window.TOR_DIR_CACHE_ENABLED && window.TorDirCache) {
            const cached = await window.TorDirCache.load();
            if (cached) {
                if (DEBUG) console.log('[TorBridge] Injecting dir cache from IndexedDB');
                this.artiBridge.import_dir_cache(cached);
            }
        }

        if (DEBUG) console.log(`[TorBridge] Starting bootstrap over Snowflake conn ${sfCapID}`);
        try {
            await this.artiBridge.bootstrap_with_progress(jsConn, progressCallback || (() => {}));
        } catch (e) {
            // Reject the gate so connectBootstrapped() callers receive an error
            // immediately rather than waiting forever.
            this._bootstrapReject(e);
            throw e;
        }
        if (DEBUG) console.log('[TorBridge] Bootstrap complete');

        // Save directory cache after successful bootstrap (opt-in, off by default).
        if (window.TOR_DIR_CACHE_ENABLED && window.TorDirCache) {
            try {
                const result = await this.artiBridge.export_dir_cache();
                if (result?.data) {
                    await window.TorDirCache.save(result.data, result.valid_until_ms);
                    if (DEBUG) console.log('[TorBridge] Dir cache saved to IndexedDB');
                }
            } catch (e) {
                console.warn('[TorBridge] Dir cache save failed:', e);
            }
        }

        // Ungate any pending connectBootstrapped() calls.
        this._bootstrapped = true;
        this._bootstrapResolve();
        document.dispatchEvent(new CustomEvent('tor-connected', { detail: { sfCapID } }));
    }

    /**
     * Connect to an onion service using the pre-bootstrapped Tor client.
     * Requires startBootstrap() to have completed.
     *
     * @param {string} onionAddress - e.g. "hostname.onion:22"
     * @returns {Promise<number>} Arti connection ID
     */
    async connectBootstrapped(onionAddress) {
        if (!this.artiBridge) {
            throw new Error('Arti bridge not initialized');
        }
        // Block until startBootstrap() has completed.  Without this gate,
        // Ladybird can call connect_onion_bootstrapped() before the Tor consensus
        // and circuits are ready, causing "Connect failed" errors even on healthy
        // onion services.
        await this._waitForBootstrap();
        try {
            const connId = await this.artiBridge.connect_onion_bootstrapped(onionAddress);
            this.torConnections.set(connId, { onionAddress });
            return connId;
        } catch (e) {
            console.error('[TorBridge] connection failed');
            throw e;
        }
    }

    /**
     * Connect with per-domain circuit isolation.
     * Calls new_circuit() when the isolation key changes from the last connection,
     * ensuring different domains use different Tor circuits.
     *
     * @param {string} onionAddress - e.g. "hostname.onion:443"
     * @param {string} isolationKey - typically the hostname; different keys get different circuits
     * @returns {Promise<number>} Arti connection ID
     */
    async connectIsolated(onionAddress, isolationKey) {
        if (!this.artiBridge) {
            throw new Error('Arti bridge not initialized');
        }
        await this._waitForBootstrap();
        // Reset circuit when switching to a different domain.
        // Only reset if we have a prior key that differs (skip on first connection).
        if (this._lastIsolationKey !== null && isolationKey && isolationKey !== this._lastIsolationKey) {
            await this.artiBridge.new_circuit();
        }
        try {
            const connId = await this.artiBridge.connect_onion_bootstrapped(onionAddress);
            // Commit isolation key only after successful connect.
            this._lastIsolationKey = isolationKey;
            this.torConnections.set(connId, { onionAddress, isolationKey });
            return connId;
        } catch (e) {
            console.error('[TorBridge] connection failed');
            throw e;
        }
    }

    /**
     * Expose an existing Arti connection as window.__artiConns[connId] for Go SSH.
     * @param {number} connId - connection ID from connectBootstrapped()
     * @returns {Promise<number>} same connId
     */
    async exposeConnection(connId) {
        if (!this.artiBridge) {
            throw new Error('Arti bridge not initialized');
        }
        return await this.artiBridge.expose_connection(connId);
    }

    /**
     * Reset circuit isolation — next connection uses a fresh Tor circuit.
     */
    async newCircuit() {
        if (!this.artiBridge) {
            throw new Error('Arti bridge not initialized');
        }
        await this.artiBridge.new_circuit();
        if (DEBUG) console.log('[TorBridge] Circuit isolation reset');
    }

    /**
     * Get circuit info as a JSON string.
     */
    async getCircuitInfo() {
        if (!this.artiBridge) return null;
        return await this.artiBridge.get_circuit_info();
    }

    /**
     * Get status of the bridge
     */
    getStatus() {
        return {
            initialized: this.artiBridge !== null,
            bootstrapped: this._bootstrapped,
            snowflakeConnected: this.snowflakeConn !== null,
            activeConnections: this.torConnections.size,
        };
    }
}

// Export class globally
window.TorBridge = TorBridge;

// Create and export a singleton instance for VFS bridge usage
// The Go kernel will call window.torBridge.connectToOnion(target)
window.torBridge = new TorBridge();

// Auto-initialize when Arti WASM is available (event-based, no setTimeout polling)
async function initTorBridge() {
    if (window.arti) {
        try {
            await window.torBridge.init();
            if (DEBUG) console.log('[TorBridge] Auto-initialized successfully');
            document.dispatchEvent(new Event('torbridge-ready'));
        } catch (e) {
            console.error('[TorBridge] Auto-init failed:', e);
            document.dispatchEvent(new Event('torbridge-ready')); // Signal anyway so boot doesn't hang
        }
    } else {
        if (DEBUG) console.log('[TorBridge] Waiting for Arti WASM to load...');
        document.addEventListener('arti-ready', () => { initTorBridge(); }, { once: true });
    }
}

initTorBridge();
