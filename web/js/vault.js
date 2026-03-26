/**
 * vault.js — Encrypted session vault for Osh.
 *
 * The vault stores all persistent state (SSH keys, host key TOFU, connection
 * preferences, Tor directory cache) in a single AES-256-GCM encrypted store
 * in IndexedDB.  Each data category lives on its own "page" — an independently
 * encrypted record with a per-page subkey derived via HKDF from the master key.
 *
 * Key derivation:
 *   passphrase → Argon2id(m=19MiB, t=2, p=1) → passphraseRaw
 *   If WebAuthn: combined = HMAC-SHA256(webauthnRaw, passphraseRaw)
 *   Else:        combined = passphraseRaw
 *   masterKey  = HKDF(combined, "osh-vault-master-v1")
 *   pageKey(n) = HKDF(masterKey, "osh-vault-page-{n}-v1")
 *   metaKey    = HKDF(passphraseRaw, "osh-vault-meta-v1")
 *
 * Consumers receive VaultPage references — never the vault itself.
 * Anonymous mode uses the same VaultPage API but save() is a no-op.
 *
 * Lock = window.location.reload() — zeros all WASM memory, JS state, goroutines.
 */

(function () {
    'use strict';

    const VAULT_DB    = 'osh-vault';
    const VAULT_STORE = 'vault';
    const META_KEY    = 'meta-v1';

    function t(key, params) {
        return window.i18n ? window.i18n.t(key, params) : key;
    }

    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }

    /** Remove all child nodes from an element. */
    function clearChildren(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
    }

    /** Encode a Uint8Array to base64 without spread (safe for large arrays). */
    function toBase64(bytes) {
        let s = '';
        for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
        return btoa(s);
    }

    // ── Crypto helpers ───────────────────────────────────────────────────────

    /** Argon2id via Go WASM. Falls back to PBKDF2 600K if Go kernel not loaded. */
    async function argon2Derive(password, salt) {
        const fn = window.__argon2Derive;
        if (!fn) {
            const enc = new TextEncoder();
            const baseKey = await crypto.subtle.importKey(
                'raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']
            );
            const bits = await crypto.subtle.deriveBits(
                { name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' },
                baseKey, 256
            );
            return new Uint8Array(bits);
        }
        const passB64 = toBase64(new TextEncoder().encode(password));
        const saltB64 = toBase64(salt);
        const resultB64 = fn(passB64, saltB64);
        if (typeof resultB64 === 'string' && resultB64.startsWith('error:')) {
            throw new Error(resultB64);
        }
        return Uint8Array.from(atob(resultB64), c => c.charCodeAt(0));
    }

    /** HKDF-SHA256 deriveBits with an info string. */
    async function hkdfDerive(ikm, info) {
        const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
        const bits = await crypto.subtle.deriveBits(
            { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new TextEncoder().encode(info) },
            key, 256
        );
        return new Uint8Array(bits);
    }

    /** HMAC-SHA256(key, data) — HKDF-Extract for combining two key sources. */
    async function hmacSha256(keyBytes, dataBytes) {
        const key = await crypto.subtle.importKey(
            'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
        );
        const sig = await crypto.subtle.sign('HMAC', key, dataBytes);
        return new Uint8Array(sig);
    }

    /** Import raw 32 bytes as an AES-256-GCM CryptoKey. */
    async function importAesKey(raw) {
        return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    }

    /** AES-256-GCM encrypt. Returns { iv, encrypted }. */
    async function aesEncrypt(key, plaintext) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
        return { iv, encrypted };
    }

    /** AES-256-GCM decrypt. */
    async function aesDecrypt(key, iv, ciphertext) {
        return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    }

    // ── IndexedDB helpers ────────────────────────────────────────────────────

    let _db = null;

    function openDB() {
        if (_db) return Promise.resolve(_db);
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(VAULT_DB, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(VAULT_STORE)) {
                    db.createObjectStore(VAULT_STORE, { keyPath: 'key' });
                }
            };
            req.onsuccess = () => { _db = req.result; resolve(_db); };
            req.onerror = () => reject(new Error('Failed to open vault database'));
        });
    }

    function idbGet(key) {
        return openDB().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(VAULT_STORE, 'readonly');
            const req = tx.objectStore(VAULT_STORE).get(key);
            req.onsuccess = () => resolve(req.result ?? null);
            req.onerror = () => reject(req.error);
        }));
    }

    function idbPut(record) {
        return openDB().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(VAULT_STORE, 'readwrite');
            const req = tx.objectStore(VAULT_STORE).put(record);
            req.onerror = () => reject(req.error);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        }));
    }

    function idbClear() {
        return openDB().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(VAULT_STORE, 'readwrite');
            const req = tx.objectStore(VAULT_STORE).clear();
            req.onerror = () => reject(req.error);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        }));
    }

    // ── VaultPage ────────────────────────────────────────────────────────────

    /**
     * A page is an independently encrypted namespace within the vault.
     * Consumers only receive page references — never the vault itself.
     */
    class VaultPage {
        constructor(name, data, saveFn) {
            this._name = name;
            this._data = data;
            this._save = saveFn;
        }

        get(key)     { return this._data[key] ?? null; }
        set(key, val) { this._data[key] = val; }
        delete(key)  { delete this._data[key]; }
        entries()    { return { ...this._data }; }

        /** Encrypt and persist this page to IndexedDB. No-op in anonymous mode. */
        async save() { await this._save(); }
    }

    // ── OshVault ─────────────────────────────────────────────────────────────

    class OshVault {
        constructor() {
            this.mode = null;
            this._masterKeyRaw = null;
            this._pages = {};
            this._pageKeys = {};
            this._metaKey = null;
            this._meta = null;
        }

        async exists() {
            try {
                return (await idbGet(META_KEY)) !== null;
            } catch (_) {
                return false;
            }
        }

        async create(passphrase, webauthn) {
            const salt = crypto.getRandomValues(new Uint8Array(32));
            const passphraseRaw = await argon2Derive(passphrase, salt);

            let combined;
            if (webauthn) {
                const webauthnRaw = await hkdfDerive(webauthn.prfOutput, 'osh-vault-webauthn-v1');
                combined = await hmacSha256(passphraseRaw, webauthnRaw);
                webauthnRaw.fill(0);
            } else {
                combined = passphraseRaw;
            }

            const masterRaw = await hkdfDerive(combined, 'osh-vault-master-v1');
            const metaKeyRaw = await hkdfDerive(passphraseRaw, 'osh-vault-meta-v1');
            const metaKey = await importAesKey(metaKeyRaw);
            metaKeyRaw.fill(0);
            if (combined !== passphraseRaw) combined.fill(0);
            passphraseRaw.fill(0);

            const meta = { key: META_KEY, ver: 1, salt };

            if (webauthn) {
                const waData = JSON.stringify({
                    credentialId: toBase64(webauthn.credentialId),
                    prfSalt: toBase64(webauthn.prfSalt),
                });
                const waEnc = await aesEncrypt(metaKey, new TextEncoder().encode(waData));
                meta.webauthnIv = waEnc.iv;
                meta.webauthnEncrypted = waEnc.encrypted;
                webauthn.prfOutput.fill(0);
            }

            await idbPut(meta);

            this._masterKeyRaw = masterRaw;
            this._metaKey = metaKey;
            this._meta = meta;
            this._pages = {};
            this._pageKeys = {};
            this.mode = 'vault';

            for (const name of ['keys', 'hosts', 'prefs', 'cache']) {
                this._pages[name] = { data: {}, dirty: true };
                await this._derivePage(name);
                await this._savePage(name);
            }
        }

        async unlock(passphrase) {
            const meta = await idbGet(META_KEY);
            if (!meta) throw new Error(t('vault.wrong_passphrase'));

            const passphraseRaw = await argon2Derive(passphrase, meta.salt);
            const metaKeyRaw = await hkdfDerive(passphraseRaw, 'osh-vault-meta-v1');
            const metaKey = await importAesKey(metaKeyRaw);
            metaKeyRaw.fill(0);

            let webauthnInfo = null;
            if (meta.webauthnEncrypted) {
                try {
                    const plain = await aesDecrypt(metaKey, meta.webauthnIv, meta.webauthnEncrypted);
                    webauthnInfo = JSON.parse(new TextDecoder().decode(plain));
                } catch (_) {
                    passphraseRaw.fill(0);
                    throw new Error(t('vault.wrong_passphrase'));
                }
            }

            let combined;
            if (webauthnInfo) {
                const credentialId = Uint8Array.from(atob(webauthnInfo.credentialId), c => c.charCodeAt(0));
                const prfSalt = Uint8Array.from(atob(webauthnInfo.prfSalt), c => c.charCodeAt(0));
                const prfOutput = await this._getWebAuthnPRF(credentialId, prfSalt);
                const webauthnRaw = await hkdfDerive(prfOutput, 'osh-vault-webauthn-v1');
                combined = await hmacSha256(passphraseRaw, webauthnRaw);
                webauthnRaw.fill(0);
                prfOutput.fill(0);
            } else {
                combined = passphraseRaw;
            }

            const masterRaw = await hkdfDerive(combined, 'osh-vault-master-v1');
            if (combined !== passphraseRaw) combined.fill(0);
            passphraseRaw.fill(0);

            this._masterKeyRaw = masterRaw;
            this._metaKey = metaKey;
            this._meta = meta;
            this._pages = {};
            this._pageKeys = {};

            for (const name of ['keys', 'hosts', 'prefs', 'cache']) {
                await this._derivePage(name);
                const record = await idbGet('page:' + name);
                if (record && record.encrypted) {
                    try {
                        const plain = await aesDecrypt(this._pageKeys[name], record.iv, record.encrypted);
                        this._pages[name] = { data: JSON.parse(new TextDecoder().decode(plain)), dirty: false };
                    } catch (_) {
                        masterRaw.fill(0);
                        this._masterKeyRaw = null;
                        this._pageKeys = {};
                        throw new Error(t('vault.wrong_passphrase'));
                    }
                } else {
                    this._pages[name] = { data: {}, dirty: false };
                }
            }

            this.mode = 'vault';
        }

        startAnonymous() {
            this.mode = 'anonymous';
            this._masterKeyRaw = null;
            this._pages = {};
            this._pageKeys = {};
            this._metaKey = null;
            this._meta = null;
            for (const name of ['keys', 'hosts', 'prefs', 'cache']) {
                this._pages[name] = { data: {}, dirty: false };
            }
        }

        page(name) {
            if (!this._pages[name]) {
                this._pages[name] = { data: {}, dirty: false };
            }
            return new VaultPage(name, this._pages[name].data, () => this._savePage(name));
        }

        async delete() {
            await idbClear();
            this._masterKeyRaw = null;
            this._pages = {};
            this._pageKeys = {};
            this._metaKey = null;
            this._meta = null;
            this.mode = null;
        }

        async _derivePage(name) {
            const raw = await hkdfDerive(this._masterKeyRaw, 'osh-vault-page-' + name + '-v1');
            this._pageKeys[name] = await importAesKey(raw);
            raw.fill(0);
        }

        async _savePage(name) {
            if (this.mode !== 'vault') return;
            const pageKey = this._pageKeys[name];
            if (!pageKey) return;
            const plaintext = new TextEncoder().encode(JSON.stringify(this._pages[name].data));
            const { iv, encrypted } = await aesEncrypt(pageKey, plaintext);
            await idbPut({ key: 'page:' + name, iv, encrypted });
            this._pages[name].dirty = false;
        }

        async _getWebAuthnPRF(credentialId, prfSalt) {
            const assertion = await navigator.credentials.get({
                publicKey: {
                    challenge: crypto.getRandomValues(new Uint8Array(32)),
                    allowCredentials: [{
                        type: 'public-key',
                        id: credentialId.buffer,
                        transports: ['usb', 'ble', 'nfc', 'internal'],
                    }],
                    extensions: { prf: { eval: { first: prfSalt.buffer } } },
                    userVerification: 'discouraged',
                    timeout: 60000,
                },
            });
            const prfResult = assertion.getClientExtensionResults().prf;
            if (!prfResult?.results?.first) {
                throw new Error(t('vault.prf_no_result'));
            }
            return new Uint8Array(prfResult.results.first);
        }
    }

    // ── VaultModal ───────────────────────────────────────────────────────────

    class VaultModal {
        constructor(vault) {
            this._vault = vault;
            this._resolve = null;
            this._backdrop = null;
            this._vaultCard = null;
            this._form = null;
        }

        show() {
            return new Promise(resolve => {
                this._resolve = resolve;
                this._backdrop = this._build();
                document.body.appendChild(this._backdrop);

                // Rebuild modal content on locale change.
                this._localeHandler = () => {
                    if (!this._backdrop) return;
                    const oldModal = this._backdrop.querySelector('.vault-modal');
                    const newBackdrop = this._build();
                    const newModal = newBackdrop.querySelector('.vault-modal');
                    if (oldModal && newModal) {
                        this._backdrop.replaceChild(newModal, oldModal);
                    }
                };
                window.addEventListener('i18n-locale-changed', this._localeHandler);
            });
        }

        _build() {
            const backdrop = el('div', 'vault-backdrop');
            const modal = el('div', 'vault-modal');
            modal.setAttribute('role', 'dialog');
            modal.setAttribute('aria-modal', 'true');

            const header = el('div', 'vault-header');
            header.appendChild(el('div', 'vault-logo', '\u{1F9C5} The Onion Shell'));
            header.appendChild(el('div', 'vault-subtitle', t('vault.subtitle')));
            modal.appendChild(header);

            const cols = el('div', 'vault-cols');

            // Left: Anonymous session
            const anonCard = el('div', 'vault-card vault-card--anon');
            anonCard.appendChild(el('div', 'vault-card-icon', '\u{1F576}\u{FE0F}'));
            anonCard.appendChild(el('div', 'vault-card-name', t('vault.anon_name')));
            anonCard.appendChild(el('div', 'vault-card-note', t('vault.anon_note')));
            const anonBtn = el('button', 'vault-btn vault-btn--green', t('vault.anon_action'));
            anonBtn.addEventListener('click', () => this._onAnonymous());
            anonCard.appendChild(anonBtn);
            cols.appendChild(anonCard);

            // Right: Vault (stacked buttons)
            const vaultCard = el('div', 'vault-card vault-card--vault');
            vaultCard.appendChild(el('div', 'vault-card-icon', '\u{1F510}'));
            this._vaultCard = vaultCard;
            cols.appendChild(vaultCard);

            modal.appendChild(cols);

            // Form area (hidden initially)
            const form = el('div', 'vault-form');
            form.style.display = 'none';
            this._form = form;
            modal.appendChild(form);

            backdrop.appendChild(modal);

            this._vault.exists()
                .then(exists => this._renderVaultCard(exists))
                .catch(() => this._renderVaultCard(false));

            return backdrop;
        }

        _renderVaultCard(vaultExists) {
            const card = this._vaultCard;
            // Keep the icon (first child), remove the rest
            while (card.children.length > 1) card.removeChild(card.lastChild);

            card.appendChild(el('div', 'vault-card-name', t('vault.vault_name')));
            card.appendChild(el('div', 'vault-card-note', t('vault.vault_note')));

            const stack = el('div', 'vault-card-stack');

            if (vaultExists) {
                const unlockBtn = el('button', 'vault-btn vault-btn--purple', t('vault.unlock_action'));
                unlockBtn.addEventListener('click', () => this._showUnlockForm());
                stack.appendChild(unlockBtn);
            } else {
                const createBtn = el('button', 'vault-btn vault-btn--purple', t('vault.create_action'));
                createBtn.addEventListener('click', () => this._showCreateForm());
                stack.appendChild(createBtn);
            }

            const deleteBtn = el('button', 'vault-btn vault-btn--danger-muted', t('vault.delete_action'));
            if (!vaultExists) {
                deleteBtn.disabled = true;
                deleteBtn.classList.add('vault-btn--disabled');
            } else {
                let confirmPending = false;
                let confirmTimer = null;
                deleteBtn.addEventListener('click', () => {
                    if (confirmPending) {
                        clearTimeout(confirmTimer);
                        confirmPending = false;
                        this._vault.delete().then(() => {
                            this._renderVaultCard(false);
                            this._form.style.display = 'none';
                        }).catch(() => {
                            confirmPending = false;
                            deleteBtn.textContent = t('vault.delete_action');
                            deleteBtn.classList.remove('vault-btn--danger');
                        });
                    } else {
                        confirmPending = true;
                        deleteBtn.textContent = t('vault.delete_confirm');
                        deleteBtn.classList.add('vault-btn--danger');
                        confirmTimer = setTimeout(() => {
                            confirmPending = false;
                            deleteBtn.textContent = t('vault.delete_action');
                            deleteBtn.classList.remove('vault-btn--danger');
                        }, 3000);
                    }
                });
            }
            stack.appendChild(deleteBtn);
            card.appendChild(stack);
        }

        _showUnlockForm() {
            this._form.style.display = '';
            clearChildren(this._form);

            const passInput = el('input', 'vault-input');
            passInput.type = 'password';
            passInput.placeholder = t('vault.passphrase_label');
            passInput.autocomplete = 'current-password';

            const errDiv = el('div', 'vault-error');
            errDiv.style.display = 'none';

            const actions = el('div', 'vault-form-actions');
            const backBtn = el('button', 'vault-btn vault-btn--muted', t('vault.back'));
            backBtn.addEventListener('click', () => { this._form.style.display = 'none'; });
            const unlockBtn = el('button', 'vault-btn vault-btn--purple', t('vault.confirm_unlock'));

            const doUnlock = async () => {
                const pass = passInput.value;
                if (!pass) {
                    errDiv.textContent = t('vault.passphrase_empty');
                    errDiv.style.display = '';
                    return;
                }
                unlockBtn.disabled = true;
                unlockBtn.textContent = '\u23F3';
                errDiv.style.display = 'none';
                try {
                    await this._vault.unlock(pass);
                    this._finish({ mode: 'vault' });
                } catch (e) {
                    errDiv.textContent = e.message;
                    errDiv.style.display = '';
                    passInput.value = '';
                    passInput.focus();
                    passInput.classList.add('vault-input--shake');
                    setTimeout(() => passInput.classList.remove('vault-input--shake'), 400);
                    unlockBtn.disabled = false;
                    unlockBtn.textContent = t('vault.confirm_unlock');
                }
            };

            unlockBtn.addEventListener('click', doUnlock);
            passInput.addEventListener('keydown', e => { if (e.key === 'Enter') doUnlock(); });

            actions.appendChild(backBtn);
            actions.appendChild(unlockBtn);

            this._form.appendChild(passInput);
            this._form.appendChild(errDiv);
            this._form.appendChild(actions);

            passInput.focus();
        }

        _showCreateForm() {
            this._form.style.display = '';
            clearChildren(this._form);

            const passInput = el('input', 'vault-input');
            passInput.type = 'password';
            passInput.placeholder = t('vault.passphrase_label');
            passInput.autocomplete = 'new-password';

            // Strength meter
            const strengthWrap = el('div', 'vault-strength');
            const strengthBar = el('div', 'vault-strength-bar');
            const strengthLabel = el('div', 'vault-strength-label');
            strengthWrap.appendChild(strengthBar);
            strengthWrap.appendChild(strengthLabel);
            strengthWrap.style.display = 'none';

            let currentScore = 0;
            const STRENGTH_COLORS = ['#e74c3c', '#e74c3c', '#f0a500', '#4fa3e3', '#4caf50'];
            const STRENGTH_LABELS_KEY = [
                'vault.strength_0', 'vault.strength_1', 'vault.strength_2',
                'vault.strength_3', 'vault.strength_4',
            ];
            const MIN_SCORE = 3;

            let scoreTimer = null;
            passInput.addEventListener('input', () => {
                clearTimeout(scoreTimer);
                const val = passInput.value;
                if (!val) { strengthWrap.style.display = 'none'; currentScore = 0; return; }
                scoreTimer = setTimeout(() => {
                    strengthWrap.style.display = '';
                    const fn = window.__zxcvbnScore;
                    if (fn) {
                        try {
                            const res = JSON.parse(fn(val));
                            currentScore = res.score;
                            const pct = ((res.score + 1) / 5 * 100) + '%';
                            strengthBar.style.width = pct;
                            strengthBar.style.background = STRENGTH_COLORS[res.score];
                            const label = t(STRENGTH_LABELS_KEY[res.score]);
                            strengthLabel.textContent = res.crackTime
                                ? label + ' \u2014 ' + res.crackTime
                                : label;
                        } catch (_) { currentScore = 0; }
                    } else {
                        // Fallback: basic length check if zxcvbn not loaded
                        currentScore = val.length >= 12 ? 3 : val.length >= 8 ? 2 : 1;
                        strengthBar.style.width = ((currentScore + 1) / 5 * 100) + '%';
                        strengthBar.style.background = STRENGTH_COLORS[currentScore];
                        strengthLabel.textContent = t(STRENGTH_LABELS_KEY[currentScore]);
                    }
                }, 200);
            });

            const confirmInput = el('input', 'vault-input');
            confirmInput.type = 'password';
            confirmInput.placeholder = t('vault.passphrase_confirm');
            confirmInput.autocomplete = 'new-password';

            const errDiv = el('div', 'vault-error');
            errDiv.style.display = 'none';

            const waWrap = el('div', 'vault-webauthn-wrap');
            const waBtn = el('button', 'vault-btn vault-btn--muted vault-btn--small', t('vault.enroll_webauthn'));
            const waStatus = el('div', 'vault-webauthn-status');
            waWrap.appendChild(waBtn);
            waWrap.appendChild(waStatus);

            let webauthnEnrollment = null;
            waBtn.addEventListener('click', async () => {
                waBtn.disabled = true;
                waStatus.textContent = t('vault.webauthn_touch');
                try {
                    webauthnEnrollment = await this._enrollWebAuthn();
                    waStatus.textContent = '\u2705 ' + t('vault.webauthn_enrolled');
                    waBtn.style.display = 'none';
                } catch (e) {
                    waStatus.textContent = e instanceof Error ? e.message : String(e);
                    waBtn.disabled = false;
                }
            });

            const actions = el('div', 'vault-form-actions');
            const backBtn = el('button', 'vault-btn vault-btn--muted', t('vault.back'));
            backBtn.addEventListener('click', () => { this._form.style.display = 'none'; });
            const createBtn = el('button', 'vault-btn vault-btn--purple', t('vault.confirm_create'));

            const doCreate = async () => {
                const pass = passInput.value;
                const confirm = confirmInput.value;
                if (!pass) {
                    errDiv.textContent = t('vault.passphrase_empty');
                    errDiv.style.display = '';
                    return;
                }
                if (currentScore < MIN_SCORE) {
                    errDiv.textContent = t('vault.passphrase_weak');
                    errDiv.style.display = '';
                    passInput.focus();
                    return;
                }
                if (pass !== confirm) {
                    errDiv.textContent = t('vault.passphrase_mismatch');
                    errDiv.style.display = '';
                    confirmInput.value = '';
                    confirmInput.focus();
                    return;
                }
                createBtn.disabled = true;
                createBtn.textContent = '\u23F3';
                errDiv.style.display = 'none';
                try {
                    await this._vault.create(pass, webauthnEnrollment);
                    this._finish({ mode: 'vault' });
                } catch (e) {
                    errDiv.textContent = e instanceof Error ? e.message : String(e);
                    errDiv.style.display = '';
                    createBtn.disabled = false;
                    createBtn.textContent = t('vault.confirm_create');
                }
            };

            createBtn.addEventListener('click', doCreate);
            confirmInput.addEventListener('keydown', e => { if (e.key === 'Enter') doCreate(); });

            actions.appendChild(backBtn);
            actions.appendChild(createBtn);

            this._form.appendChild(passInput);
            this._form.appendChild(strengthWrap);
            this._form.appendChild(confirmInput);
            this._form.appendChild(errDiv);
            this._form.appendChild(waWrap);
            this._form.appendChild(actions);

            passInput.focus();
        }

        async _enrollWebAuthn() {
            if (!navigator.credentials) {
                throw new Error(t('vault.webauthn_unavailable'));
            }

            const prfSalt = crypto.getRandomValues(new Uint8Array(32));

            const credential = await navigator.credentials.create({
                publicKey: {
                    challenge: crypto.getRandomValues(new Uint8Array(32)),
                    rp: { name: 'Osh Shell', id: location.hostname },
                    user: {
                        id: crypto.getRandomValues(new Uint8Array(16)),
                        name: 'osh-vault',
                        displayName: 'Osh Vault Key',
                    },
                    pubKeyCredParams: [
                        { type: 'public-key', alg: -7 },
                        { type: 'public-key', alg: -257 },
                    ],
                    authenticatorSelection: {
                        userVerification: 'discouraged',
                        residentKey: 'discouraged',
                    },
                    extensions: { prf: { eval: { first: prfSalt.buffer } } },
                    timeout: 60000,
                },
            });

            const prfResult = credential.getClientExtensionResults().prf;
            if (!prfResult || !prfResult.enabled) {
                throw new Error(t('vault.prf_unsupported'));
            }

            let prfOutput;
            if (prfResult.results && prfResult.results.first) {
                prfOutput = new Uint8Array(prfResult.results.first);
            } else {
                const assertion = await navigator.credentials.get({
                    publicKey: {
                        challenge: crypto.getRandomValues(new Uint8Array(32)),
                        allowCredentials: [{
                            type: 'public-key',
                            id: credential.rawId,
                            transports: ['usb', 'ble', 'nfc', 'internal'],
                        }],
                        extensions: { prf: { eval: { first: prfSalt.buffer } } },
                        userVerification: 'discouraged',
                        timeout: 60000,
                    },
                });
                const assertPrf = assertion.getClientExtensionResults().prf;
                if (!assertPrf?.results?.first) throw new Error(t('vault.prf_no_result'));
                prfOutput = new Uint8Array(assertPrf.results.first);
            }

            return {
                credentialId: new Uint8Array(credential.rawId),
                prfSalt,
                prfOutput,
            };
        }

        _onAnonymous() {
            this._vault.startAnonymous();
            this._finish({ mode: 'anonymous' });
        }

        _finish(result) {
            if (this._localeHandler) {
                window.removeEventListener('i18n-locale-changed', this._localeHandler);
                this._localeHandler = null;
            }
            if (this._backdrop) {
                this._backdrop.classList.add('vault-backdrop--fading');
                const cleanup = () => {
                    if (!this._backdrop) return;
                    this._backdrop.remove();
                    this._backdrop = null;
                };
                this._backdrop.addEventListener('animationend', cleanup, { once: true });
                setTimeout(cleanup, 350);
            }
            if (this._resolve) {
                const resolve = this._resolve;
                this._resolve = null;
                resolve(result);
            }
        }
    }

    // ── Exports ──────────────────────────────────────────────────────────────

    window.OshVault = new OshVault();

    window.showVaultModal = function () {
        return new VaultModal(window.OshVault).show();
    };
})();
