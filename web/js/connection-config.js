/**
 * connection-config.js — Connection configuration modal for Osh.
 *
 * Two profiles:
 *   1. Restricted Network (default) — direct HTTPS, works immediately
 *   2. Custom Connection — reveals rendezvous method, CORS proxy, SQS, STUN overrides
 *
 * Returns a Promise that resolves with the user's chosen config, or null
 * if the user cancels.
 *
 * Usage:
 *   const cfg = await window.showConnectionConfig();
 *   if (!cfg) { /* user cancelled *\/ }
 *   // cfg = { rendezvous, ampProxy?, sqsQueue?, sqsCreds?, iceAddresses?, max }
 */

(function () {
    'use strict';

    const STORAGE_KEY = 'osh-connconf';
    const STORAGE_VER = 2; // bumped — profile keys changed

    function t(key) {
        return window.i18n ? window.i18n.t(key) : key;
    }

    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }

    // ── Profile definitions ──────────────────────────────────────────────────

    const PROFILES = [
        {
            key:        'restricted',
            labelKey:   'connconf.profile_restricted_name',
            noteKey:    'connconf.profile_restricted_note',
            icon:       '🏫',
            rendezvous: 'direct',
            max:        1,
        },
        {
            key:        'custom',
            labelKey:   'connconf.profile_custom_name',
            noteKey:    'connconf.profile_custom_note',
            icon:       '⚙',
            rendezvous: 'direct',
            max:        2,
        },
    ];

    const RENDEZVOUS_OPTS = [
        { value: 'direct', labelKey: 'connconf.rdv_direct', noteKey: 'connconf.rdv_direct_note' },
        { value: 'amp',    labelKey: 'connconf.rdv_amp',    noteKey: 'connconf.rdv_amp_note'    },
        { value: 'sqs',    labelKey: 'connconf.rdv_sqs',    noteKey: 'connconf.rdv_sqs_note'    },
    ];

    // ── Load / save preference ───────────────────────────────────────────────

    function loadPreference() {
        // Read from vault prefs page if available, fall back to localStorage for migration
        if (window.OshVault && window.OshVault.mode) {
            const prefsPage = window.OshVault.page('prefs');
            const saved = prefsPage.get('connconf');
            if (saved && saved.v === STORAGE_VER) return saved;
            return null;
        }
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return null;
            const obj = JSON.parse(raw);
            return obj.v === STORAGE_VER ? obj : null;
        } catch (_) { return null; }
    }

    function savePreference(data) {
        if (window.OshVault && window.OshVault.mode === 'vault') {
            const prefsPage = window.OshVault.page('prefs');
            prefsPage.set('connconf', { v: STORAGE_VER, ...data });
            prefsPage.save().catch(() => {});
            return;
        }
        // Anonymous mode: no-op (don't write to localStorage)
        if (window.OshVault && window.OshVault.mode === 'anonymous') return;
        // Fallback for pre-vault code paths
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ v: STORAGE_VER, ...data })); }
        catch (_) {}
    }

    // ── Modal class ──────────────────────────────────────────────────────────

    class ConnectionConfigModal {
        constructor() {
            this._backdrop      = null;
            this._resolve       = null;
            this._radioEls      = {};
            this._cardEls       = {};
            this._customWrap    = null; // container for custom fields
            this._rdvSel        = null;
            this._rdvNote       = null;
            this._ampProxyWrap  = null;
            this._ampProxyInput = null;
            this._ampWarning    = null;
            this._sqsWrap       = null;
            this._sqsQueueInput = null;
            this._sqsCredsInput = null;
            this._stunCheckbox  = null;
            this._stunTA        = null;
            this._onLocale      = null;
        }

        show() {
            const pref = loadPreference();
            const defaultProfile = pref?.profile || 'restricted';

            return new Promise((resolve) => {
                this._resolve = resolve;
                this._build(defaultProfile, pref);
                document.body.appendChild(this._backdrop);
                this._trapFocus();
                window.addEventListener('i18n-locale-changed',
                    this._onLocale = () => this._rebuild());
            });
        }

        _build(selectedProfile, pref) {
            this._backdrop = el('div', 'connconf-backdrop');
            this._backdrop.setAttribute('role', 'dialog');
            this._backdrop.setAttribute('aria-modal', 'true');
            this._backdrop.setAttribute('aria-label', t('connconf.title'));

            const modal = el('div', 'connconf-modal');

            // Header
            const header = el('div', 'connconf-header');
            header.appendChild(el('div', 'connconf-logo', '🧅 The Onion Shell'));
            header.appendChild(el('div', 'connconf-title', t('connconf.title')));

            // ── Profile cards ─────────────────────────────────────────────────
            const fieldset = document.createElement('fieldset');
            fieldset.className = 'connconf-profiles';
            const legend = document.createElement('legend');
            legend.className = 'connconf-profiles-legend';
            legend.textContent = t('connconf.title');
            fieldset.appendChild(legend);

            for (const prof of PROFILES) {
                const label = document.createElement('label');
                label.className = 'connconf-card' +
                    (prof.key === selectedProfile ? ' connconf-card--selected' : '');
                label.htmlFor = `connconf-radio-${prof.key}`;

                const radio = document.createElement('input');
                radio.type      = 'radio';
                radio.name      = 'connconf-profile';
                radio.id        = `connconf-radio-${prof.key}`;
                radio.value     = prof.key;
                radio.checked   = prof.key === selectedProfile;
                radio.className = 'connconf-card-radio';

                const icon = el('div', 'connconf-card-icon', prof.icon);
                const name = el('div', 'connconf-card-name', t(prof.labelKey));
                const note = el('div', 'connconf-card-note', t(prof.noteKey));

                label.appendChild(radio);
                label.appendChild(icon);
                label.appendChild(name);
                label.appendChild(note);
                fieldset.appendChild(label);

                radio.addEventListener('change', () => {
                    if (!radio.checked) return;
                    for (const [k, { card }] of Object.entries(this._cardEls)) {
                        card.classList.toggle('connconf-card--selected', k === prof.key);
                    }
                    this._toggleCustomFields(prof.key === 'custom');
                });

                this._radioEls[prof.key] = radio;
                this._cardEls[prof.key] = { card: label, name, note };
            }

            // ── Custom connection fields ──────────────────────────────────────
            const customWrap = el('div', 'connconf-custom-wrap');
            customWrap.style.display = selectedProfile === 'custom' ? '' : 'none';
            this._customWrap = customWrap;

            // Rendezvous selector
            const rdvWrap = el('div', 'connconf-field-wrap');
            const rdvLabel = el('label', 'connconf-label', t('connconf.rendezvous_label'));
            rdvLabel.setAttribute('for', 'connconf-rdv-select');
            const rdvSel = document.createElement('select');
            rdvSel.id = 'connconf-rdv-select';
            rdvSel.className = 'connconf-select';
            for (const opt of RENDEZVOUS_OPTS) {
                const o = document.createElement('option');
                o.value = opt.value;
                o.textContent = t(opt.labelKey);
                rdvSel.appendChild(o);
            }
            rdvWrap.appendChild(rdvLabel);
            rdvWrap.appendChild(rdvSel);
            this._rdvSel = rdvSel;

            const rdvNote = el('div', 'connconf-rdv-note');
            this._rdvNote = rdvNote;

            // AMP proxy fields
            const ampProxyWrap = el('div', 'connconf-amp-wrap');
            ampProxyWrap.style.display = 'none';
            const ampLabel = el('label', 'connconf-label', t('connconf.ampproxy_label'));
            ampLabel.setAttribute('for', 'connconf-ampproxy');
            const ampInput = document.createElement('input');
            ampInput.id = 'connconf-ampproxy';
            ampInput.className = 'connconf-input';
            ampInput.type = 'url';
            ampInput.placeholder = t('connconf.ampproxy_placeholder') || 'https://your-proxy.example.com/';
            const ampWarning = el('div', 'connconf-amp-warning', t('connconf.ampproxy_warning'));
            ampProxyWrap.appendChild(ampLabel);
            ampProxyWrap.appendChild(ampInput);
            ampProxyWrap.appendChild(ampWarning);
            this._ampProxyWrap = ampProxyWrap;
            this._ampProxyInput = ampInput;
            this._ampWarning = ampWarning;

            // SQS fields
            const sqsWrap = el('div', 'connconf-sqs-wrap');
            sqsWrap.style.display = 'none';

            const sqsQueueWrap = el('div', 'connconf-field-wrap');
            const sqsQueueLabel = el('label', 'connconf-label', t('connconf.sqs_queue_label'));
            sqsQueueLabel.setAttribute('for', 'connconf-sqs-queue');
            const sqsQueueInput = document.createElement('input');
            sqsQueueInput.id = 'connconf-sqs-queue';
            sqsQueueInput.className = 'connconf-input';
            sqsQueueInput.type = 'url';
            sqsQueueInput.placeholder = 'https://sqs.us-east-1.amazonaws.com/…';
            sqsQueueWrap.appendChild(sqsQueueLabel);
            sqsQueueWrap.appendChild(sqsQueueInput);

            const sqsCredsWrap = el('div', 'connconf-field-wrap');
            const sqsCredsLabel = el('label', 'connconf-label', t('connconf.sqs_creds_label'));
            sqsCredsLabel.setAttribute('for', 'connconf-sqs-creds');
            const sqsCredsInput = document.createElement('input');
            sqsCredsInput.id = 'connconf-sqs-creds';
            sqsCredsInput.className = 'connconf-input';
            sqsCredsInput.type = 'text';
            sqsCredsInput.placeholder = t('connconf.sqs_creds_placeholder');
            sqsCredsWrap.appendChild(sqsCredsLabel);
            sqsCredsWrap.appendChild(sqsCredsInput);
            sqsWrap.appendChild(sqsQueueWrap);
            sqsWrap.appendChild(sqsCredsWrap);
            this._sqsWrap = sqsWrap;
            this._sqsQueueInput = sqsQueueInput;
            this._sqsCredsInput = sqsCredsInput;

            // STUN override
            const stunWrap = el('div', 'connconf-field-wrap');
            const stunCheckLabel = document.createElement('label');
            stunCheckLabel.className = 'connconf-checkbox-label';
            const stunCheckbox = document.createElement('input');
            stunCheckbox.type = 'checkbox';
            stunCheckbox.id = 'connconf-stun-override';
            stunCheckbox.className = 'connconf-checkbox';
            const stunCheckText = document.createTextNode(' ' + t('connconf.stun_override_label'));
            stunCheckLabel.appendChild(stunCheckbox);
            stunCheckLabel.appendChild(stunCheckText);

            const stunTA = document.createElement('textarea');
            stunTA.id = 'connconf-stun';
            stunTA.className = 'connconf-textarea';
            stunTA.rows = 3;
            stunTA.placeholder = t('connconf.stun_override_placeholder') || 'One server per line';
            stunTA.disabled = true;

            stunCheckbox.addEventListener('change', () => {
                stunTA.disabled = !stunCheckbox.checked;
                if (!stunCheckbox.checked) stunTA.value = '';
            });

            stunWrap.appendChild(stunCheckLabel);
            stunWrap.appendChild(stunTA);
            this._stunCheckbox = stunCheckbox;
            this._stunTA = stunTA;

            // Wire rendezvous change
            rdvSel.addEventListener('change', () => {
                const v = rdvSel.value;
                this._updateRdvNote(v);
                ampProxyWrap.style.display = v === 'amp' ? '' : 'none';
                sqsWrap.style.display = v === 'sqs' ? '' : 'none';
            });

            // Assemble custom fields
            customWrap.appendChild(rdvWrap);
            customWrap.appendChild(rdvNote);
            customWrap.appendChild(ampProxyWrap);
            customWrap.appendChild(sqsWrap);
            customWrap.appendChild(stunWrap);

            // Restore saved custom values
            if (pref) {
                if (pref.rendezvous) rdvSel.value = pref.rendezvous;
                if (pref.ampProxy) ampInput.value = pref.ampProxy;
                if (pref.sqsQueue) sqsQueueInput.value = pref.sqsQueue;
                if (pref.sqsCreds) sqsCredsInput.value = pref.sqsCreds;
                if (pref.stunOverride) {
                    stunCheckbox.checked = true;
                    stunTA.disabled = false;
                    stunTA.value = pref.stunServers || '';
                }
            }

            // Show correct conditional fields for initial state
            this._updateRdvNote(rdvSel.value);
            ampProxyWrap.style.display = rdvSel.value === 'amp' ? '' : 'none';
            sqsWrap.style.display = rdvSel.value === 'sqs' ? '' : 'none';

            // ── Actions ───────────────────────────────────────────────────────
            const actions = el('div', 'connconf-actions');
            const cancelBtn = el('button', 'connconf-btn connconf-btn-cancel', t('connconf.cancel'));
            const connectBtn = el('button', 'connconf-btn connconf-btn-connect', t('connconf.connect'));

            cancelBtn.addEventListener('click', () => this._finish(null));
            connectBtn.addEventListener('click', () => this._onConnect());

            actions.appendChild(cancelBtn);
            actions.appendChild(connectBtn);

            modal.appendChild(header);
            modal.appendChild(fieldset);
            modal.appendChild(customWrap);
            modal.appendChild(actions);
            this._backdrop.appendChild(modal);
        }

        _toggleCustomFields(show) {
            if (this._customWrap) this._customWrap.style.display = show ? '' : 'none';
        }

        _updateRdvNote(rdv) {
            if (!this._rdvNote) return;
            const opt = RENDEZVOUS_OPTS.find(o => o.value === rdv);
            this._rdvNote.textContent = opt ? t(opt.noteKey) : '';
        }

        _onConnect() {
            const selectedProfile = Object.entries(this._radioEls)
                .find(([, r]) => r.checked)?.[0] ?? 'restricted';

            // For "restricted" profile, just use direct with defaults
            if (selectedProfile === 'restricted') {
                const cfg = { rendezvous: 'direct', max: 1 };
                savePreference({ profile: 'restricted', rendezvous: 'direct' });
                this._finish(cfg);
                return;
            }

            // Custom profile — validate and collect fields
            const rdv = this._rdvSel.value;

            // AMP validation
            if (rdv === 'amp') {
                const proxy = this._ampProxyInput.value.trim();
                if (!proxy) {
                    this._ampProxyInput.focus();
                    this._ampProxyInput.style.borderColor = '#e74c3c';
                    return;
                }
            }

            // SQS validation
            if (rdv === 'sqs') {
                if (!this._sqsQueueInput.value.trim()) {
                    this._sqsQueueInput.focus();
                    this._sqsQueueInput.style.borderColor = '#e74c3c';
                    return;
                }
                if (!this._sqsCredsInput.value.trim()) {
                    this._sqsCredsInput.focus();
                    this._sqsCredsInput.style.borderColor = '#e74c3c';
                    return;
                }
            }

            // STUN validation
            if (this._stunCheckbox.checked && !this._stunTA.value.trim()) {
                this._stunTA.focus();
                this._stunTA.style.borderColor = '#e74c3c';
                return;
            }

            // Build config
            const cfg = {
                rendezvous: rdv,
                max: 2,
            };

            if (rdv === 'amp') {
                cfg.ampProxy = this._ampProxyInput.value.trim();
            }
            if (rdv === 'sqs') {
                cfg.sqsQueue = this._sqsQueueInput.value.trim();
                cfg.sqsCreds = this._sqsCredsInput.value.trim();
            }
            if (this._stunCheckbox.checked) {
                cfg.iceAddresses = this._stunTA.value.trim()
                    .split(/\n+/)
                    .map(s => s.trim())
                    .filter(Boolean);
            }

            savePreference({
                profile: 'custom',
                rendezvous: rdv,
                ampProxy: cfg.ampProxy || '',
                sqsQueue: cfg.sqsQueue || '',
                sqsCreds: cfg.sqsCreds || '',
                stunOverride: this._stunCheckbox.checked,
                stunServers: this._stunTA.value,
            });

            this._finish(cfg);
        }

        _finish(result) {
            if (this._onLocale) {
                window.removeEventListener('i18n-locale-changed', this._onLocale);
                this._onLocale = null;
            }
            const resolve = this._resolve;
            this._resolve = null;
            this._backdrop.classList.add('connconf-backdrop--fading');
            let cleaned = false;
            const cleanup = () => {
                if (cleaned) return;
                cleaned = true;
                this._backdrop.remove();
                resolve(result);
            };
            this._backdrop.addEventListener('animationend', cleanup, { once: true });
            setTimeout(cleanup, 350);
        }

        /** Rebuild the entire modal DOM on locale change, preserving form state. */
        _rebuild() {
            if (!this._backdrop) return;

            // Capture current form state.
            let selectedProfile = 'restricted';
            for (const [key, radio] of Object.entries(this._radioEls)) {
                if (radio.checked) { selectedProfile = key; break; }
            }
            const pref = {
                rendezvous:    this._rdvSel?.value || 'direct',
                ampProxy:      this._ampProxyInput?.value || '',
                sqsQueue:      this._sqsQueueInput?.value || '',
                sqsCreds:      this._sqsCredsInput?.value || '',
                stunOverride:  this._stunCheckbox?.checked || false,
                stunServers:   this._stunTA?.value || '',
            };

            // Rebuild: swap the modal element inside the existing backdrop.
            const oldModal = this._backdrop.querySelector('.connconf-modal');
            this._cardEls = {};
            this._radioEls = {};
            const oldBackdrop = this._backdrop;
            this._build(selectedProfile, pref);
            const newModal = this._backdrop.querySelector('.connconf-modal');
            if (oldModal && newModal && oldBackdrop) {
                oldBackdrop.replaceChild(newModal, oldModal);
                this._backdrop = oldBackdrop;
            }
        }

        _trapFocus() {
            this._backdrop.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') { this._finish(null); return; }
                if (e.key !== 'Tab') return;
                const focusable = Array.from(
                    this._backdrop.querySelectorAll(
                        'button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex="0"]'
                    )
                ).filter(el => el.offsetParent !== null);
                if (!focusable.length) return;
                const first = focusable[0], last = focusable[focusable.length - 1];
                if (e.shiftKey) {
                    if (document.activeElement === first) { e.preventDefault(); last.focus(); }
                } else {
                    if (document.activeElement === last) { e.preventDefault(); first.focus(); }
                }
            });
            requestAnimationFrame(() => {
                const firstRadio = this._backdrop.querySelector('input[type="radio"]');
                firstRadio?.focus();
            });
        }
    }

    window.showConnectionConfig = function () {
        return new ConnectionConfigModal().show();
    };
})();
