import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export type CommandOwner = "builtin" | "saved";
/**
 * Pi's built-in slash commands are not part of ExtensionAPI.getCommands().
 * Keep this explicit compatibility set until Pi exposes that host namespace
 * through a supported public SDK API. The first 24 names match the Pi 1.4.0
 * SDK baseline (dist/core/slash-commands.js); the final three are interactive
 * direct handlers in dist/modes/interactive/interactive-mode.js and are not
 * included in that public-list module.
 */
export declare const PI_RESERVED_COMMAND_NAMES: Set<string>;
export declare function isPiReservedCommandName(name: string): boolean;
export declare function isCommandRegistered(pi: ExtensionAPI, name: string): boolean;
export declare function commandOwner(pi: ExtensionAPI, name: string): CommandOwner | undefined;
/** Claim a command only after this extension has successfully registered it. */
export declare function claimCommand(pi: ExtensionAPI, name: string, owner: CommandOwner): boolean;
