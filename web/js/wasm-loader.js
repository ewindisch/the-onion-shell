/**
 * wasm-loader.js — Web Worker that fetches, decompresses, and compiles a
 * gzip-compressed WASM module entirely off the main thread.
 *
 * The compiled WebAssembly.Module is transferred back to the caller via
 * postMessage.  The main thread then calls WebAssembly.instantiate() with
 * the pre-compiled module, which is fast (no compilation needed).
 *
 * Message in:  { url: string }   — absolute URL of the .wasm.gz file
 * Message out: { module }        — compiled WebAssembly.Module (transferred)
 *              { error: string } — on failure
 */
self.onmessage = async function ({ data: { url } }) {
    try {
        const resp = await fetch(url);
        if (!resp.ok) {
            self.postMessage({ error: `HTTP ${resp.status} fetching WASM` });
            return;
        }
        // Decompress gzip in the Worker — keeps DecompressionStream microtasks
        // entirely off the main thread.
        const wasmResp = new Response(
            resp.body.pipeThrough(new DecompressionStream('gzip')),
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
