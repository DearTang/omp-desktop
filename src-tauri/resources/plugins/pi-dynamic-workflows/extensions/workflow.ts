// Resolve the host SDK through Pi's loader, but load our compiled ESM graph
// with import semantics. Requiring the graph makes import-only SDK subpaths
// fall through the host's prefix aliases as invalid file-system paths.
// 动态导入是 omp 插件加载边界：宿主 SDK 与本地 ESM 图必须经 Pi 的 loader 解析。
const host = await import("@earendil-works/pi-coding-agent");
const extension = await import("../dist/pi-extension.js");
extension.installHostCreateAgentSession(host.createAgentSession, host);
extension.installHostSessionCapture(host.AgentSession);
export const sessionFileCwd = extension.sessionFileCwd;
const renderer = extension.createWorkflowResultRenderer();
export default (pi: Parameters<typeof extension.default>[0]) => extension.default(pi, renderer);
