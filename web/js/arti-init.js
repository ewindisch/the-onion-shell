// Arti WASM initializer — extracted from index.html inline script.
// Uses import.meta.url so relative paths resolve correctly from js/ subdirectory.
if (window.__oshCaps?.ok) {
    const { default: init, ArtiBridge } = await import(new URL('../arti-pkg/arti_bridge.js', import.meta.url).href);
    try {
        // Fetch the gzip-compressed WASM, decompress client-side, and pass
        // the decompressed stream directly to init() so it can use
        // instantiateStreaming — works on any IPFS gateway or static server.
        const gzResp = await fetch(new URL('../arti-pkg/arti_bridge_bg.wasm.gz', import.meta.url).href, { cache: 'no-store' });
        // Verify integrity of compressed WASM bytes against build-time hash.
        // Read the body once into an ArrayBuffer, hash it, then reuse the
        // same buffer for decompression — avoids holding two copies of the
        // compressed WASM in memory simultaneously.
        if (!window.__oshHashes?.['arti-pkg/arti_bridge_bg.wasm.gz']) {
            throw new Error('[Arti] No integrity hash available — refusing to load WASM');
        }
        const compressedBuf = await gzResp.arrayBuffer();
        const digest = await crypto.subtle.digest('SHA-256', compressedBuf);
        const digestBytes = new Uint8Array(digest);
        let bin = '';
        for (let i = 0; i < digestBytes.length; i++) bin += String.fromCharCode(digestBytes[i]);
        const actual = 'sha256-' + btoa(bin);
        if (actual !== window.__oshHashes['arti-pkg/arti_bridge_bg.wasm.gz']) {
            throw new Error('[Arti] WASM integrity check failed');
        }
        const gzStream = new ReadableStream({
            start(controller) {
                controller.enqueue(new Uint8Array(compressedBuf));
                controller.close();
            }
        });
        const wasmResp = new Response(
            gzStream.pipeThrough(new DecompressionStream('gzip')),
            { headers: { 'Content-Type': 'application/wasm' } }
        );
        await init(wasmResp);
        window.arti = { ArtiBridge };
        console.log('[Arti] WASM initialized');
        document.dispatchEvent(new Event('arti-ready'));
    } catch (e) {
        console.error('[Arti] Failed to initialize:', e);
        // Signal failure so boot.js can fail fast instead of polling 30 s.
        window.__artiFailed = true;
        document.dispatchEvent(new Event('arti-failed'));
    }
}
