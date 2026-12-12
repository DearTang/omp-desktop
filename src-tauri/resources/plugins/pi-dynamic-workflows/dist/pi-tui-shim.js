/**
 * omp 19 兼容层：pi-tui 在 19.x 被换成 reactive 重写，旧组件 API（Text/Markdown/
 * truncateToWidth…）不再提供，且 omp 对 `@earendil-works/pi-tui` 直接拒绝加载。
 *
 * 类型仍取自真实 pi-tui（`import type` 编译期擦除，产物里没有这个依赖），
 * 运行时值由本文件替代——这样上游调用点的类型检查保持原样。
 * 实现只保证「不崩 + 文本可读」：workflow 的 TUI 面板在 RPC 模式下本来就被宿主
 * 丢弃（setWidget 只接受 string[]），桌面端走浏览器 console 或命令文本。
 */
// 库边界断言的原因：这些值在 omp 19 里被整体替换实现，但调用方按真实
// pi-tui 的类型使用它们；不这么做就得逐个复刻上游的精确签名（数量大且会漂移）。
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
function fit(text, maxWidth, tail, pad) {
    const raw = String(text ?? "");
    const plain = raw.replace(ANSI, "");
    const width = Math.max(0, Math.floor(Number(maxWidth) || 0));
    if (plain.length <= width)
        return pad ? plain.padEnd(width) : raw;
    const cut = Math.max(0, width - String(tail ?? "").length);
    const out = plain.slice(0, cut) + String(tail ?? "");
    return pad ? out.padEnd(width) : out;
}
export const visibleWidth = ((text) => String(text ?? "").replace(ANSI, "").length);
export const truncateToWidth = ((text, maxWidth, tail = "", pad = false) => fit(text, maxWidth, tail, pad));
export const wrapTextWithAnsi = ((text, width) => {
    const value = String(text ?? "");
    const step = Math.max(1, Math.floor(Number(width) || 1));
    const lines = [];
    for (let index = 0; index < value.length; index += step)
        lines.push(value.slice(index, index + step));
    return lines.length > 0 ? lines : [""];
});
export const parseKey = ((..._args) => undefined);
class TextImpl {
    text;
    paddingX;
    paddingY;
    constructor(text = "", paddingX = 0, paddingY = 0) {
        this.text = String(text ?? "");
        this.paddingX = Math.max(0, Number(paddingX) || 0);
        this.paddingY = Math.max(0, Number(paddingY) || 0);
    }
    render() {
        const pad = " ".repeat(this.paddingX);
        const lines = this.text.split("\n").map((line) => pad + line);
        const blank = Array.from({ length: this.paddingY }, () => "");
        return [...blank, ...lines, ...blank];
    }
    invalidate() { }
}
class MarkdownImpl {
    text;
    constructor(text = "") {
        this.text = String(text ?? "");
    }
    render() {
        return this.text.split("\n");
    }
    invalidate() { }
}
class SpacerImpl {
    lines;
    constructor(lines = 1) {
        this.lines = Math.max(0, Number(lines) || 0);
    }
    render() {
        return Array.from({ length: this.lines }, () => "");
    }
    invalidate() { }
}
class BoxImpl {
    render() {
        return [];
    }
    invalidate() { }
}
class ContainerImpl {
    children = [];
    addChild(child) {
        this.children.push(child);
    }
    removeChild(child) {
        const index = this.children.indexOf(child);
        if (index >= 0)
            this.children.splice(index, 1);
    }
    render() {
        return [];
    }
    invalidate() { }
}
class SelectListImpl {
    render() {
        return [];
    }
    handleInput() { }
    setSelectedIndex() { }
    onSelect() { }
    invalidate() { }
}
export const Text = TextImpl;
// Upstream calls `new Markdown(text, 0, 0, theme, { color })`; the installed
// type only declares one parameter, so the constructor is widened here.
export const Markdown = MarkdownImpl;
export const Spacer = SpacerImpl;
export const Box = BoxImpl;
export const Container = ContainerImpl;
export const SelectList = SelectListImpl;
