const DELIVERY_STATE_KEY = Symbol.for("@quintinshaw/pi-dynamic-workflows:delivery-state");
export const DEFAULT_STREAMING_ACK_TIMEOUT_MS = 60_000;
/** Called during module evaluation, before the extension factory can claim a staged manager. */
export function acquireDeliveryState(fallbackHost) {
    const root = globalThis;
    const existing = root[DELIVERY_STATE_KEY];
    if (existing !== undefined) {
        const state = existing;
        if (state?.schemaVersion !== 1 ||
            !(state.sessionEndpoints instanceof Map) ||
            !(state.boundSessionSends instanceof Map) ||
            !(state.senderVersions instanceof Map) ||
            !(state.inFlightDeliveries instanceof Map) ||
            !(state.activeStreamingWaiters instanceof Set) ||
            !(state.deliveryRetries instanceof Map) ||
            !(state.deliveredAwaitingClear instanceof Map) ||
            !(state.probedSessionIds instanceof Set) ||
            !(state.prototypePatches instanceof WeakMap) ||
            !(state.ownedWrappers instanceof WeakMap) ||
            !(state.recoveryCells instanceof WeakMap) ||
            !(state.managerVersions instanceof WeakMap) ||
            !Number.isSafeInteger(state.inFlightSeq) ||
            state.inFlightSeq < 0 ||
            typeof state.streamingAckTimeoutMs !== "number" ||
            typeof state.hostAgentSession !== "function") {
            throw new Error("Workflow delivery state protocol is incompatible; restart Pi before loading this extension. Live ownership was not changed.");
        }
        return state;
    }
    const state = {
        schemaVersion: 1,
        sessionEndpoints: new Map(),
        boundSessionSends: new Map(),
        senderVersions: new Map(),
        inFlightDeliveries: new Map(),
        inFlightSeq: 0,
        streamingAckTimeoutMs: DEFAULT_STREAMING_ACK_TIMEOUT_MS,
        activeStreamingWaiters: new Set(),
        deliveryRetries: new Map(),
        deliveredAwaitingClear: new Map(),
        probedSessionIds: new Set(),
        hostAgentSession: fallbackHost,
        prototypePatches: new WeakMap(),
        ownedWrappers: new WeakMap(),
        recoveryCells: new WeakMap(),
        managerVersions: new WeakMap(),
    };
    root[DELIVERY_STATE_KEY] = state;
    return state;
}
