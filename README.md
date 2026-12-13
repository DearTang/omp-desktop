<div align="center">

<img src="public/favicon.svg" alt="OMP Desktop Logo" width="84" height="84" />

# OMP Desktop

**为 [oh-my-pi](https://github.com/can1357/oh-my-pi)（`omp`）打造的跨平台 AI 编码代理桌面工作台**

[![Version](https://img.shields.io/badge/version-2.8.1-10b981?style=flat-square)](CHANGELOG.md)
[![OMP](https://img.shields.io/badge/recommended%20omp-19.5.1-0ea5e9?style=flat-square)](omp-recommended.json)
[![Stack](https://img.shields.io/badge/Tauri%20v2-Vue%203%20%C2%B7%20Rust-6366f1?style=flat-square)](package.json)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-64748b?style=flat-square)](#构建与打包)
[![License](https://img.shields.io/badge/license-MIT-f59e0b?style=flat-square)](LICENSE)

[核心特性](#核心特性) · [界面演示](#界面演示) · [快速开始](#快速开始) · [架构概览](#架构概览) · [文档导航](#文档导航) · [更新日志](CHANGELOG.md)

<br />

<img src="docs/screenshots/workbench.png" alt="OMP Desktop 会话工作台主界面" width="100%" />

</div>

---

## 简介

**OMP Desktop** 基于 **Tauri v2（Rust）+ Vue 3 + TypeScript + Element Plus + xterm.js + ECharts + Vue Flow** 构建，通过 `omp --mode rpc`（NDJSON over stdio）原生驱动本地 `omp` 编码代理。它把命令行里的多智能体协作、工具调用、上下文治理、插件市场、动态工作流与配置管理收进统一的桌面工作台，并支持通过自建中转从手机或浏览器安全远程控制。

---

## 核心特性

### 1. 多项目任务工作台与实时 HUD
- **多维度会话组织**：扫描 `~/.omp/agent/sessions`，支持按项目 / 按时间 / 按标签切换视图，拖拽排序、置顶、定位当前会话、全局搜索（`Ctrl+K`）与回收站。
- **富文本与专业代码视图**：流式思考块与 Markdown 渲染、带语言徽标和行号槽的代码块、原生渲染 SVG 流程图与本地验收截图放大预览、可折叠工具调用卡片与 `extension_ui_request` 交互表单。
- **任务面板 HUD**：右上角实时聚合当前会话的**计划进程、终端命令流水、后台子智能体**三类运行态，支持点击查看完整输出。
- **高效输入体验**：待提交队列（流式期间回车排队或 `Ctrl+Enter` 打断即发）、剪贴板粘贴与拖拽多模态图片、斜杠命令与二级子命令补全、快捷提示词与 LLM 改写、侧问（支持起草可注入主会话的指令）以及底部内嵌真 PTY 终端。

### 2. 对话模式、智能计划与安全护栏
- **四档对话模式联动引擎审批**：`计划`、`变更前确认`、`自动编辑`、`完全访问` 直接映射 `omp` 工具执行层审批档位，经会话级 `--config` overlay 在约 200ms 内热重载生效。
- **智能计划闸门**：按任务复杂度自动先输出实施计划并切入只读档，待用户明确确认后自动恢复权限执行。
- **会话规则与路径护栏**：按项目挂载「会话记忆」与「路径护栏」，通过应用内置扩展真实拦截越界文件写入。
- **本会话变更与检查点撤销**：不依赖 Git 也能追踪本会话所有文件改动，支持副窗口差异预览、文件回滚与跨重启保留的多级撤销 / 重新应用。

### 3. 动态工作流、跨项目协作与自学习规则
- **可视化动态工作流（DAG ↔ 脚本）**：随包内置动态工作流插件（启动异步注册、安装或升级 `omp` 后自动同步），提供节点拖线编排、实时校验与运行记录追踪。
- **跨项目会话协作**：A 项目会话可通过内置扩展在已登记的 B 项目拉起桌面端可见会话、下发任务并多轮协作修复，内置权限档位与递归深度防护。
- **自学习规则（Evolution）**：区分应用级工具诊断与会话级行为候选，采集同会话「失败后改写成功」纠偏对，支持将高频命令规则回测升级为零 token 开销的 `omp` TTSR 流规则。
- **定时任务与流程库**：Cron 定时自动建会话执行；支持将成熟会话显式沉淀为可复用的技能或工作流。

### 4. Agent 能力生态与多模型治理
- **全量原生能力面板**：可视化管理**子智能体**（全局模型策略、逐项模型覆写、MCP/技能白名单）、**MCP 服务器**（stdio/HTTP 实时 `initialize` 探活与市场）、**技能**（内置标注与市场）、**插件**（npm/市场/本地链接/安全扫描与隔离修复）、**斜杠命令、钩子与工具**，直接读写 `omp` 原生配置。
- **多模型与配额中心**：自定义供应商（`~/.omp/agent/models.yml`）与内置目录统一排序管理；支持一键导入主流客户端配置、自动拉取远端模型列表与能力元数据、内嵌登录抓取 Token、订阅 OAuth 登出管理、多供应商配额轮询与失败自动切换 / 错误码重试。
- **上下文与工作区治理**：六分类上下文容量可视化、一键压缩 / 清空上下文 / 空闲自动压缩 / 按模型压缩阈值、会话级 Git Worktree 隔离、Windows 便携 Git 按需内置下载、`~/.omp` 目录跨盘迁移。

### 5. 移动端远程控制、用量统计与隐私优先遥测
- **移动端远程控制**：同一套前端双端构建，桌面端仅外拨中转服务、永不在本机开放端口；房间密钥仅存于 URL fragment 不入服务端日志，支持验证码二次确认、只读模式权限隔离以及模型/会话同步。
- **可视化用量统计**：年度 GitHub 风格 Token 活动热力图、缓存命中率、按日分模型趋势与分项目费用明细。
- **隐私优先匿名遥测**：仅统计去重安装量、版本与白名单错误分类，绝不上传日志正文、堆栈、路径或 URL；支持关闭、强制 TLS 校验与自签/限定 CA 根证书束。

---

## 界面演示

> 以下演示均基于纯前端模拟数据截取，不含任何真实项目或个人敏感信息。

<table>
  <tr>
    <td width="50%">
      <p align="center"><strong>动态工作流可视化编排</strong></p>
      <img src="docs/screenshots/workflows.png" alt="动态工作流 DAG 可视化编排" />
      <p align="center"><sub>节点拖线定义多智能体 DAG 依赖，实时校验并编译运行</sub></p>
    </td>
    <td width="50%">
      <p align="center"><strong>多供应商与模型管理</strong></p>
      <img src="docs/screenshots/models.png" alt="多模型与供应商管理" />
      <p align="center"><sub>统一管理自定义与内置模型、配置导入、订阅登录与配额监控</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <p align="center"><strong>插件管理与安全门禁</strong></p>
      <img src="docs/screenshots/plugins.png" alt="插件管理与安全状态" />
      <p align="center"><sub>随包内置工作流插件、市场安装、能力开关、体检与安全审查</sub></p>
    </td>
    <td width="50%">
      <p align="center"><strong>Token 用量统计与活动热力图</strong></p>
      <img src="docs/screenshots/usage.png" alt="Token 用量统计与活动热力图" />
      <p align="center"><sub>跨项目汇总累计 Token、缓存命中率、费用与年度活跃热力图</sub></p>
    </td>
  </tr>
</table>

<details open>
<summary><strong>移动端远程控制（点击折叠 / 展开）</strong></summary>
<br />
<p align="center">
  <img src="docs/screenshots/remote.png" alt="移动端远程控制与扫码配对" width="88%" />
</p>
</details>

---

## 快速开始

### 环境要求

| 依赖 | 版本要求 | 说明 |
| --- | --- | --- |
| Node.js | `^22.12.0` / `^24.0.0` / `>=26.0.0` | 前端构建与脚本执行 |
| pnpm | `12.5.1` | 见 `package.json` `packageManager` |
| Rust | stable（Windows 需 MSVC + WebView2） | `tauri:dev` / `tauri:build` 需要 |
| `omp` CLI | 建议 **19.5.1+**（见 [`omp-recommended.json`](omp-recommended.json)） | 桌面运行必需；未安装时应用内支持引导安装 |

### 本地开发与预览

```bash
# 安装依赖
pnpm install

# 1) 纯浏览器预览工作台（使用 mock 数据，无需 Rust 或本机 omp，约 2 秒启动）
pnpm dev:wb

# 2) 启动真实 Tauri 桌面开发环境（接入本机 omp 引擎与 PTY 终端）
pnpm tauri:dev
```

### 构建与打包

```bash
# 同步构建桌面端（dist/）与远程移动 Web 端（dist-mobile/），共享 BUILD_ID
pnpm build:web

# Windows 正式安装包（NSIS，自动执行 pnpm build:web）
pnpm tauri:build

# Windows 独立测试包（可与正式版并存，不覆盖正式数据目录）
pnpm tauri:build:test

# Linux（Ubuntu 22.04+ / WSL2）deb 安装包
pnpm tauri:build:linux
```

<details>
<summary><strong>Linux（Ubuntu / WSL2）系统依赖参考</strong></summary>

```bash
sudo apt-get install -y build-essential curl wget file pkg-config \
  libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
  librsvg2-dev libxdo-dev libssl-dev patchelf
```

建议将源码放在 WSL 原生 ext4 文件系统内构建以获得正常编译速度，产物位于 `target/release/bundle/deb/`。

</details>

### 常用工程门禁

```bash
pnpm version:check    # 校验 Cargo.toml / package.json / tauri.conf.json 版本一致
pnpm test:typecheck   # TypeScript 与 Vue 模板类型检查（vue-tsc）
pnpm test             # Vitest 前端单测 + Node 工程脚本测试
pnpm test:rust        # Rust 后端单元测试
pnpm test:browser     # Playwright 桌面与移动端冒烟测试
pnpm check            # 完整发布前门禁（版本 + 双端构建 + 类型 + 前后端测试 + 体积预算）
```

---

## 架构概览

```mermaid
flowchart LR
  UI["Vue 3 工作台 / 设置中心<br/>(桌面 WebView + 远程 Web 共用)"]
  Bridge["命令与事件桥接层<br/>src/api/omp/"]
  Rust["Tauri v2 Rust 后端<br/>src-tauri/src/"]
  OMP["本地 omp --mode rpc<br/>(NDJSON over stdio)"]
  PTY["portable-pty<br/>本地终端"]
  Relay["远程中转服务<br/>deploy/remote-relay/"]

  UI <--> Bridge
  Bridge <-->|"Tauri IPC / 远程通道"| Rust
  Rust <--> OMP
  Rust <--> PTY
  Rust -.->|"外拨加密通道"| Relay
```

### 目录结构

| 路径 | 职责 |
| --- | --- |
| `src/api/omp/` | 命令与事件桥接层（`bridge`、`commands`、`types`、纯浏览器预览 `mock`） |
| `src/services/omp/` | RPC 会话客户端、转录帧解析、动态工作流与远程主机命令策略、遥测错误脱敏分类 |
| `src/stores/modules/` | Pinia 状态（设置、会话任务列表、待提交队列、底部终端、提示词与项目状态） |
| `src/views/workbench/` | 会话工作台、消息流、任务 HUD、工具卡片、SVG/截图渲染、文件与 Git 差异副窗口、终端停靠区 |
| `src/views/settings/` | 设置中心（模型、OMP 配置、子智能体/MCP/技能/插件市场、自学习规则、用量统计、远程控制） |
| `src/mobile/` | 面向手机与浏览器的远程控制端入口（复用共享业务层） |
| `src-tauri/src/` | `omp` 子进程管理、能力清单与插件/安全扫描、受管动态工作流插件、PTY、会话索引、更新验签、遥测与远程命令鉴权 |
| `deploy/remote-relay/` | 可自托管的移动端远程控制中转服务 |
| `docs/` | 架构设计、交互规范、远程控制、动态工作流、自学习规则、遥测与发版手册 |
| `docs/release-notes/` | 历史版本发布说明归档（`v1.29.0` 至 `v2.8.1`） |

---

## 文档导航

- [文档总索引](docs/README.md) — 目录结构、API 层、页面骨架与编码约定
- [动态工作流（DAG ↔ 脚本）](docs/dynamic-workflows.md) — 编排链路、内置插件机制与排障
- [移动端远程控制](docs/remote-access.md) — 安全模型、中转部署与双端兼容红线
- [自学习规则与 TTSR 演进](docs/agent-evolution.md) — 候选采集、成效追踪与人工确认闭环
- [流程库](docs/flow-library.md) — 从历史会话沉淀可复用技能与工作流
- [技能与 MCP 市场](docs/market.md) — 市场源接入、完整性校验与安全审计
- [匿名遥测说明](docs/telemetry.md) — 脱敏字段白名单、传输加密与服务端部署建议
- [打包与发布指南](docs/packing.md) — 版本管理、双端构建、签名校验与 Release 流程
- [历史版本发布说明](docs/release-notes/) · [完整更新日志](CHANGELOG.md)

---

## 致谢与协议

本项目的实现与交互设计受益于 [oh-my-pi](https://github.com/can1357/oh-my-pi)、[Tauri](https://tauri.app/)、[Vue 3](https://vuejs.org/)、[Element Plus](https://element-plus.org/)、[xterm.js](https://xtermjs.org/)、[Apache ECharts](https://echarts.apache.org/) 与 [Vue Flow](https://vueflow.dev/) 等优秀开源项目。

本项目基于 [MIT License](LICENSE) 开源。
