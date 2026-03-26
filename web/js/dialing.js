/**
 * dialing.js — AOL-style dialing modal + persistent connection manager for Osh.
 *
 * During boot the modal shows animated step indicators and a progress bar.
 * After connection it stays in the DOM (hidden) and can be re-opened from the
 * status chip to manage the connection: New Circuit, Disconnect, Retry, etc.
 *
 * Usage:
 *   const dialing = new OshDialingModal();
 *   dialing.show();                        // full-screen boot modal
 *   dialing.step('snowflake');
 *   dialing.progress(0.47, 'Loading descriptors');
 *   await dialing.complete();              // flash → hide (stays in DOM)
 *   dialing.toggle();                      // re-open from status chip
 *   dialing.setActions([{ label: 'New Circuit', handler: fn }]);
 *   dialing.setCircuitInfo('bridge: Snowflake\nstreams: 1');
 *   dialing.dismiss();                     // hide (stays in DOM)
 */

(function () {
    'use strict';

    const STEP_KEYS = ['init', 'session', 'config', 'arti', 'kernel', 'snowflake', 'bootstrap', 'connected'];
    const SPINNER = ['◌', '◔', '◑', '◕'];

    function t(key, params) {
        return window.i18n ? window.i18n.t(key, params) : key;
    }

    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }

    /** Remove all children from a DOM element (safe alternative to innerHTML=''). */
    function clearChildren(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
    }

    const STEP_LABELS = [
        ['init',      'dialing.step_init'],
        ['session',   'dialing.step_session'],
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
            this._stepsEl       = null;
            this._stepEls       = {};
            this._progressWrap  = null;
            this._progressBar   = null;
            this._progressLabel = null;
            this._actionsEl     = null;
            this._circuitEl     = null;
            this._cancelBtn     = null;
            this._cancelPromise = null;
            this._cancelReject  = null;
            this._confirmTimer  = null;
            this._confirmId     = null;
            this._spinnerTimer  = null;
            this._spinnerFrame  = 0;
            this._localeHandler = null;
            this._connecting    = false;
            this._built         = false;
        }

        // ── Public API ────────────────────────────────────────────────────────

        /** Show the modal (full-screen boot backdrop). */
        show() {
            if (!this._built) {
                this._build();
                document.body.appendChild(this._backdrop);
                this._built = true;
            }
            this._backdrop.className = 'dialing-backdrop';
            this._backdrop.style.display = '';
            this._activateStep('init');
            this._startSpinner();
            this._connecting = true;

            if (!this._localeHandler) {
                window.i18nReady?.then(() => this._relabel());
                this._localeHandler = () => this._relabel();
                window.addEventListener('i18n-locale-changed', this._localeHandler);
            }

            return this;
        }

        /** Show the modal with a lighter backdrop (for post-boot toggle). */
        showAsPanel() {
            if (!this._built) {
                this._build();
                document.body.appendChild(this._backdrop);
                this._built = true;
            }
            this._backdrop.className = 'dialing-backdrop dialing-backdrop--light';
            this._backdrop.style.display = '';
        }

        /** Advance to the named step, marking the previous one done. */
        step(key) {
            this._connecting = true;
            this._activateStep(key);
            if (key === 'bootstrap') {
                this._progressWrap.style.display = '';
            }
        }

        /** Update the progress bar (frac 0–1) and optionally the step text. */
        progress(frac, msg) {
            const pct = Math.round(frac * 100);
            if (this._progressBar) this._progressBar.style.width = pct + '%';
            if (this._progressLabel) this._progressLabel.textContent = pct + '%';
            if (msg) this.setStepText(msg);
        }

        /** Mark current step as failed, stop spinner. Modal stays visible. */
        error(msg) {
            this._connecting = false;
            this._stopSpinner();
            const s = this._stepEls[this._currentStep];
            if (s) {
                s.row.className = 'dialing-step dialing-step--error';
                s.icon.textContent = '✗';
            }
            if (msg && this._circuitEl) {
                this._circuitEl.textContent = msg;
                this._circuitEl.style.display = '';
            }
        }

        /** Flash "You've got Tor!", then hide (stays in DOM). Returns a Promise. */
        async complete() {
            this._connecting = false;
            this._stopSpinner();

            this._markDone(this._currentStep);
            this._activateStep('connected');
            this._markDone('connected');

            const box = this._backdrop.querySelector('.dialing-box');
            let flash = null;
            if (box) {
                flash = el('div', 'dialing-connected-flash', t('dialing.connected_flash'));
                box.appendChild(flash);
            }

            await new Promise(r => setTimeout(r, 1200));
            if (flash) flash.remove();
            this._hide();
        }

        /** Hide the modal (stays in DOM for re-opening). */
        dismiss() {
            this._stopSpinner();
            this._hide();
        }

        /** Toggle visibility. Refuses to hide during connecting. */
        toggle() {
            if (!this._built) return;
            if (this.isVisible()) {
                if (this._connecting) return;
                this._hide();
            } else {
                this.showAsPanel();
            }
        }

        /** Whether the modal is currently visible. */
        isVisible() {
            return this._built && this._backdrop.style.display !== 'none';
        }

        /** Reset the cancel signal for reuse across connections. */
        resetCancel() {
            this._cancelPromise = null;
            this._cancelReject = null;
        }

        /** Returns a Promise that rejects on Cancel click. Reset with resetCancel(). */
        get cancelSignal() {
            if (!this._cancelPromise) {
                this._cancelPromise = new Promise((_, reject) => {
                    this._cancelReject = () => reject(new Error('Cancelled'));
                });
            }
            return this._cancelPromise;
        }

        showCancel() { if (this._cancelBtn) this._cancelBtn.style.display = ''; }
        hideCancel() { if (this._cancelBtn) this._cancelBtn.style.display = 'none'; }

        /** Replace the action button row. Each action: { label, handler, style?, id?, confirm?, confirmText? }. */
        setActions(actions) {
            if (!this._actionsEl) return;
            if (this._confirmTimer) { clearTimeout(this._confirmTimer); this._confirmTimer = null; }
            this._confirmId = null;
            clearChildren(this._actionsEl);
            if (!actions || actions.length === 0) {
                this._actionsEl.style.display = 'none';
                return;
            }
            this._actionsEl.style.display = '';
            for (const action of actions) {
                const btn = el('button', 'dialing-action', action.label);
                if (action.style === 'danger') btn.classList.add('dialing-action--danger');
                btn.addEventListener('click', () => {
                    if (action.confirm && !this._handleConfirm(action, btn)) return;
                    action.handler();
                });
                this._actionsEl.appendChild(btn);
            }
        }

        /** Show circuit info below the step list. */
        setCircuitInfo(text) {
            if (!this._circuitEl) return;
            if (text) {
                this._circuitEl.textContent = text;
                this._circuitEl.style.display = '';
            } else {
                this._circuitEl.textContent = '';
                this._circuitEl.style.display = 'none';
            }
        }

        /** Update the active step's text label. */
        setStepText(text) {
            const s = this._stepEls[this._currentStep];
            if (s && text) s.text.textContent = text;
        }

        /** Fade steps to indicate they're secondary (connected state). */
        fadeSteps(fade) {
            if (this._stepsEl) this._stepsEl.style.opacity = fade ? '0.4' : '';
        }

        /** Reset all steps to pending state (for reconnect). */
        resetSteps() {
            this._connecting = false;
            this._stopSpinner();
            for (const [key] of STEP_LABELS) {
                const s = this._stepEls[key];
                if (s) {
                    s.row.className = 'dialing-step dialing-step--pending';
                    s.icon.textContent = '·';
                }
            }
            this._currentStep = null;
            if (this._progressWrap) this._progressWrap.style.display = 'none';
            if (this._progressBar) this._progressBar.style.width = '0%';
            if (this._progressLabel) this._progressLabel.textContent = '0%';
            this.fadeSteps(false);
            this.setCircuitInfo(null);
        }

        // ── Internal ──────────────────────────────────────────────────────────

        _hide() {
            if (this._backdrop) this._backdrop.style.display = 'none';
        }

        _build() {
            this._backdrop = el('div', 'dialing-backdrop');
            this._backdrop.addEventListener('click', (e) => {
                if (e.target === this._backdrop && !this._connecting) this._hide();
            });

            const modal = el('div', 'dialing-modal');

            const header = el('div', 'dialing-header');
            const logo = el('div', 'dialing-logo', '🧅 The Onion Shell');
            header.appendChild(logo);
            const minBtn = el('button', 'dialing-minimize', '—');
            minBtn.title = 'Minimize';
            minBtn.addEventListener('click', () => this._hide());
            header.appendChild(minBtn);

            const box = el('div', 'dialing-box');
            const boxTitle = el('div', 'dialing-box-title', t('dialing.connecting'));

            const stepsEl = el('div', 'dialing-steps');
            for (const [key, labelKey] of STEP_LABELS) {
                const row = el('div', 'dialing-step dialing-step--pending');
                const icon = el('span', 'dialing-step-icon', '·');
                const text = el('span', 'dialing-step-text', t(labelKey));
                row.appendChild(icon);
                row.appendChild(text);
                stepsEl.appendChild(row);
                this._stepEls[key] = { row, icon, text };
            }
            this._stepsEl = stepsEl;

            const circuitEl = el('div', 'dialing-circuit');
            circuitEl.style.display = 'none';
            this._circuitEl = circuitEl;

            const progressWrap = el('div', 'dialing-progress-wrap');
            progressWrap.style.display = 'none';
            const progressTrack = el('div', 'dialing-progress-track');
            this._progressBar = el('div', 'dialing-progress-bar');
            progressTrack.appendChild(this._progressBar);
            this._progressLabel = el('div', 'dialing-progress-label', '0%');
            progressWrap.appendChild(progressTrack);
            progressWrap.appendChild(this._progressLabel);
            this._progressWrap = progressWrap;

            const cancelBtn = el('button', 'dialing-cancel', t('dialing.cancel') || 'Cancel');
            cancelBtn.style.display = 'none';
            cancelBtn.addEventListener('click', () => {
                if (this._cancelReject) this._cancelReject();
            });
            this._cancelBtn = cancelBtn;

            const actionsEl = el('div', 'dialing-actions');
            actionsEl.style.display = 'none';
            this._actionsEl = actionsEl;

            box.appendChild(boxTitle);
            box.appendChild(stepsEl);
            box.appendChild(circuitEl);
            box.appendChild(progressWrap);
            box.appendChild(cancelBtn);
            box.appendChild(actionsEl);

            modal.appendChild(header);
            modal.appendChild(box);
            this._backdrop.appendChild(modal);
        }

        _activateStep(key) {
            if (this._currentStep && this._currentStep !== key) {
                this._markDone(this._currentStep);
            }
            this._currentStep = key;
            const s = this._stepEls[key];
            if (!s) return;
            s.row.className = 'dialing-step dialing-step--active';
            s.icon.textContent = SPINNER[this._spinnerFrame];
        }

        _markDone(key) {
            const s = this._stepEls[key];
            if (!s) return;
            s.row.className = 'dialing-step dialing-step--done';
            s.icon.textContent = '✓';
        }

        _startSpinner() {
            if (this._spinnerTimer) return;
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

        _handleConfirm(action, btn) {
            if (this._confirmId === action.id) {
                this._confirmId = null;
                if (this._confirmTimer) { clearTimeout(this._confirmTimer); this._confirmTimer = null; }
                return true;
            }
            this._confirmId = action.id;
            const origText = btn.textContent;
            const origClass = btn.className;
            btn.textContent = action.confirmText || 'Confirm? Sessions will close';
            btn.className = 'dialing-action dialing-action--confirm';
            this._confirmTimer = setTimeout(() => {
                btn.textContent = origText;
                btn.className = origClass;
                this._confirmId = null;
                this._confirmTimer = null;
            }, 3000);
            return false;
        }
    }

    window.OshDialingModal = DialingModal;
})();
