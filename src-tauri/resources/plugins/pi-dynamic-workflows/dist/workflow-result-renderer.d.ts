import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
/** omp 19 no longer exports these two symbols; RPC mode has no key hints or markdown theme. */
declare const keyHint: (key: string, _hint?: string) => string;
declare const getMarkdownTheme: () => never;
/** Display only: folding never changes the message or what the model receives. */
export declare function createWorkflowResultRenderer(hostKeyHint?: typeof keyHint, hostMarkdownTheme?: typeof getMarkdownTheme): MessageRenderer;
export {};
