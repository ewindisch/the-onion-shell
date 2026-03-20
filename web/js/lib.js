/**
 * lib.js - Pure utility functions for Osh boot, exported as ES module.
 *
 * These functions are also used by boot.js (loaded as a non-module script).
 * Exporting here enables unit testing without a browser environment.
 */

/**
 * createPortConn wraps a MessagePort with a read/write interface for Go WASM.
 * Go calls read(buffer) and write(buffer), expecting Promises.
 * Returns a plain object so syscall/js can access methods directly.
 *
 * @param {MessagePort} port
 * @returns {{ read: function, write: function, close: function }}
 */
export function createPortConn(port) {
    const readBuffer = [];   // Queue of Uint8Arrays received
    const readWaiters = [];  // Queue of pending read resolvers
    let closed = false;

    function onData(chunk) {
        if (readWaiters.length > 0) {
            const waiter = readWaiters.shift();
            waiter.resolve(chunk);
        } else {
            readBuffer.push(chunk);
        }
    }

    port.onmessage = (event) => {
        const data = event.data;
        if (data instanceof ArrayBuffer) {
            onData(new Uint8Array(data));
        } else if (data instanceof Uint8Array) {
            onData(data);
        } else if (data && data.buffer) {
            onData(new Uint8Array(data.buffer));
        }
    };

    port.start();

    return {
        /**
         * read(buffer) - fills buffer with incoming data.
         * Returns Promise<number | null> — null means EOF/closed.
         */
        read(buffer) {
            return new Promise((resolve, reject) => {
                if (closed) {
                    resolve(null);
                    return;
                }

                if (readBuffer.length > 0) {
                    const chunk = readBuffer.shift();
                    const toCopy = Math.min(chunk.length, buffer.length);
                    buffer.set(chunk.subarray(0, toCopy));
                    if (chunk.length > toCopy) {
                        readBuffer.unshift(chunk.subarray(toCopy));
                    }
                    resolve(toCopy);
                } else {
                    readWaiters.push({
                        resolve: (chunk) => {
                            if (chunk === null) {
                                resolve(null); // EOF/closed
                                return;
                            }
                            const toCopy = Math.min(chunk.length, buffer.length);
                            buffer.set(chunk.subarray(0, toCopy));
                            if (chunk.length > toCopy) {
                                readBuffer.unshift(chunk.subarray(toCopy));
                            }
                            resolve(toCopy);
                        },
                        reject,
                    });
                }
            });
        },

        /**
         * write(buffer) - sends buffer via postMessage.
         * Returns Promise<number> — bytes written.
         */
        write(buffer) {
            return new Promise((resolve, reject) => {
                if (closed) {
                    reject(new Error('connection closed'));
                    return;
                }
                try {
                    const copy = new Uint8Array(buffer.length);
                    copy.set(buffer);
                    port.postMessage(copy.buffer, [copy.buffer]);
                    resolve(buffer.length);
                } catch (e) {
                    reject(e);
                }
            });
        },

        close() {
            closed = true;
            while (readWaiters.length > 0) {
                const waiter = readWaiters.shift();
                waiter.resolve(null);
            }
            port.close();
        },
    };
}

/**
 * waitFor polls a condition using event-based notification plus rAF polling.
 *
 * @param {function(): boolean} check - Returns true when condition is met
 * @param {string} eventName - DOM event that may signal the condition changed
 * @param {number} timeoutMs - 0 means no timeout
 * @param {EventTarget} target - event target (defaults to document)
 * @returns {Promise<boolean>} true if met, false if timed out
 */
export function waitFor(check, eventName, timeoutMs = 0, target = globalThis.document) {
    return new Promise(resolve => {
        if (check()) {
            resolve(true);
            return;
        }

        let resolved = false;
        let timeoutId = null;

        const handler = () => {
            if (resolved) return;
            if (check()) {
                resolved = true;
                target.removeEventListener(eventName, handler);
                if (timeoutId) clearTimeout(timeoutId);
                resolve(true);
            }
        };

        target.addEventListener(eventName, handler);

        const poll = () => {
            if (resolved) return;
            if (check()) {
                handler();
            } else {
                requestAnimationFrame(poll);
            }
        };
        requestAnimationFrame(poll);

        if (timeoutMs > 0) {
            timeoutId = setTimeout(() => {
                if (!resolved) {
                    resolved = true;
                    target.removeEventListener(eventName, handler);
                    resolve(false);
                }
            }, timeoutMs);
        }
    });
}
