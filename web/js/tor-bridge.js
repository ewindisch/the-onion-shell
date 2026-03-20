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

class TorBridge {
    constructor() {
        this.artiBridge = null;
        this.snowflakeConn = null;
        this.torConnections = new Map();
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
            console.error(`[TorBridge] Failed to connect to ${onionAddress}:`, error);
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
        await this.artiBridge.bootstrap_with_progress(jsConn, progressCallback || (() => {}));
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
        const connId = await this.artiBridge.connect_onion_bootstrapped(onionAddress);
        this.torConnections.set(connId, { onionAddress });
        return connId;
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
            snowflakeConnected: this.snowflakeConn !== null,
            activeConnections: this.torConnections.size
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
