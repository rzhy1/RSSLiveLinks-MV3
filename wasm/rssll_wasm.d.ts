/* tslint:disable */
/* eslint-disable */

export function add_deleted_state_json(deleted_guids_json: string, deleted_states_json: string, deleted_count: number, guid: string, state: number): string;

export function calculate_expire_time_ms_wasm(updated_ms: number, pub_date_ms: number | null | undefined, feed_ttl_minutes: number, default_ttl_minutes: number, refresh_minutes: number | null | undefined, now_ms: number): number;

/**
 * Exposes a stable adapter version for startup diagnostics and parity checks.
 */
export function core_version(): string;

/**
 * Recomputes unread/unseen counters from the persisted GUID and seen-state maps.
 */
export function count_seen_states_json(item_guids_json: string, seen_states_json: string): string;

export function detect_content_format_wasm(content: string): string;

/**
 * Applies the existing Feed item-diff rules to JSON data supplied by the JS adapter.
 */
export function diff_items_json(old_guids_json: string, old_items_json: string, new_items_json: string, update_cycle_id: number): string;

export function is_likely_feed_content_wasm(content: string): boolean;

/**
 * Computes the existing mergeConfig result without writing browser localStorage.
 */
export function merge_config_plan_json(current_options_json: string, current_seen_states_json: string, incoming_config_json: string, existing_urls_json: string): string;

export function merge_seen_states_json(deleted_states_json: string, current_states_json: string): string;

export function next_request_generation_wasm(current: number): number;

export function normalize_url_wasm(value: string): string;

/**
 * Parses RSS, Atom or JSON Feed and returns a normalized JSON payload.
 */
export function parse_feed_json(source: string, feed_url: string, existing_favicon_url?: string | null): string;

/**
 * Produces bookmark create/move/update/delete operations; JS executes Chrome APIs.
 */
export function plan_bookmark_updates_json(items_json: string, bookmarks_json: string): string;

export function proxy_preference_after_result_json(prefer_proxy: boolean, proxy_loads: number, used_proxy: boolean): string;

export function proxy_request_decision_json(prefer_proxy: boolean, proxy_loads: number): string;

/**
 * Normalizes replacement settings and seen-state data; JS retains persistence and callbacks.
 */
export function replace_config_plan_json(incoming_config_json: string): string;

export function retry_delay_ms_wasm(fail_count: number, normal_delay_ms: number): number;

/**
 * Calculates one seen/read state transition; JavaScript remains responsible for callbacks.
 */
export function seen_state_transition_json(current: number, operation: string): string;

/**
 * Returns the legacy-compatible source hash used by existing Feed records.
 */
export function source_hash(text: string): string;

export function stale_request_threshold_ms_wasm(timeout_seconds: number): number;

export function trim_deleted_states_json(deleted_guids_json: string, deleted_states_json: string, deleted_count: number, size: number): string;

export function trim_feed_items_json(item_guids_json: string, items_by_guid_json: string, max_items: number): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly add_deleted_state_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly calculate_expire_time_ms_wasm: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly core_version: (a: number) => void;
    readonly count_seen_states_json: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly detect_content_format_wasm: (a: number, b: number, c: number) => void;
    readonly diff_items_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly is_likely_feed_content_wasm: (a: number, b: number) => number;
    readonly merge_config_plan_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly merge_seen_states_json: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly next_request_generation_wasm: (a: number) => number;
    readonly normalize_url_wasm: (a: number, b: number, c: number) => void;
    readonly parse_feed_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly plan_bookmark_updates_json: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly proxy_preference_after_result_json: (a: number, b: number, c: number, d: number) => void;
    readonly proxy_request_decision_json: (a: number, b: number, c: number) => void;
    readonly replace_config_plan_json: (a: number, b: number, c: number) => void;
    readonly retry_delay_ms_wasm: (a: number, b: number) => number;
    readonly seen_state_transition_json: (a: number, b: number, c: number, d: number) => void;
    readonly source_hash: (a: number, b: number, c: number) => void;
    readonly stale_request_threshold_ms_wasm: (a: number) => number;
    readonly trim_deleted_states_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly trim_feed_items_json: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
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
