/**
 * tor-bridge-module.js - TorBridge class as a pure ES module for testing.
 *
 * This file exports only the class with no side effects (no window globals,
 * no auto-init). The browser entry point (tor-bridge.js) wraps this.
 */

export class TorBridge {
    constructor() {
        this.artiBridge = null;
        this.snowflakeConn = null;
        this.torConnections = new Map();
    }

    /**
     * Initialize the Arti WASM module.
     * @param {object} artiModule - object with ArtiBridge constructor (window.arti in browser)
     */
    async init(artiModule) {
        const arti = artiModule ?? (typeof globalThis !== 'undefined' ? globalThis.arti : undefined);
        if (!arti) {
            throw new Error('Arti WASM module not loaded');
        }
        this.artiBridge = new arti.ArtiBridge();
    }

    /**
     * Establish Snowflake connection to Tor relay.
     * @param {string} clientID - Go WASM client ID
     * @returns {Promise<object>} Connection object with read/write/close
     */
    async establishSnowflakeConnection(clientID) {
        const torterm = typeof globalThis !== 'undefined' ? globalThis.torterm : undefined;
        if (!torterm) {
            throw new Error('Torterm WASM not available');
        }

        await new Promise(resolve => setTimeout(resolve, 100));

        return new Promise((resolve, reject) => {
            let callbackFired = false;

            const result = torterm.dialSnowflakeRelay(clientID, {
                onSuccess: (conn) => {
                    callbackFired = true;
                    this.snowflakeConn = conn;
                    resolve(conn);
                },
                onError: (err) => {
                    callbackFired = true;
                    reject(new Error(err));
                },
                onProgress: () => {},
            });

            if (result && result.error) {
                reject(new Error(result.error));
                return;
            }

            setTimeout(() => {
                if (!callbackFired) {
                    console.warn('[TorBridge] No callback after 30s, dial may be stuck');
                }
            }, 30000);
        });
    }

    /**
     * Create a JS wrapper around the Go Snowflake connection.
     * @param {object} snowflakeConn - connection object from dialSnowflakeRelay
     */
    createJsConnectionWrapper(snowflakeConn) {
        return {
            read: (size) => {
                const result = snowflakeConn.read(size);
                if (result.error) throw new Error(result.error);
                if (result.eof) throw new Error('Connection closed (EOF)');
                return result.data;
            },
            write: (data) => {
                const result = snowflakeConn.write(data);
                if (result.error) throw new Error(result.error);
                return result.written;
            },
            close: () => {
                const result = snowflakeConn.close();
                if (result.error) throw new Error(result.error);
            },
        };
    }

    /**
     * Connect to an onion service using a JS conn object from window.__sfConns.
     *
     * Called by Go's tor capability when target is "snowflake:N:host.onion:22".
     * The jsConn object exposes Promise-based read/write/close that Arti handles natively.
     *
     * @param {object} jsConn - { read(size)->Promise<Uint8Array>, write(data)->Promise<number>, close()->Promise<void> }
     * @param {string} onionAddress - e.g. "xyz.onion:22"
     * @returns {Promise<number>} Arti connection ID
     */
    async connectToOnionViaJsConn(jsConn, onionAddress) {
        if (!this.artiBridge) {
            throw new Error('Arti bridge not initialized');
        }
        try {
            const torConnId = await this.artiBridge.connect_onion(jsConn, onionAddress);
            this.torConnections.set(torConnId, { onionAddress, jsConn });
            return torConnId;
        } catch (error) {
            throw error;
        }
    }

    /**
     * Connect to an onion service.
     * @param {string} onionAddress - e.g. "xyz.onion:22"
     * @returns {Promise<number>} connection ID
     */
    async connectToOnion(onionAddress) {
        if (!this.snowflakeConn) {
            throw new Error('Snowflake connection not established. Call establishSnowflakeConnection() first.');
        }

        const jsConn = this.createJsConnectionWrapper(this.snowflakeConn);

        try {
            const torConnId = await this.artiBridge.connect_onion(jsConn, onionAddress);
            this.torConnections.set(torConnId, { onionAddress, jsConn });
            return torConnId;
        } catch (error) {
            throw error;
        }
    }

    /** Read data from an onion service connection. */
    async read(torConnId, bufferSize = 4096) {
        if (!this.artiBridge) throw new Error('Arti bridge not initialized');
        return await this.artiBridge.read(torConnId, bufferSize);
    }

    /** Write data to an onion service connection. */
    async write(torConnId, data) {
        if (!this.artiBridge) throw new Error('Arti bridge not initialized');
        return await this.artiBridge.write(torConnId, data);
    }

    /** Close an onion service connection. */
    async close(torConnId) {
        if (!this.artiBridge) throw new Error('Arti bridge not initialized');
        await this.artiBridge.close(torConnId);
        this.torConnections.delete(torConnId);
    }

    /** Get bridge status. */
    getStatus() {
        return {
            initialized: this.artiBridge !== null,
            snowflakeConnected: this.snowflakeConn !== null,
            activeConnections: this.torConnections.size,
        };
    }
}
