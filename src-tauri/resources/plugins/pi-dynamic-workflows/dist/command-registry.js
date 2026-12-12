const commandOwnersKey = Symbol.for("pi-dynamic-workflows.command-owners");
const fallbackRegistries = new WeakMap();
/**
 * Pi's built-in slash commands are not part of ExtensionAPI.getCommands().
 * Keep this explicit compatibility set until Pi exposes that host namespace
 * through a supported public SDK API. The first 24 names match the Pi 1.4.0
 * SDK baseline (dist/core/slash-commands.js); the final three are interactive
 * direct handlers in dist/modes/interactive/interactive-mode.js and are not
 * included in that public-list module.
 */
export const PI_RESERVED_COMMAND_NAMES = new Set([
    "settings",
    "model",
    "tree",
    "thinking",
    "scoped-models",
    "export",
    "import",
    "share",
    "bug",
    "copy",
    "name",
    "session",
    "changelog",
    "hotkeys",
    "fork",
    "clone",
    "trust",
    "login",
    "logout",
    "new",
    "compact",
    "reload",
    "resume",
    "quit",
    "debug",
    "arminsayshi",
    "dementedelves",
]);
export function isPiReservedCommandName(name) {
    return PI_RESERVED_COMMAND_NAMES.has(name);
}
function registryFor(pi) {
    const carrier = pi;
    const existing = carrier[commandOwnersKey];
    if (existing)
        return existing;
    const registry = new Map();
    try {
        Object.defineProperty(carrier, commandOwnersKey, {
            configurable: false,
            enumerable: false,
            value: registry,
            writable: false,
        });
        return registry;
    }
    catch {
        // A frozen or host-provided API object cannot carry the reload-stable symbol;
        // retain ownership for the lifetime of this API object as a safe fallback.
        const fallback = fallbackRegistries.get(pi);
        if (fallback)
            return fallback;
        fallbackRegistries.set(pi, registry);
        return registry;
    }
}
export function isCommandRegistered(pi, name) {
    // getCommands() intentionally omits Pi's own slash commands on current
    // hosts, so include the compatibility namespace in the shared registry
    // predicate used by all command registration paths.
    if (isPiReservedCommandName(name))
        return true;
    try {
        return (pi.getCommands?.() ?? []).some((command) => command.name === name);
    }
    catch {
        return false;
    }
}
export function commandOwner(pi, name) {
    return registryFor(pi).get(name);
}
/** Claim a command only after this extension has successfully registered it. */
export function claimCommand(pi, name, owner) {
    // A host-reserved name must never become extension-owned metadata. Otherwise
    // a later saved-workflow availability check could mistake it for a valid
    // same-owner shadow and bypass the host namespace guard.
    if (isPiReservedCommandName(name))
        return false;
    const registry = registryFor(pi);
    const current = registry.get(name);
    if (current && current !== owner)
        return false;
    registry.set(name, owner);
    return true;
}
