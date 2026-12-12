import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorkflowAgentSnapshot } from "./display.js";
import type { PersistedRunState } from "./run-persistence.js";
import type { WorkflowManager } from "./workflow-manager.js";
export interface WorkflowProgressAgent {
    id: number;
    label: string;
    status: WorkflowAgentSnapshot["status"];
    phase?: string;
    model?: string;
    tokens?: number;
    estimatedTokens?: boolean;
    promptPreview?: string;
    resultPreview?: string;
    error?: string;
    sessionFile?: string;
}
/** `agentIds` is complete; `agents` contains only rows changed since the previous entry. */
export interface WorkflowProgress {
    version: 1;
    runId: string;
    name: string;
    status: Exclude<PersistedRunState["status"], "pending">;
    cwd: string;
    currentPhase?: string;
    agentCount: number;
    runningCount: number;
    doneCount: number;
    errorCount: number;
    tokens?: number;
    estimatedTokens?: boolean;
    cost?: number;
    durationMs?: number;
    resultPreview?: string;
    error?: string;
    agentIds: number[];
    agents: WorkflowProgressAgent[];
}
/** Publish display state as native Pi session entries, outside model context. */
export declare function installWorkflowProgress(pi: Pick<ExtensionAPI, "appendEntry">, manager: WorkflowManager, sessionId: string): (reason?: "handoff" | "shutdown") => void;
