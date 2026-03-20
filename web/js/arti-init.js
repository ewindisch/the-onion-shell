// Arti WASM initializer — extracted from index.html inline script.
// Uses import.meta.url so relative paths resolve correctly from js/ subdirectory.
if (window.__oshCaps?.ok) {
    const { default: init, ArtiBridge } = await import(new URL('../arti-pkg/arti_bridge.js', import.meta.url).href);
    try {
        // Fetch the gzip-compressed WASM, decompress client-side, and pass
        // the decompressed stream directly to init() so it can use
        // instantiateStreaming — works on any IPFS gateway or static server.
        const gzResp = await fetch(new URL('../arti-pkg/arti_bridge_bg.wasm.gz', import.meta.url).href);
        const wasmResp = new Response(
            gzResp.body.pipeThrough(new DecompressionStream('gzip')),
            { headers: { 'Content-Type': 'application/wasm' } }
        );
        await init(wasmResp);
        window.arti = { ArtiBridge };
        console.log('[Arti] WASM initialized');
        document.dispatchEvent(new Event('arti-ready'));
    } catch (e) {
        console.error('[Arti] Failed to initialize:', e);
    }
}
