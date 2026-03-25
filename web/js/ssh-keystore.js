/**
 * ssh-keystore.js — Encrypted SSH key persistence via IndexedDB.
 *
 * Keys are encrypted with AES-256-GCM using a key derived from the user's
 * passphrase via PBKDF2 (SHA-256, 210 000 iterations).  The passphrase is
 * never stored.  Record keys are truncated SHA-256 fingerprints of the
 * public key — not linkable to destinations.
 *
 * Record shape:
 *   { id, label, encrypted, salt, iv, createdAt }
 *   - encrypted: ArrayBuffer (AES-256-GCM ciphertext of raw PEM bytes)
 *   - salt: Uint8Array(32) for PBKDF2
 *   - iv: Uint8Array(12) for AES-GCM
 */

(function () {
    'use strict';

    const DB_NAME    = 'osh-keystore';
    const DB_VERSION = 1;
    const STORE_NAME = 'keys';
    const PBKDF2_ITERATIONS = 210_000;

    class SshKeystore {
        constructor() {
            this._db = null;
            this._available = null; // cached availability probe
        }

        /**
         * Check whether IndexedDB is usable. Result is cached after first probe.
         * Returns false on private/restricted contexts that block IDB.
         */
        async available() {
            if (this._available !== null) return this._available;
            try {
                await this._open();
                this._available = true;
            } catch (_) {
                this._available = false;
            }
            return this._available;
        }

        /** Open (or create) the IndexedDB database. */
        _open() {
            if (this._db) return Promise.resolve(this._db);
            return new Promise((resolve, reject) => {
                const req = indexedDB.open(DB_NAME, DB_VERSION);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(STORE_NAME)) {
                        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
                    }
                };
                req.onsuccess = () => { this._db = req.result; resolve(this._db); };
                req.onerror   = () => reject(req.error);
            });
        }

        /** Derive an AES-256-GCM CryptoKey from passphrase + salt. */
        async _deriveKey(passphrase, salt) {
            const enc = new TextEncoder();
            const baseKey = await crypto.subtle.importKey(
                'raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']
            );
            return crypto.subtle.deriveKey(
                { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
                baseKey,
                { name: 'AES-GCM', length: 256 },
                false,
                ['encrypt', 'decrypt']
            );
        }

        /**
         * Save an encrypted key to IndexedDB.
         * @param {string} id       - Key ID (hex fingerprint from Go keymgr)
         * @param {string} label    - User-chosen label/comment
         * @param {string} passphrase - Encryption passphrase (never stored)
         * @param {Uint8Array} pemBytes - Raw PEM private key bytes
         */
        async save(id, label, passphrase, pemBytes) {
            const salt = crypto.getRandomValues(new Uint8Array(32));
            const iv   = crypto.getRandomValues(new Uint8Array(12));
            const key  = await this._deriveKey(passphrase, salt);
            const encrypted = await crypto.subtle.encrypt(
                { name: 'AES-GCM', iv },
                key,
                pemBytes
            );

            const db = await this._open();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).put({
                    id,
                    label: label || '',
                    encrypted,
                    salt,
                    iv,
                    createdAt: new Date().toISOString(),
                });
                tx.oncomplete = resolve;
                tx.onerror    = () => reject(tx.error);
            });
        }

        /**
         * Load and decrypt a key from IndexedDB.
         * @param {string} id - Key ID
         * @param {string} passphrase - Decryption passphrase
         * @returns {Promise<Uint8Array>} Decrypted PEM bytes
         */
        async load(id, passphrase) {
            const db = await this._open();
            const record = await new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readonly');
                const req = tx.objectStore(STORE_NAME).get(id);
                req.onsuccess = () => resolve(req.result);
                req.onerror   = () => reject(req.error);
            });
            if (!record) throw new Error(`Key ${id} not found in keystore`);

            const key = await this._deriveKey(passphrase, record.salt);
            try {
                const decrypted = await crypto.subtle.decrypt(
                    { name: 'AES-GCM', iv: record.iv },
                    key,
                    record.encrypted
                );
                return new Uint8Array(decrypted);
            } catch (_) {
                throw new Error('Wrong passphrase');
            }
        }

        /**
         * Save a hardware (WebAuthn) key to IndexedDB.
         * Encrypts the credentialId; stores publicKeySSH in cleartext (public info).
         * @param {string} id - Key ID
         * @param {string} label - User-chosen label/comment
         * @param {string} passphrase - Encryption passphrase
         * @param {Uint8Array} credentialIdBytes - WebAuthn credential ID
         * @param {string} publicKeySSH - authorized_keys format public key
         */
        async saveHardware(id, label, passphrase, credentialIdBytes, publicKeySSH) {
            const salt = crypto.getRandomValues(new Uint8Array(32));
            const iv   = crypto.getRandomValues(new Uint8Array(12));
            const key  = await this._deriveKey(passphrase, salt);
            const encrypted = await crypto.subtle.encrypt(
                { name: 'AES-GCM', iv },
                key,
                credentialIdBytes
            );

            const db = await this._open();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).put({
                    id,
                    label: label || '',
                    hardware: true,
                    encrypted,
                    publicKeySSH,
                    salt,
                    iv,
                    createdAt: new Date().toISOString(),
                });
                tx.oncomplete = resolve;
                tx.onerror    = () => reject(tx.error);
            });
        }

        /**
         * Load and decrypt a hardware key's credentialId from IndexedDB.
         * @param {string} id - Key ID
         * @param {string} passphrase - Decryption passphrase
         * @returns {Promise<{credentialId: Uint8Array, publicKeySSH: string}>}
         */
        async loadHardware(id, passphrase) {
            const db = await this._open();
            const record = await new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readonly');
                const req = tx.objectStore(STORE_NAME).get(id);
                req.onsuccess = () => resolve(req.result);
                req.onerror   = () => reject(req.error);
            });
            if (!record) throw new Error(`Key ${id} not found in keystore`);
            if (!record.hardware) throw new Error(`Key ${id} is not a hardware key`);

            const key = await this._deriveKey(passphrase, record.salt);
            try {
                const decrypted = await crypto.subtle.decrypt(
                    { name: 'AES-GCM', iv: record.iv },
                    key,
                    record.encrypted
                );
                return {
                    credentialId: new Uint8Array(decrypted),
                    publicKeySSH: record.publicKeySSH,
                };
            } catch (_) {
                throw new Error('Wrong passphrase');
            }
        }

        /**
         * List all stored key metadata (no decryption).
         * @returns {Promise<Array<{id, label, hardware, publicKeySSH, createdAt}>>}
         */
        async list() {
            const db = await this._open();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readonly');
                const req = tx.objectStore(STORE_NAME).getAll();
                req.onsuccess = () => {
                    resolve((req.result || []).map(r => ({
                        id: r.id,
                        label: r.label,
                        hardware: !!r.hardware,
                        publicKeySSH: r.publicKeySSH || '',
                        createdAt: r.createdAt,
                    })));
                };
                req.onerror = () => reject(req.error);
            });
        }

        /**
         * Delete a key from IndexedDB.
         * @param {string} id - Key ID
         */
        async delete(id) {
            const db = await this._open();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).delete(id);
                tx.oncomplete = resolve;
                tx.onerror    = () => reject(tx.error);
            });
        }
    }

    window.SshKeystore = new SshKeystore();
}());
