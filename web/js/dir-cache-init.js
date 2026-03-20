// IndexedDB directory cache flag — extracted from index.html inline script.
// Enabled automatically when running as an installed PWA (standalone display
// mode), disabled for normal browser visits.
// See web/js/tor-dir-cache.js for threat model notes.
window.TOR_DIR_CACHE_ENABLED =
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;  // iOS Safari
