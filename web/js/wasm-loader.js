/**
 * wasm-loader.js — Web Worker that fetches, decompresses, and compiles a
 * gzip-compressed WASM module entirely off the main thread.
 *
 * The compiled WebAssembly.Module is transferred back to the caller via
 * postMessage.  The main thread then calls WebAssembly.instantiate() with
 * the pre-compiled module, which is fast (no compilation needed).
 *
 * Message in:  { url: string, expectedHash?: string }
 *              — absolute URL of the .wasm.gz file; expectedHash is optional
 *                "sha256-<base64>" digest of the compressed bytes
 * Message out: { module }        — compiled WebAssembly.Module (transferred)
 *              { error: string } — on failure
 */
self.onmessage = async function ({ data: { url, expectedHash } }) {
    try {
        const resp = await fetch(url, { cache: 'no-store' });
        if (!resp.ok) {
            self.postMessage({ error: `HTTP ${resp.status} fetching WASM` });
            return;
        }
        // Verify integrity of the compressed bytes before decompression.
        // Read the body once into an ArrayBuffer, hash it, then reuse the
        // same buffer for decompression — avoids holding two copies of the
        // compressed WASM in memory simultaneously.
        if (!expectedHash) {
            self.postMessage({ error: 'No integrity hash provided — refusing to load WASM' });
            return;
        }
        const compressedBuf = await resp.arrayBuffer();
        const digest = await crypto.subtle.digest('SHA-256', compressedBuf);
        const digestBytes = new Uint8Array(digest);
        let bin = '';
        for (let i = 0; i < digestBytes.length; i++) bin += String.fromCharCode(digestBytes[i]);
        const actual = 'sha256-' + btoa(bin);
        if (actual !== expectedHash) {
            self.postMessage({ error: `WASM integrity check failed: expected ${expectedHash}, got ${actual}` });
            return;
        }
        // Decompress gzip in the Worker — keeps DecompressionStream microtasks
        // entirely off the main thread.  Feed the already-buffered bytes as a
        // ReadableStream so DecompressionStream can consume them.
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
        const module = await WebAssembly.compileStreaming(wasmResp);
        // WebAssembly.Module is transferable in all modern browsers (zero-copy).
        // Fall back to structured clone if the engine doesn't support transfer.
        try {
            self.postMessage({ module }, [module]);
        } catch (_) {
            self.postMessage({ module });
        }
    } catch (e) {
        self.postMessage({ error: String(e) });
    }
};
