/**
 * TorDirCache — IndexedDB-backed Tor directory snapshot cache.
 *
 * Stores a single "current" record containing the serialized Arti MemoryStore
 * snapshot (consensuses + authcerts + microdescriptors).  On warm load, the
 * snapshot is injected before bootstrap so Arti only needs to download a
 * consensus diff instead of the full microdescriptor set (~4200 records).
 *
 * Opt-in only.  Enable by setting:
 *   window.TOR_DIR_CACHE_ENABLED = true;
 * before tor-bridge.js initializes.
 *
 * TTL is 24 h from save time (not from Tor's valid_until), which keeps the
 * record alive long enough for the directory server diff window.
 *
 * Forensic note: this IndexedDB record proves Tor usage and approximate visit
 * time.  Acceptable for the reverse-edge-proxy DDoS-mitigation use case where
 * the HTTPS request is already logged externally.
 *
 * Guard node safety: the snapshot contains only public directory data
 * (consensus + microdescriptors + authority certs).  Guard node selection
 * lives in a separate Arti struct (TestingStateMgr) and is never included.
 */
class TorDirCache {
    static DB_NAME    = 'osh-dir-cache';
    static STORE_NAME = 'snapshots';
    static SCHEMA_VER = 1;          // must match CACHE_SCHEMA_VER in memory.rs
    static TTL_MS     = 86_400_000; // 24 h — covers full consensus-diff window

    /** @returns {Promise<IDBDatabase>} */
    async _open() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(TorDirCache.DB_NAME, 1);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(TorDirCache.STORE_NAME)) {
                    db.createObjectStore(TorDirCache.STORE_NAME, { keyPath: 'key' });
                }
            };
            req.onsuccess = (e) => resolve(e.target.result);
            req.onerror   = (e) => reject(e.target.error);
        });
    }

    /** @param {IDBDatabase} db @param {string} key @returns {Promise<any>} */
    async _get(db, key) {
        return new Promise((resolve, reject) => {
            const tx  = db.transaction(TorDirCache.STORE_NAME, 'readonly');
            const req = tx.objectStore(TorDirCache.STORE_NAME).get(key);
            req.onsuccess = (e) => resolve(e.target.result ?? null);
            req.onerror   = (e) => reject(e.target.error);
        });
    }

    /** @param {IDBDatabase} db @param {any} record @returns {Promise<void>} */
    async _put(db, record) {
        return new Promise((resolve, reject) => {
            const tx  = db.transaction(TorDirCache.STORE_NAME, 'readwrite');
            const req = tx.objectStore(TorDirCache.STORE_NAME).put(record);
            req.onsuccess = () => resolve();
            req.onerror   = (e) => reject(e.target.error);
        });
    }

    /** @param {IDBDatabase} db @param {string} key @returns {Promise<void>} */
    async _delete(db, key) {
        return new Promise((resolve, reject) => {
            const tx  = db.transaction(TorDirCache.STORE_NAME, 'readwrite');
            const req = tx.objectStore(TorDirCache.STORE_NAME).delete(key);
            req.onsuccess = () => resolve();
            req.onerror   = (e) => reject(e.target.error);
        });
    }

    /**
     * Load the cached snapshot.
     * Returns a Uint8Array or null.  Discards stale or schema-mismatched records.
     * @returns {Promise<Uint8Array|null>}
     */
    async load() {
        try {
            const db  = await this._open();
            const rec = await this._get(db, 'current');
            if (!rec) return null;
            if (rec.schema_ver !== TorDirCache.SCHEMA_VER) {
                await this.clear();
                return null;
            }
            if (Date.now() > rec.timestamp_ms + TorDirCache.TTL_MS) {
                await this.clear();
                return null;
            }
            return rec.data; // Uint8Array
        } catch (e) {
            console.warn('[TorDirCache] load error:', e);
            return null;
        }
    }

    /**
     * Save a snapshot.
     * @param {Uint8Array} uint8array
     * @param {number} valid_until_ms  Tor's earliest valid_until (informational only; TTL uses timestamp_ms)
     * @returns {Promise<void>}
     */
    async save(uint8array, valid_until_ms) {
        try {
            const db = await this._open();
            await this._put(db, {
                key:           'current',
                schema_ver:    TorDirCache.SCHEMA_VER,
                timestamp_ms:  Date.now(),
                valid_until_ms,
                data:          uint8array,
            });
        } catch (e) {
            console.warn('[TorDirCache] save error:', e);
        }
    }

    /**
     * Delete the cached snapshot.
     * @returns {Promise<void>}
     */
    async clear() {
        try {
            const db = await this._open();
            await this._delete(db, 'current');
        } catch (e) {
            console.warn('[TorDirCache] clear error:', e);
        }
    }
}

window.TorDirCache = new TorDirCache();
