// Service Worker registration — extracted from index.html inline script.
// Placed last so all other scripts have registered their event listeners
// before the SW registration fires.
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('service-worker.js').then(function(reg) {
        reg.addEventListener('updatefound', function() {
            var newSW = reg.installing;
            newSW.addEventListener('statechange', function() {
                if (newSW.state === 'installed' && navigator.serviceWorker.controller) {
                    // A new SW is waiting — notify the status widget.
                    window.dispatchEvent(new CustomEvent('sw-update-available', {
                        detail: { registration: reg }
                    }));
                }
            });
        });
    }).catch(function(err) {
        console.warn('[SW] Registration failed:', err);
    });

    // When the new SW takes control, reload the page to use fresh assets.
    navigator.serviceWorker.addEventListener('controllerchange', function() {
        window.location.reload();
    });
}
