/**
 * dialing.js — AOL-style dialing modal for Osh.
 *
 * Shows during boot with animated step indicators and a progress bar.
 *
 * Usage:
 *   const dialing = new OshDialingModal();
 *   dialing.show();
 *   dialing.step('arti');
 *   dialing.step('kernel');
 *   dialing.step('snowflake');
 *   dialing.step('bootstrap');
 *   dialing.progress(0.47, 'Loading descriptors');
 *   await dialing.complete();   // "You've got Tor!" → fade out
 *   dialing.error('msg');       // mark current step failed, stop spinner
 *   dialing.dismiss();          // force-dismiss (e.g. user declined)
 */

(function () {
    'use strict';

    // Steps in order — each becomes active as boot progresses.
    const STEP_KEYS = ['init', 'config', 'arti', 'kernel', 'snowflake', 'bootstrap', 'connected'];

    // Spinner frames cycling on the active step icon.
    const SPINNER = ['◌', '◔', '◑', '◕'];

    function t(key, params) {
        return window.i18n ? window.i18n.t(key, params) : key;
    }

    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls)       e.className   = cls;
        if (text != null) e.textContent = text;
        return e;
    }

    // Step key → i18n label key mapping (used for re-labelling on locale change)
    const STEP_LABELS = [
        ['init',      'dialing.step_init'],
        ['config',    'dialing.step_config'],
        ['arti',      'dialing.step_arti'],
        ['kernel',    'dialing.step_kernel'],
        ['snowflake', 'dialing.step_snowflake'],
        ['bootstrap', 'dialing.step_bootstrap'],
        ['connected', 'dialing.step_connected'],
    ];

    class DialingModal {
        constructor() {
            this._currentStep   = null;
            this._backdrop      = null;
            this._stepEls       = {};   // key → { row, icon, text }
            this._progressWrap  = null;
            this._progressBar   = null;
            this._progressLabel = null;
            this._cancelBtn     = null;
            this._cancelResolve = null; // resolves the cancel promise
            this._spinnerTimer  = null;
            this._spinnerFrame  = 0;
            this._localeHandler = null;
        }

        // ── Public API ────────────────────────────────────────────────────────

        show() {
            this._build();
            document.body.appendChild(this._backdrop);
            this._activateStep('init');
            this._startSpinner();

            // Re-label once i18n catalogue is ready (initial locale load is async)
            window.i18nReady?.then(() => this._relabel());

            // Re-label whenever the user switches locale
            this._localeHandler = () => this._relabel();
            window.addEventListener('i18n-locale-changed', this._localeHandler);

            return this;
        }

        /** Advance to the named step, marking the previous one done. */
        step(key) {
            this._activateStep(key);
            if (key === 'bootstrap') {
                this._progressWrap.style.display = '';
            }
        }

        /** Update the progress bar (frac 0–1) during the bootstrap step. */
        progress(frac, msg) {
            const pct = Math.round(frac * 100);
            if (this._progressBar)  this._progressBar.style.width  = pct + '%';
            if (this._progressLabel) this._progressLabel.textContent = pct + '%';
        }

        /** Mark current step as failed, stop spinner. Modal stays visible. */
        error(msg) {
            this._stopSpinner();
            const s = this._stepEls[this._currentStep];
            if (s) {
                s.row.className    = 'dialing-step dialing-step--error';
                s.icon.textContent = '✗';
            }
        }

        /** Flash "You've got Tor!", then fade out. Returns a Promise. */
        async complete() {
            this._stopSpinner();

            // Mark bootstrap done, connected done
            this._markDone(this._currentStep);
            this._activateStep('connected');
            this._markDone('connected');

            // "You've got Tor!" flash
            const box = this._backdrop.querySelector('.dialing-box');
            if (box) {
                const flash = el('div', 'dialing-connected-flash', t('dialing.connected_flash'));
                box.appendChild(flash);
            }

            await new Promise(r => setTimeout(r, 1200));
            return this._fadeOut();
        }

        /**
         * Returns a Promise that rejects with Error('Cancelled') if the user
         * clicks the Cancel button.  Use with Promise.race() to abort operations.
         */
        get cancelSignal() {
            if (!this._cancelPromise) {
                this._cancelPromise = new Promise((_, reject) => {
                    this._cancelReject = () => reject(new Error('Cancelled'));
                });
            }
            return this._cancelPromise;
        }

        /** Show the cancel button (call during cancellable phases). */
        showCancel() {
            if (this._cancelBtn) this._cancelBtn.style.display = '';
        }

        /** Hide the cancel button (call during non-cancellable phases). */
        hideCancel() {
            if (this._cancelBtn) this._cancelBtn.style.display = 'none';
        }

        /** Force dismiss without the complete animation. Returns a Promise. */
        dismiss() {
            this._stopSpinner();
            return this._fadeOut();
        }

        // ── Internal ──────────────────────────────────────────────────────────

        _build() {
            this._backdrop = el('div', 'dialing-backdrop');

            const modal = el('div', 'dialing-modal');

            // Header: logo
            const header = el('div', 'dialing-header');
            const logo   = el('div', 'dialing-logo', '🧅 The Onion Shell');
            header.appendChild(logo);

            // Connection box
            const box      = el('div', 'dialing-box');
            const boxTitle = el('div', 'dialing-box-title', t('dialing.connecting'));

            // Step list
            const stepsEl = el('div', 'dialing-steps');
            for (const [key, labelKey] of STEP_LABELS) {
                const row  = el('div', 'dialing-step dialing-step--pending');
                const icon = el('span', 'dialing-step-icon', '·');
                const text = el('span', 'dialing-step-text', t(labelKey));
                row.appendChild(icon);
                row.appendChild(text);
                stepsEl.appendChild(row);
                this._stepEls[key] = { row, icon, text };
            }

            // Progress bar (hidden until 'bootstrap' step)
            const progressWrap  = el('div', 'dialing-progress-wrap');
            progressWrap.style.display = 'none';
            const progressTrack = el('div', 'dialing-progress-track');
            this._progressBar   = el('div', 'dialing-progress-bar');
            progressTrack.appendChild(this._progressBar);
            this._progressLabel = el('div', 'dialing-progress-label', '0%');
            progressWrap.appendChild(progressTrack);
            progressWrap.appendChild(this._progressLabel);
            this._progressWrap = progressWrap;

            // Cancel button (hidden initially, shown during cancellable phases)
            const cancelBtn = el('button', 'dialing-cancel', t('dialing.cancel') || 'Cancel');
            cancelBtn.style.display = 'none';
            cancelBtn.addEventListener('click', () => {
                if (this._cancelReject) this._cancelReject();
            });
            this._cancelBtn = cancelBtn;

            box.appendChild(boxTitle);
            box.appendChild(stepsEl);
            box.appendChild(progressWrap);
            box.appendChild(cancelBtn);

            modal.appendChild(header);
            modal.appendChild(box);
            this._backdrop.appendChild(modal);
        }

        _activateStep(key) {
            // Mark the previously active step done
            if (this._currentStep && this._currentStep !== key) {
                this._markDone(this._currentStep);
            }
            this._currentStep = key;
            const s = this._stepEls[key];
            if (!s) return;
            s.row.className    = 'dialing-step dialing-step--active';
            s.icon.textContent = SPINNER[this._spinnerFrame];
        }

        _markDone(key) {
            const s = this._stepEls[key];
            if (!s) return;
            s.row.className    = 'dialing-step dialing-step--done';
            s.icon.textContent = '✓';
        }

        _startSpinner() {
            this._spinnerTimer = setInterval(() => {
                this._spinnerFrame = (this._spinnerFrame + 1) % SPINNER.length;
                const s = this._stepEls[this._currentStep];
                if (s && s.row.classList.contains('dialing-step--active')) {
                    s.icon.textContent = SPINNER[this._spinnerFrame];
                }
            }, 180);
        }

        _stopSpinner() {
            if (this._spinnerTimer) {
                clearInterval(this._spinnerTimer);
                this._spinnerTimer = null;
            }
        }

        _relabel() {
            const boxTitle = this._backdrop?.querySelector('.dialing-box-title');
            if (boxTitle) boxTitle.textContent = t('dialing.connecting');
            for (const [key, labelKey] of STEP_LABELS) {
                if (this._stepEls[key]) {
                    this._stepEls[key].text.textContent = t(labelKey);
                }
            }
        }

        _fadeOut() {
            if (this._localeHandler) {
                window.removeEventListener('i18n-locale-changed', this._localeHandler);
                this._localeHandler = null;
            }
            return new Promise((resolve) => {
                this._backdrop.classList.add('dialing-backdrop--fading');
                let done = false;
                const cleanup = () => {
                    if (done) return;
                    done = true;
                    this._backdrop.remove();
                    resolve();
                };
                this._backdrop.addEventListener('animationend', cleanup, { once: true });
                // Fallback: if animationend never fires (prefers-reduced-motion), clean up anyway.
                setTimeout(cleanup, 350);
            });
        }
    }

    window.OshDialingModal = DialingModal;
})();
