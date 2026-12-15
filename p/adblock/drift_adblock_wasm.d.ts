/* tslint:disable */
/* eslint-disable */

export class FilterEngine {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `{ "block": bool, "redirect": string|null, "exception": bool }`.
     *
     * `source_url` must be the document URL of the tab, not the request URL:
     * third-party rules are decided from it, and a wrong value silently
     * disables most of the list.
     */
    check(url: string, source_url: string, request_type: string): string;
    /**
     * Per-URL cosmetic resources: `hide_selectors`, `exceptions`,
     * `generichide`, `injected_script` and `procedural_actions`.
     */
    cosmetic(url: string): string;
    /**
     * Generic hide rules for the classes and ids a page actually uses.
     * `exceptions` is the list `cosmetic()` returned for the same URL.
     */
    hidden_class_id_selectors(classes: string[], ids: string[], exceptions: string[]): string;
    /**
     * Build an engine from a filter set serialized by `Engine::serialize()`.
     */
    constructor(serialized: Uint8Array);
    /**
     * Load the `$redirect` and `+js(...)` resources, as a JSON array in the
     * shape `adblock::resources::Resource` deserializes (Brave's
     * `resources.json`). Without them a redirect rule degrades to a block and
     * scriptlets never inject.
     */
    useResources(json: string): number;
}

/**
 * Serialize a filter list into the engine's flatbuffer format.
 *
 * This runs **in wasm on purpose**. The flatbuffer's hash tables are built with
 * `FxHasher`, whose output is truncated to `usize`; a 64-bit host build and a
 * 32-bit wasm build therefore disagree on every slot, and a file written by a
 * host build silently loses lookups in the browser (some cosmetic selectors
 * vanish, no error). Building it here keeps the writer and the reader on the
 * same pointer width.
 */
export function buildEngine(list_text: string): Uint8Array;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_filterengine_free: (a: number, b: number) => void;
    readonly buildEngine: (a: number, b: number) => [number, number];
    readonly filterengine_check: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly filterengine_cosmetic: (a: number, b: number, c: number) => [number, number];
    readonly filterengine_hidden_class_id_selectors: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly filterengine_new: (a: number, b: number) => [number, number, number];
    readonly filterengine_useResources: (a: number, b: number, c: number) => [number, number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __externref_table_dealloc: (a: number) => void;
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
