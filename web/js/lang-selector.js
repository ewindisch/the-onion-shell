/**
 * lang-selector.js — Language picker widget for Osh.
 *
 * buildLangSelector() returns a <select> element.
 * Can be embedded in the page header or in the disclaimer modal.
 */

(function () {
    'use strict';

    function buildLangSelector() {
        const select = document.createElement('select');
        select.className = 'lang-selector';
        select.setAttribute('aria-label', 'Language / \u8bed\u8a00 / \u0632\u0628\u0627\u0646');

        const locales = window.i18n ? window.i18n.LOCALES : { en: { nativeName: 'English' } };
        const current = window.i18n ? window.i18n.currentLocale : 'en';

        for (const [code, meta] of Object.entries(locales)) {
            const opt = document.createElement('option');
            opt.value = code;
            opt.textContent = meta.nativeName;
            if (code === current) opt.selected = true;
            select.appendChild(opt);
        }

        select.addEventListener('change', () => {
            if (window.i18n) window.i18n.setLocale(select.value);
        });

        // Keep in sync when locale changes from elsewhere
        window.addEventListener('i18n-locale-changed', (e) => {
            select.value = e.detail.locale;
        });

        return select;
    }

    window.buildLangSelector = buildLangSelector;

    // Mount in header as light DOM fallback — visible until Go shadow DOM takes over.
    function mountHeader() {
        const controls = document.getElementById('header-controls');
        if (!controls) return;
        if (controls.querySelector('.lang-selector')) return;
        window.i18nReady.then(() => {
            controls.appendChild(buildLangSelector());
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', mountHeader);
    } else {
        mountHeader();
    }
})();
