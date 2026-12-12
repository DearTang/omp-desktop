/**
 * Host-driven runs (`/workflows exec`) are started by the desktop app, not by a
 * chat turn. Their completion must still land in the transcript, but it must not
 * wake the model with an extra billable turn — the host is already polling the
 * persisted run state and renders the result itself.
 */
const hostRuns = new WeakMap();
/** Remember a run launched through `/workflows exec`. */
export function markHostRun(manager, runId) {
    const runs = hostRuns.get(manager);
    if (runs) {
        runs.add(runId);
        return;
    }
    hostRuns.set(manager, new Set([runId]));
}
/** True when the run was launched by the host (silent-origin delivery). */
export function isHostRun(manager, runId) {
    return hostRuns.get(manager)?.has(runId) ?? false;
}
