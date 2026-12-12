/**
 * Host-driven runs (`/workflows exec`) are started by the desktop app, not by a
 * chat turn. Their completion must still land in the transcript, but it must not
 * wake the model with an extra billable turn — the host is already polling the
 * persisted run state and renders the result itself.
 */
import type { WorkflowManager } from "./workflow-manager.js";
/** Remember a run launched through `/workflows exec`. */
export declare function markHostRun(manager: WorkflowManager, runId: string): void;
/** True when the run was launched by the host (silent-origin delivery). */
export declare function isHostRun(manager: WorkflowManager, runId: string): boolean;
