/**
 * disclaimer.js — First-load disclaimer modal for Osh.
 *
 * Shows a modal on first visit explaining the threat model and legal notice.
 * Acceptance is stored as a cookie (no personal data — purely a UI flag).
 * The modal does not appear on return visits or PWA launches after acceptance.
 *
 * Returns a Promise that resolves true (accepted) or false (denied).
 * Callers must gate any Tor connection on acceptance.
 */

const DISCLAIMER_COOKIE = 'osh-accepted';
const COOKIE_MAX_AGE    = 365 * 24 * 60 * 60; // 1 year, seconds

function hasAccepted() {
    return document.cookie.split(';').some(
        (c) => c.trim().startsWith(DISCLAIMER_COOKIE + '=')
    );
}

function setAccepted() {
    document.cookie = [
        `${DISCLAIMER_COOKIE}=1`,
        `max-age=${COOKIE_MAX_AGE}`,
        'SameSite=Strict',
    ].join('; ');
}

/** Create a DOM element with optional className and textContent. */
function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls)  e.className   = cls;
    if (text) e.textContent = text;
    return e;
}

/** Append multiple children to a parent element. */
function append(parent, ...children) {
    children.forEach((c) => parent.appendChild(c));
    return parent;
}

/** Shorthand for window.i18n.t — falls back to key if i18n not ready. */
function t(key, params) {
    return window.i18n ? window.i18n.t(key, params) : key;
}

/** Build and return the modal DOM tree. */
function buildModal() {
    const modal = el('div', 'disclaimer-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'disclaimer-title');

    // Language selector at top of modal
    if (window.buildLangSelector) {
        const selectorWrap = el('div', 'disclaimer-lang-wrap');
        selectorWrap.appendChild(window.buildLangSelector());
        modal.appendChild(selectorWrap);
    }

    // Title
    const title = el('h2', 'disclaimer-title', t('disclaimer.title'));
    title.id = 'disclaimer-title';

    // Body wrapper
    const body = el('div', 'disclaimer-body');

    // Affiliation notice
    const affil = el('p', 'disclaimer-affiliation');
    const affiliStrong = el('strong');
    affiliStrong.textContent = t('disclaimer.affiliation');
    append(affil, affiliStrong,
        document.createTextNode(t('disclaimer.affiliation_trademark')));

    // What this tool does
    const h3what = el('h3', 'disclaimer-section-heading', t('disclaimer.what_heading'));
    const pwhat = el('p');
    pwhat.textContent = t('disclaimer.what_body');

    // Threat model
    const h3threat = el('h3', 'disclaimer-section-heading', t('disclaimer.threats_heading'));
    const ul = el('ul', 'disclaimer-list');

    const threats = [
        ['disclaimer.threat_snowflake_label', 'disclaimer.threat_snowflake'],
        ['disclaimer.threat_exit_label',      'disclaimer.threat_exit'],
        ['disclaimer.threat_supply_label',    'disclaimer.threat_supply'],
        ['disclaimer.threat_pwa_label',       'disclaimer.threat_pwa'],
        ['disclaimer.threat_warranty_label',  'disclaimer.threat_warranty'],
    ];

    threats.forEach(([labelKey, detailKey]) => {
        const li = el('li');
        const strong = el('strong', null, t(labelKey));
        append(li, strong, document.createTextNode(t(detailKey)));
        ul.appendChild(li);
    });

    // No personal data section
    const h3data = el('h3', 'disclaimer-section-heading', t('disclaimer.data_heading'));
    const pdata = el('p');
    pdata.textContent = t('disclaimer.data_body');

    append(body, affil, h3what, pwhat, h3threat, ul, h3data, pdata);

    // Action buttons
    const actions = el('div', 'disclaimer-actions');

    const denyBtn = el('button', 'disclaimer-btn disclaimer-btn-deny', t('disclaimer.deny'));
    denyBtn.id = 'disclaimer-deny';

    const acceptBtn = el('button', 'disclaimer-btn disclaimer-btn-accept', t('disclaimer.accept'));
    acceptBtn.id = 'disclaimer-accept';

    append(actions, denyBtn, acceptBtn);
    append(modal, title, body, actions);
    return modal;
}

/**
 * Show the disclaimer modal.
 * Resolves immediately if the user has already accepted (cookie present).
 * Otherwise renders the modal and resolves after user interaction.
 *
 * @returns {Promise<boolean>} true = accepted, false = denied
 */
function showDisclaimer() {
    if (hasAccepted()) return Promise.resolve(true);

    return new Promise((resolve) => {
        const backdrop = el('div', 'disclaimer-backdrop');
        backdrop.id = 'disclaimer-backdrop';
        backdrop.appendChild(buildModal());
        document.body.appendChild(backdrop);

        // Focus the accept button for keyboard accessibility
        requestAnimationFrame(() => {
            document.getElementById('disclaimer-accept')?.focus();
        });

        // Re-build modal in place on locale change (backdrop + resolve closure persist)
        function onLocaleChange() {
            const oldModal = backdrop.querySelector('.disclaimer-modal');
            if (oldModal) {
                const newModal = buildModal();
                backdrop.replaceChild(newModal, oldModal);
                // Re-wire buttons on the new modal
                wireButtons();
                requestAnimationFrame(() => {
                    document.getElementById('disclaimer-accept')?.focus();
                });
            }
        }
        window.addEventListener('i18n-locale-changed', onLocaleChange);

        function wireButtons() {
            document.getElementById('disclaimer-deny').addEventListener('click', () => {
                window.removeEventListener('i18n-locale-changed', onLocaleChange);
                backdrop.remove();
                resolve(false);
            });

            document.getElementById('disclaimer-accept').addEventListener('click', () => {
                window.removeEventListener('i18n-locale-changed', onLocaleChange);
                setAccepted();
                backdrop.classList.add('disclaimer-backdrop--fading');
                backdrop.addEventListener('animationend', () => backdrop.remove(),
                    { once: true });
                resolve(true);
            });
        }

        wireButtons();
    });
}

window.showDisclaimer = showDisclaimer;
