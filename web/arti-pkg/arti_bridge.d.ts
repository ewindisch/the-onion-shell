/* tslint:disable */
/* eslint-disable */
/**
 * Initialize the Arti bridge
 * This sets up panic hooks and logging
 */
export function init(): void;
/**
 * Represents a Tor connection that routes through Arti
 */
export class ArtiBridge {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Reset circuit isolation — the next connection will use a fresh Tor circuit.
   */
  new_circuit(): Promise<void>;
  /**
   * Connect to an onion service through the provided JS connection
   */
  connect_onion(js_connection: any, onion_address: string): Promise<any>;
  /**
   * Export the directory cache after a successful bootstrap.
   *
   * Returns `{data: Uint8Array, valid_until_ms: number}` or `null`.
   * Store the result in IndexedDB and pass `data` back to `import_dir_cache()`
   * on the next page load to accelerate bootstrap.
   */
  export_dir_cache(): Promise<any>;
  /**
   * Return circuit info as a JSON string.
   */
  get_circuit_info(): Promise<any>;
  /**
   * Pre-load a directory cache snapshot before bootstrapping.
   *
   * Call this with bytes previously returned by `export_dir_cache()` before
   * calling `bootstrap_with_progress()`.  If the snapshot is valid, Arti will
   * start from a pre-populated directory store and only need to download a
   * consensus diff instead of the full microdescriptor set, reducing cold-start
   * time from ~5–15 min to ~30–90 s.
   *
   * Returns `true`; errors in the snapshot are silently ignored at import time
   * and surfaced as a console warning during `bootstrap_with_progress()`.
   */
  import_dir_cache(data: Uint8Array): boolean;
  /**
   * Expose an existing connection as a JS stream at window.__artiConns[conn_id].
   * After this the conn_id is owned by JS/Go; Rust read/write will no longer work.
   * Returns conn_id (as a float) for passing to Go's "connect-arti <id>" SSH ctl command.
   */
  expose_connection(conn_id: number): Promise<number>;
  /**
   * Bootstrap Tor using the provided JS connection, calling progress_cb({frac, msg})
   * for each bootstrap status update. Resolves when ready for traffic.
   * After this succeeds, use connect_onion_bootstrapped() instead of connect_onion().
   */
  bootstrap_with_progress(js_connection: any, progress_cb: Function): Promise<void>;
  /**
   * Connect to an onion service using the pre-bootstrapped router.
   * Requires bootstrap_with_progress() to have completed first.
   */
  connect_onion_bootstrapped(onion_address: string): Promise<any>;
  /**
   * Create a new Arti bridge instance
   */
  constructor();
  /**
   * Read data from an established Tor connection
   */
  read(connection_id: number, buffer_size: number): Promise<any>;
  /**
   * Close a Tor connection
   */
  close(connection_id: number): Promise<void>;
  /**
   * Write data to an established Tor connection
   */
  write(connection_id: number, data: Uint8Array): Promise<number>;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_artibridge_free: (a: number, b: number) => void;
  readonly artibridge_bootstrap_with_progress: (a: number, b: any, c: any) => any;
  readonly artibridge_close: (a: number, b: number) => any;
  readonly artibridge_connect_onion: (a: number, b: any, c: number, d: number) => any;
  readonly artibridge_connect_onion_bootstrapped: (a: number, b: number, c: number) => any;
  readonly artibridge_export_dir_cache: (a: number) => any;
  readonly artibridge_expose_connection: (a: number, b: number) => any;
  readonly artibridge_get_circuit_info: (a: number) => any;
  readonly artibridge_import_dir_cache: (a: number, b: number, c: number) => number;
  readonly artibridge_new: () => number;
  readonly artibridge_new_circuit: (a: number) => any;
  readonly artibridge_read: (a: number, b: number, c: number) => any;
  readonly artibridge_write: (a: number, b: number, c: number, d: number) => any;
  readonly init: () => void;
  readonly wasm_bindgen__convert__closures_____invoke__haeb9679c6f63d276: (a: number, b: number) => any;
  readonly wasm_bindgen__closure__destroy__h93f28279137261cc: (a: number, b: number) => void;
  readonly wasm_bindgen__convert__closures_____invoke__h60a137db048c403f: (a: number, b: number, c: any) => any;
  readonly wasm_bindgen__convert__closures_____invoke__h489c66bdddaca122: (a: number, b: number) => void;
  readonly wasm_bindgen__closure__destroy__h541000f98057000f: (a: number, b: number) => void;
  readonly wasm_bindgen__convert__closures_____invoke__h9acfc3f698ad64a0: (a: number, b: number, c: any) => void;
  readonly wasm_bindgen__closure__destroy__h663abcfb499f9fc4: (a: number, b: number) => void;
  readonly wasm_bindgen__convert__closures_____invoke__h26de3ed65de414ed: (a: number, b: number, c: any, d: any) => void;
  readonly __wbindgen_malloc_command_export: (a: number, b: number) => number;
  readonly __wbindgen_realloc_command_export: (a: number, b: number, c: number, d: number) => number;
  readonly __wbindgen_exn_store_command_export: (a: number) => void;
  readonly __externref_table_alloc_command_export: () => number;
  readonly __wbindgen_externrefs: WebAssembly.Table;
  readonly __wbindgen_free_command_export: (a: number, b: number, c: number) => void;
  readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;
/**
* Instantiates the given `module`, which can either be bytes or
* a precompiled `WebAssembly.Module`.
*
* @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
*
* @returns {InitOutput}
*/
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
* If `module_or_path` is {RequestInfo} or {URL}, makes a request and
* for everything else, calls `WebAssembly.instantiate` directly.
*
* @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
*
* @returns {Promise<InitOutput>}
*/
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
