/**
 * omp 19 兼容层：pi-tui 在 19.x 被换成 reactive 重写，旧组件 API（Text/Markdown/
 * truncateToWidth…）不再提供，且 omp 对 `@earendil-works/pi-tui` 直接拒绝加载。
 *
 * 类型仍取自真实 pi-tui（`import type` 编译期擦除，产物里没有这个依赖），
 * 运行时值由本文件替代——这样上游调用点的类型检查保持原样。
 * 实现只保证「不崩 + 文本可读」：workflow 的 TUI 面板在 RPC 模式下本来就被宿主
 * 丢弃（setWidget 只接受 string[]），桌面端走浏览器 console 或命令文本。
 */
import type * as PiTui from "@earendil-works/pi-tui";
export type TUI = PiTui.TUI;
export type Component = PiTui.Component;
export type Focusable = PiTui.Focusable;
export type MarkdownTheme = PiTui.MarkdownTheme;
export type SelectListTheme = PiTui.SelectListTheme;
export type SelectItem = PiTui.SelectItem;
export type OverlayAnchor = PiTui.OverlayAnchor;
export declare const visibleWidth: typeof PiTui.visibleWidth;
export declare const truncateToWidth: {
    (text: string, maxWidth: number, tail?: string, pad?: boolean): string;
};
export declare const wrapTextWithAnsi: typeof PiTui.wrapTextWithAnsi;
export declare const parseKey: typeof PiTui.parseKey;
export declare const Text: typeof PiTui.Text;
export declare const Markdown: {
    new (text?: string, paddingX?: number, paddingY?: number, theme?: MarkdownTheme, options?: unknown): PiTui.Markdown;
};
export declare const Spacer: typeof PiTui.Spacer;
export declare const Box: typeof PiTui.Box;
export declare const Container: typeof PiTui.Container;
export declare const SelectList: typeof PiTui.SelectList;
