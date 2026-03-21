/**
 * connection-config.js — Connection configuration modal for Osh.
 *
 * Presents two deployment profiles plus an optional advanced section.
 * Returns a Promise that resolves with the user's chosen config, or null
 * if the user cancels.
 *
 * Profile cards are the primary UI — they use native <input type="radio"> for
 * reliable exclusive selection.  Opening "Advanced" reveals (and lets the user
 * customise) the settings that the selected profile applies; it does NOT
 * deselect the profile — the profile just becomes the base that was last
 * applied.
 *
 * Usage:
 *   const cfg = await window.showConnectionConfig();
 *   if (!cfg) { /* user cancelled *\/ }
 *   // cfg = { rendezvous, sqsQueue, sqsCreds, iceAddresses, max }
 */

(function () {
    'use strict';

    const STORAGE_KEY = 'osh-connconf';
    const STORAGE_VER = 1;

    function t(key) {
        return window.i18n ? window.i18n.t(key) : key;
    }

    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls)        e.className   = cls;
        if (text != null) e.textContent = text;
        return e;
    }

    // ── Default ICE server list ──────────────────────────────────────────────

    const DEFAULT_ICE = [
        'stun:stun.l.google.com:19302',
        'stun:stun.voip.blackberry.com:3478',
        'stun:stun.altar.com.pl:3478',
        'stun:stun.antisip.com:3478',
        'stun:stun.bluesip.net:3478',
        'stun:stun.cloudflare.com:443',
    ];

    // ── Profile definitions ──────────────────────────────────────────────────

    const PROFILES = {
        censored: {
            labelKey:   'connconf.profile_censored_name',
            noteKey:    'connconf.profile_censored_note',
            icon:       '🔒',
            rendezvous: 'amp',
            max:        2,
        },
        restricted: {
            labelKey:   'connconf.profile_restricted_name',
            noteKey:    'connconf.profile_restricted_note',
            icon:       '🏫',
            rendezvous: 'direct',
            max:        1,
        },
    };

    // ── Rendezvous option metadata ───────────────────────────────────────────

    const RENDEZVOUS_OPTS = [
        { value: 'amp',    labelKey: 'connconf.rdv_amp',    noteKey: 'connconf.rdv_amp_note'    },
        { value: 'direct', labelKey: 'connconf.rdv_direct', noteKey: 'connconf.rdv_direct_note' },
        { value: 'sqs',    labelKey: 'connconf.rdv_sqs',    noteKey: 'connconf.rdv_sqs_note'    },
    ];

    // ── Load / save preference ───────────────────────────────────────────────

    function loadPreference() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return null;
            const obj = JSON.parse(raw);
            return obj.v === STORAGE_VER ? obj : null;
        } catch (_) { return null; }
    }

    function savePreference(data) {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ v: STORAGE_VER, ...data })); }
        catch (_) {}
    }

    // ── Modal class ──────────────────────────────────────────────────────────

    class ConnectionConfigModal {
        constructor() {
            this._backdrop    = null;
            this._resolve     = null;
            this._radioEls    = {};  // profile key → <input type="radio">
            this._cardEls     = {};  // profile key → { card, name, note }
            this._rdvSel      = null;
            this._rdvNote     = null;
            this._sqsWrap     = null;
            this._sqsQueueInput = null;
            this._sqsCredsInput = null;
            this._iceTA       = null;
            this._onLocale    = null;
        }

        /** Returns Promise<config|null>. */
        show() {
            const pref = loadPreference();
            const defaultProfile = (pref?.profile && PROFILES[pref.profile])
                ? pref.profile
                : 'censored';

            return new Promise((resolve) => {
                this._resolve = resolve;
                this._build(defaultProfile);
                document.body.appendChild(this._backdrop);
                this._trapFocus();
                window.addEventListener('i18n-locale-changed',
                    this._onLocale = () => this._relabel());
            });
        }

        // ── Build DOM ────────────────────────────────────────────────────────

        _build(selectedProfile) {
            this._backdrop = el('div', 'connconf-backdrop');
            this._backdrop.setAttribute('role', 'dialog');
            this._backdrop.setAttribute('aria-modal', 'true');
            this._backdrop.setAttribute('aria-label', t('connconf.title'));

            const modal = el('div', 'connconf-modal');

            // Header
            const header = el('div', 'connconf-header');
            header.appendChild(el('div', 'connconf-logo', '🧅 The Onion Shell'));
            header.appendChild(el('div', 'connconf-title', t('connconf.title')));

            // ── Profile cards (native radio group) ───────────────────────────
            // Using a hidden <input type="radio"> inside each card gives the
            // browser's native exclusive-selection guarantee at zero cost.
            const fieldset = document.createElement('fieldset');
            fieldset.className = 'connconf-profiles';
            const legend = document.createElement('legend');
            legend.className = 'connconf-profiles-legend';
            legend.textContent = t('connconf.title');
            fieldset.appendChild(legend);

            for (const [key, prof] of Object.entries(PROFILES)) {
                const label = document.createElement('label');
                label.className = 'connconf-card' +
                    (key === selectedProfile ? ' connconf-card--selected' : '');
                label.htmlFor = `connconf-radio-${key}`;

                const radio = document.createElement('input');
                radio.type    = 'radio';
                radio.name    = 'connconf-profile';
                radio.id      = `connconf-radio-${key}`;
                radio.value   = key;
                radio.checked = key === selectedProfile;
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
                    // Update card highlight
                    for (const [k, { card }] of Object.entries(this._cardEls)) {
                        card.classList.toggle('connconf-card--selected', k === key);
                    }
                    // Sync the advanced section to this profile's defaults
                    this._applyProfileToAdvanced(key);
                });

                this._radioEls[key] = radio;
                this._cardEls[key]  = { card: label, name, note };
            }

            // Initial sync of advanced section to the default profile
            // (done after the select/fields are built below)

            // ── Advanced section ──────────────────────────────────────────────
            const details = document.createElement('details');
            details.className = 'connconf-advanced';
            const summary = document.createElement('summary');
            summary.className = 'connconf-advanced-summary';
            summary.textContent = t('connconf.advanced');
            details.appendChild(summary);

            const advBody = el('div', 'connconf-adv-body');

            // Rendezvous selector
            const rdvWrap  = el('div', 'connconf-field-wrap');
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

            // Rendezvous note (changes with selection)
            const rdvNote = el('div', 'connconf-rdv-note');

            // SQS fields — hidden unless rendezvous=sqs
            const sqsWrap = el('div', 'connconf-sqs-wrap');
            sqsWrap.style.display = 'none';

            const sqsQueueWrap  = el('div', 'connconf-field-wrap');
            const sqsQueueLabel = el('label', 'connconf-label', t('connconf.sqs_queue_label'));
            sqsQueueLabel.setAttribute('for', 'connconf-sqs-queue');
            const sqsQueueInput = document.createElement('input');
            sqsQueueInput.id = 'connconf-sqs-queue';
            sqsQueueInput.className = 'connconf-input';
            sqsQueueInput.type = 'url';
            sqsQueueInput.placeholder = 'https://sqs.us-east-1.amazonaws.com/…';
            sqsQueueWrap.appendChild(sqsQueueLabel);
            sqsQueueWrap.appendChild(sqsQueueInput);

            const sqsCredsWrap  = el('div', 'connconf-field-wrap');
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

            // ICE addresses textarea
            const iceWrap  = el('div', 'connconf-field-wrap');
            const iceLabel = el('label', 'connconf-label', t('connconf.ice_label'));
            iceLabel.setAttribute('for', 'connconf-ice');
            const iceTA = document.createElement('textarea');
            iceTA.id = 'connconf-ice';
            iceTA.className = 'connconf-textarea';
            iceTA.rows = 4;
            iceTA.placeholder = 'stun:stun.l.google.com:19302';
            iceWrap.appendChild(iceLabel);
            iceWrap.appendChild(iceTA);

            advBody.appendChild(rdvWrap);
            advBody.appendChild(rdvNote);
            advBody.appendChild(sqsWrap);
            advBody.appendChild(iceWrap);
            details.appendChild(advBody);

            // Store refs before wiring events
            this._rdvSel       = rdvSel;
            this._rdvNote      = rdvNote;
            this._sqsWrap      = sqsWrap;
            this._sqsQueueInput = sqsQueueInput;
            this._sqsCredsInput = sqsCredsInput;
            this._iceTA        = iceTA;

            // Wire rendezvous change — updates note + SQS visibility only.
            // Does NOT touch the profile cards; the card reflects the last
            // preset applied.  If the user customises rendezvous independently,
            // that's fine — the card just shows what they started from.
            rdvSel.addEventListener('change', () => {
                this._updateRdvNote(rdvSel.value);
                sqsWrap.style.display = rdvSel.value === 'sqs' ? '' : 'none';
            });

            // Apply the default profile to the advanced section
            this._applyProfileToAdvanced(selectedProfile);

            // ── Actions ───────────────────────────────────────────────────────
            const actions    = el('div', 'connconf-actions');
            const cancelBtn  = el('button', 'connconf-btn connconf-btn-cancel', t('connconf.cancel'));
            const connectBtn = el('button', 'connconf-btn connconf-btn-connect', t('connconf.connect'));

            cancelBtn.addEventListener('click', () => this._finish(null));
            connectBtn.addEventListener('click', () => this._onConnect());

            actions.appendChild(cancelBtn);
            actions.appendChild(connectBtn);

            modal.appendChild(header);
            modal.appendChild(fieldset);
            modal.appendChild(details);
            modal.appendChild(actions);
            this._backdrop.appendChild(modal);
        }

        // ── Apply a profile's defaults to the Advanced section ───────────────
        // Called when a profile card is selected.  The advanced fields are
        // always the source of truth for what gets sent to Go; the profile
        // cards just populate sensible defaults.
        _applyProfileToAdvanced(profileKey) {
            const prof = PROFILES[profileKey];
            if (!prof || !this._rdvSel) return;
            this._rdvSel.value = prof.rendezvous;
            this._updateRdvNote(prof.rendezvous);
            this._sqsWrap.style.display = prof.rendezvous === 'sqs' ? '' : 'none';
            if (this._iceTA && !this._iceTA.value) {
                this._iceTA.value = DEFAULT_ICE.join('\n');
            }
        }

        // ── Update the rendezvous help note ──────────────────────────────────
        _updateRdvNote(rdv) {
            if (!this._rdvNote) return;
            const opt = RENDEZVOUS_OPTS.find(o => o.value === rdv);
            this._rdvNote.textContent = opt ? t(opt.noteKey) : '';
        }

        // ── Connect button handler ────────────────────────────────────────────
        _onConnect() {
            // Determine the selected profile from the radio group
            const selectedProfile = Object.entries(this._radioEls)
                .find(([, r]) => r.checked)?.[0] ?? 'censored';

            const iceLines = (this._iceTA.value.trim() || DEFAULT_ICE.join('\n'))
                .split(/[\n,]+/)
                .map(s => s.trim())
                .filter(Boolean);

            const rdv = this._rdvSel.value;

            if (rdv === 'sqs' && !this._sqsQueueInput.value.trim()) {
                this._sqsQueueInput.focus();
                this._sqsQueueInput.style.borderColor = '#e74c3c';
                return;
            }

            const cfg = {
                rendezvous:   rdv,
                sqsQueue:     this._sqsQueueInput.value.trim(),
                sqsCreds:     this._sqsCredsInput.value.trim(),
                iceAddresses: iceLines,
                max:          PROFILES[selectedProfile]?.max ?? 2,
            };

            savePreference({ profile: selectedProfile, rendezvous: rdv });
            this._finish(cfg);
        }

        // ── Finish (resolve the promise and fade out) ─────────────────────────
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

        // ── Re-label after locale change ──────────────────────────────────────
        _relabel() {
            for (const [key, prof] of Object.entries(PROFILES)) {
                const els = this._cardEls[key];
                if (els) {
                    els.name.textContent = t(prof.labelKey);
                    els.note.textContent = t(prof.noteKey);
                }
            }
            this._updateRdvNote(this._rdvSel?.value);
        }

        // ── Focus trap ────────────────────────────────────────────────────────
        _trapFocus() {
            this._backdrop.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') { this._finish(null); return; }
                if (e.key !== 'Tab') return;
                const focusable = Array.from(
                    this._backdrop.querySelectorAll(
                        'button:not([disabled]), select, input, textarea, [tabindex="0"]'
                    )
                ).filter(el => el.offsetParent !== null);
                if (!focusable.length) return;
                const first = focusable[0], last = focusable[focusable.length - 1];
                if (e.shiftKey) {
                    if (document.activeElement === first) { e.preventDefault(); last.focus(); }
                } else {
                    if (document.activeElement === last)  { e.preventDefault(); first.focus(); }
                }
            });
            // Focus the first profile radio on open
            requestAnimationFrame(() => {
                const firstRadio = this._backdrop.querySelector('input[type="radio"]');
                firstRadio?.focus();
            });
        }
    }

    // ── Public API ───────────────────────────────────────────────────────────

    /**
     * Show the connection config modal.
     * @returns {Promise<object|null>}
     */
    window.showConnectionConfig = function () {
        return new ConnectionConfigModal().show();
    };
})();
