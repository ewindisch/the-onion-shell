/**
 * i18n.js — Osh localisation core
 *
 * API (all on window.i18n):
 *   t(key, params)   — translate key with optional {param} interpolation
 *   setLocale(code)  — switch locale, persist to localStorage, re-dispatch event
 *   currentLocale    — getter for active locale code
 *   LOCALES          — metadata map
 *
 * window.i18nReady   — Promise that resolves when the initial locale is loaded
 */

(function () {
    'use strict';

    const LOCALES = {
        en:  { nativeName: 'English',  dir: 'ltr' },
        zh:  { nativeName: '\u4e2d\u6587',      dir: 'ltr' },
        fa:  { nativeName: '\u0641\u0627\u0631\u0633\u06cc',    dir: 'rtl' },
        ckb: { nativeName: '\u06a9\u0648\u0631\u062f\u06cc',    dir: 'rtl' },
        kmr: { nativeName: 'Kurd\u00ee',    dir: 'ltr' },
        ru:  { nativeName: '\u0420\u0443\u0441\u0441\u043a\u0438\u0439',  dir: 'ltr' },
        hi:  { nativeName: '\u0939\u093f\u0928\u094d\u0926\u0940',      dir: 'ltr' },
        es:  { nativeName: 'Espa\u00f1ol',  dir: 'ltr' },
        fr:  { nativeName: 'Fran\u00e7ais', dir: 'ltr' },
        bn:  { nativeName: '\u09ac\u09be\u0982\u09b2\u09be',    dir: 'ltr' },
        pt:  { nativeName: 'Portugu\u00eas', dir: 'ltr' },
        id:  { nativeName: 'Indonesia', dir: 'ltr' },
        ja:  { nativeName: '\u65e5\u672c\u8a9e',    dir: 'ltr' },
        sw:  { nativeName: 'Kiswahili', dir: 'ltr' },
        am:  { nativeName: '\u12a0\u121b\u122d\u129b',    dir: 'ltr' },
        so:  { nativeName: 'Soomaali',  dir: 'ltr' },
        he:  { nativeName: '\u05e2\u05d1\u05e8\u05d9\u05ea',    dir: 'rtl' },
    };

    const STORAGE_KEY = 'osh-lang';

    // Loaded message catalogues: en is always present as fallback
    let _catalogues = { en: {} };
    let _currentLocale = 'en';

    // ── Language detection ───────────────────────────────────────────────────

    function detectLocale() {
        // 1. Explicit user choice persisted in localStorage
        const stored = localStorage.getItem(STORAGE_KEY);
        if (stored && LOCALES[stored]) return stored;

        // 2. navigator.language prefix match
        const nav = (navigator.language || '').split('-')[0].toLowerCase();
        if (LOCALES[nav]) return nav;

        // 3. Fallback
        return 'en';
    }

    // ── Fetch helpers ────────────────────────────────────────────────────────

    async function fetchLocale(code) {
        const url = new URL('locales/' + code + '.json', document.baseURI);
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`i18n: failed to load ${code}.json (${resp.status})`);
        return resp.json();
    }

    // ── Core translation function ────────────────────────────────────────────

    function t(key, params) {
        let str = (_catalogues[_currentLocale] && _catalogues[_currentLocale][key])
            || (_catalogues['en'] && _catalogues['en'][key])
            || key;

        if (params) {
            str = str.replace(/\{(\w+)\}/g, (_, k) =>
                params[k] !== undefined ? params[k] : `{${k}}`
            );
        }
        return str;
    }

    // ── setLocale ────────────────────────────────────────────────────────────

    async function setLocale(code) {
        if (!LOCALES[code]) {
            console.warn(`[i18n] Unknown locale: ${code}`);
            return;
        }

        // Load catalogue if not yet cached
        if (!_catalogues[code]) {
            try {
                _catalogues[code] = await fetchLocale(code);
            } catch (e) {
                console.error('[i18n]', e);
                return;
            }
        }

        _currentLocale = code;
        localStorage.setItem(STORAGE_KEY, code);

        // Update <html> attributes
        document.documentElement.lang = code;
        document.documentElement.dir  = LOCALES[code].dir;

        // Update page title
        document.title = t('page.title');

        // Notify all widgets
        window.dispatchEvent(new CustomEvent('i18n-locale-changed', { detail: { locale: code } }));
    }

    // ── Initial load ─────────────────────────────────────────────────────────

    const target = detectLocale();

    const fetches = [fetchLocale('en')];
    if (target !== 'en') fetches.push(fetchLocale(target));

    const ready = Promise.all(fetches).then(([enData, targetData]) => {
        _catalogues['en'] = enData;
        if (targetData) _catalogues[target] = targetData;

        _currentLocale = target;
        document.documentElement.lang = target;
        document.documentElement.dir  = LOCALES[target].dir;
        document.title = t('page.title');
    }).catch((err) => {
        console.error('[i18n] Initial load failed:', err);
    });

    window.i18nReady = ready;

    window.i18n = {
        t,
        setLocale,
        get currentLocale() { return _currentLocale; },
        LOCALES,
    };
})();
