/**
 * TorStatusWidget — top-right connection indicator.
 *
 * States:
 *   idle        — initial, no connection attempt
 *   connecting  — Snowflake dialing
 *   bootstrapping — Tor bootstrap in progress
 *   connected   — ready for traffic
 *   error       — something went wrong
 *
 * Public API:
 *   widget.setState(state, {progress, msg, circuitInfo})
 *   widget.setProgress(frac, msg)
 *   widget.setConnected(circuitInfo)
 *   widget.setError(msg)
 */

/** Shorthand — falls back to key if i18n not yet loaded. */
function _t(key, params) {
    return window.i18n ? window.i18n.t(key, params) : key;
}

class TorStatusWidget {
    constructor(container) {
        this._state = 'idle';
        this._frac = 0;
        this._msg = '';
        this._circuitInfo = null;
        this._tooltipVisible = false;

        this._root = document.createElement('div');
        this._root.id = 'tor-status-widget';
        this._root.className = 'tsw tsw-idle';

        this._dot = document.createElement('span');
        this._dot.className = 'tsw-dot';

        this._label = document.createElement('span');
        this._label.className = 'tsw-label';
        this._label.textContent = _t('status.initial');

        this._refresh = document.createElement('button');
        this._refresh.className = 'tsw-refresh';
        this._refresh.title = _t('status.refresh_title');
        this._refresh.textContent = '\u21ba';
        this._refresh.style.display = 'none';
        this._refresh.addEventListener('click', (e) => {
            e.stopPropagation();
            this._onRefresh();
        });

        this._tooltip = document.createElement('div');
        this._tooltip.className = 'tsw-tooltip';
        this._tooltip.style.display = 'none';

        this._root.appendChild(this._dot);
        this._root.appendChild(this._label);
        this._root.appendChild(this._refresh);
        this._root.appendChild(this._tooltip);

        // Hover to show circuit tooltip
        this._root.addEventListener('mouseenter', () => this._showTooltip());
        this._root.addEventListener('mouseleave', () => this._hideTooltip());

        (container || document.body).appendChild(this._root);

        // Re-render labels on locale change
        window.addEventListener('i18n-locale-changed', () => this.setState(this._state));
    }

    /** Set the refresh callback (async function) */
    onRefresh(fn) {
        this._refreshFn = fn;
    }

    setState(state, opts = {}) {
        this._state = state;
        this._root.className = `tsw tsw-${state}`;

        switch (state) {
            case 'idle':
                this._label.textContent = _t('status.idle');
                this._refresh.style.display = 'none';
                break;
            case 'connecting':
                this._label.textContent = _t('status.connecting');
                this._refresh.style.display = 'none';
                break;
            case 'bootstrapping':
                this._frac = opts.frac || this._frac;
                this._msg = opts.msg || this._msg;
                this._label.textContent = _t('status.bootstrapping', { pct: Math.round(this._frac * 100) });
                this._refresh.style.display = 'none';
                break;
            case 'connected':
                this._circuitInfo = opts.circuitInfo || this._circuitInfo;
                this._label.textContent = _t('status.connected');
                this._refresh.title = _t('status.refresh_title');
                this._refresh.style.display = 'inline-flex';
                break;
            case 'error':
                this._msg = opts.msg || this._msg || 'error';
                this._label.textContent = _t('status.error');
                this._label.title = this._msg;
                this._refresh.style.display = 'none';
                break;
        }
    }

    setProgress(frac, msg) {
        this.setState('bootstrapping', { frac, msg });
    }

    setConnected(circuitInfo) {
        this.setState('connected', { circuitInfo });
    }

    setError(msg) {
        this.setState('error', { msg });
    }

    _showTooltip() {
        const lines = [];
        if (this._state === 'connected') {
            lines.push(_t('status.tooltip_connected'));
            lines.push(_t('status.tooltip_bridge'));
            if (this._circuitInfo) {
                try {
                    const info = typeof this._circuitInfo === 'string'
                        ? JSON.parse(this._circuitInfo)
                        : this._circuitInfo;
                    if (info.active_connections != null) {
                        lines.push(_t('status.tooltip_streams', { n: info.active_connections }));
                    }
                } catch (_) {}
            }
        } else if (this._state === 'bootstrapping') {
            lines.push(this._msg || _t('status.bootstrapping', { pct: Math.round(this._frac * 100) }));
        } else if (this._state === 'error') {
            lines.push(this._msg || _t('status.tooltip_error'));
        } else {
            lines.push(_t('status.tooltip_status', { state: this._state }));
        }
        this._tooltip.textContent = lines.join('\n');
        this._tooltip.style.display = 'block';
    }

    _hideTooltip() {
        this._tooltip.style.display = 'none';
    }

    async _onRefresh() {
        if (this._refreshFn) {
            this._refresh.disabled = true;
            this._label.textContent = _t('status.new_circuit');
            try {
                await this._refreshFn();
                this._label.textContent = _t('status.connected');
            } catch (e) {
                console.error('[TorStatus] Refresh failed:', e);
                this._label.textContent = _t('status.connected'); // Still connected, circuit reset
            } finally {
                this._refresh.disabled = false;
            }
        }
    }
}

window.TorStatusWidget = TorStatusWidget;

// PWA update badge — listen for new SW waiting, show subtle "↑ Update" button.
window.addEventListener('sw-update-available', function(e) {
    var reg = e.detail.registration;
    var widget = document.getElementById('tor-status-widget');
    if (!widget || document.getElementById('tsw-update-badge')) return;

    var badge = document.createElement('button');
    badge.id = 'tsw-update-badge';
    badge.className = 'tsw-update-badge';
    badge.textContent = _t('status.update_badge');
    badge.title = _t('status.update_title');
    badge.addEventListener('click', function() {
        badge.disabled = true;
        badge.textContent = _t('status.updating');
        if (reg.waiting) {
            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        }
    });
    window.addEventListener('i18n-locale-changed', function() {
        if (!badge.disabled) {
            badge.textContent = _t('status.update_badge');
            badge.title = _t('status.update_title');
        }
    });
    widget.appendChild(badge);
});
