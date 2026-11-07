# 配额提取脚本（安全模型与 API）

配额查询的「响应 → 档位」这一步由**用户可编辑的 JS 脚本**完成。本文记三件事：
安全模型（为什么可以跑用户代码）、脚本 API、四家内置默认脚本的形状。

代码位置：

| 层 | 文件 |
|----|------|
| 执行器（boa 沙箱、上限、错误分类、形状校验） | `src-tauri/src/quota/script.rs` |
| 四家默认脚本生成器 + 老配置迁移 | `src-tauri/src/quota/scripts.rs` |
| 协议字段（`extractor`）与查询分发 | `src-tauri/src/quota/mod.rs` |
| 编辑器与保存确认 | `src/views/settings/components/QuotaSpecEditor.vue`、`QuotaQueryDialog.vue` |
| 「变量」弹窗（占位符实际取值 / 请求预览） | `src/views/settings/components/QuotaVarsDialog.vue` + 命令 `quota_script_vars` |

## 安全模型（这是有意的反转）

项目此前的规定是「配额查询不执行用户脚本」：提取走声明式点路径映射
（`MetricSpec` + `paths` 候选表），Rust 零执行面。2026-11 起改为用户脚本，
**属于安全模型的 intentional 变更**，理由与边界如下。

**为什么改**：点路径表达不了三家的真实判别逻辑——智谱要按
`type + unit + number` 三元组判定窗口、MiniMax 要按 `model_name` 挑
`general` 并做状态门控、StepFun 要按 `plan_family` 分辨两套套餐形状并
汇总 credit 桶。结果是这三家的解析逻辑被整体藏在 Rust 里，用户看不见也
改不动；控制台一改字段名（StepFun 实际发生过），只能等发版。

**边界**（脚本碰不到的东西）：

- HTTP 层全在 Rust 侧：URL、鉴权头、Cookie、超时、重试都由适配器管，
  脚本只收到**已经取到的响应 JSON**；
- boa 引擎默认没有 `fetch` / `XMLHttpRequest` / `fs` / `process` / `require`，
  脚本没有 IO 入口，碰不到文件、网络与已保存的凭据；
- 死循环与深递归有原生上限：循环 200 万次、递归 512 层，实测异常时
  1 秒内报错退出，不卡死轮询；
- 脚本产物经过形状校验（`kind` / `window` 白名单、`key` 非空）才会进快照。

**知情同意**：保存**自定义**脚本（与默认脚本不同）时弹一次执行确认，
界面上常驻提示；默认脚本（我们生成的）不需要确认。见
`QuotaQueryDialog.vue` 的 `confirmSave()`。

## 脚本 API

### 能用的变量（清单）

脚本跑在 boa 沙箱里，能碰到的只有下面这些，**没有 `window` / `document` /
`fetch` / `require`**（也没有文件与网络）。

| 名字 | 类型 | 说明 |
|------|------|------|
| `response` | 对象 | 供应商返回的 JSON（Rust 侧已解析）。**全局变量与函数参数都能拿到** |
| `console.log / info / warn / error(...)` | 函数 | 打印日志：既写 app.log，也出现在「试查询」结果的「脚本日志」里。多参数按空格连接 |
| `consoleLog(...)` | 函数 | `console.log` 的别名（老脚本沿用，行为一致） |

标准 JS 内建（`JSON` / `Math` / `Date` / `Array` / `Object` / 模板字符串等）可用；
**没有** `window` / `document` / `fetch` / `require` / `setTimeout`。

`response` 里有什么取决于走哪条路：

| 场景 | `response` 的形状 |
|------|------------------|
| 单接口（无声明块） | 供应商响应原样，即 `response.data` 就是上游 JSON 的顶层 |
| 多接口（`@quota-requests`） | `{ 余额接口名: 该接口响应, ... }`，失败原因在 `response.$errors` |

「通用配置」里的字段不进脚本，而是作为**请求模板**在 Rust 侧渲染（见下方
「多接口」一节的占位符表）。想在脚本里拿自定义值，走 `extraVars` 占位符注入
请求，再从响应里读回来。

```js
// response：供应商返回的 JSON（Rust 侧已解析）。
//   全局变量 response 与函数参数两种方式都能拿到它。
// 返回：统一协议对象。planName / accountLabel 可选，缺则沿用适配器填的值。
function extract(response) {
  return {
    planName: 'Plus',              // 可选：套餐名
    accountLabel: 'a@b.c',         // 可选：账号标识
    metrics: [                     // 主配额（必填，可为空数组）
      {
        key: 'fiveHour',           // 必填，快照内唯一
        kind: 'percent',           // percent | credits | amount | count
        window: 'fiveHour',        // fiveHour | week | month | none
        unit: '%',                 // 展示单位，可空串
        label: '',                 // 展示名，空 = 前端按 kind 推导
        usedPercent: 37,           // 已用占比（0-100）
        used: 1000,                // 已用量（绝对量）
        total: 4000,               // 总量
        remaining: 3000,           // 剩余量
        resetsAt: 1777528800,      // 重置时刻：秒/毫秒时间戳或 ISO 串
      },
    ],
    supplements: [],               // 补充指标，与 metrics 同形状
  }
}
```

数值字段允许 `number` 或数字串（`"400000000"`），时间戳允许秒 / 毫秒 /
ISO 三种，都由 Rust 复用既有 `as_number` / `timestamp_to_rfc3339` 归一化。
每项只需填与 `kind` 匹配的字段：`percent` 给 `usedPercent`，
`amount` / `credits` / `count` 给 `used` / `total` / `remaining`。

错误分三类，都带可行动文案（试查询时原样展示）：

| 类别 | 触发 | 文案要点 |
|------|------|----------|
| 语法错误 | boa `SyntaxError` | 含位置 |
| `extract` 缺失或不是函数 | 脚本没定义入口 | 「脚本需定义 function extract(response)」 |
| 运行时异常 | 抛错 / 超出资源上限 | 原样带上；`RuntimeLimitError` 额外说明循环上限与递归层数 |

## 多接口（generic-http）

**通用 HTTP** 模板的响应形状不固定：余额可能在接口 1、用量占比在接口 2。
脚本顶部可以声明要查几个接口，Rust 并发发完后按 `name` 合并成一个对象交给
`extract(response)`：

```js
// @quota-requests
// {"name":"balance","method":"GET","url":"{{baseUrl}}/api/user/self","headers":{"Authorization":"Bearer {{token}}"},"timeoutSec":10}
// {"name":"usage","method":"GET","url":"{{baseUrl}}/api/usage","timeoutSec":10}
```

- 每行一个 JSON 对象，字段与「通用配置」里的请求一致
  （`method` / `url` / `headers` / `authHeader` / `body` / `timeoutSec`）。
- 声明块在第一个非 `//` 前缀的行结束；删除整块即回到单接口模式
  （用「通用配置」里填的那一个地址）。
- **`name` 必填、唯一，且不能叫 `$errors`**（保留键）。
- `response.<name>` 是该接口的响应 JSON；`response.$errors` 是失败接口的原因
  映射（全部成功时这个键不存在）。部分失败时成功的接口照常进 `response`，
  由脚本自己决定怎么分流；**全部失败**才算这条查询失败。

占位符（Rust 侧渲染，脚本里照抄）：`{{baseUrl}}` / `{{apiKey}}` /
`{{token}}` / `{{providerId}}`，以及「通用配置」里 `extraVars` 自定义的
`{{name}}`。凭据（`{{apiKey}}` 与 `{{token}}` 同值，后者在登录态接口里语义
更清楚）**只能进请求头或请求体**，写进 `url` 会被直接拒绝——URL 会出现在
错误信息与日志里。

两种失败处理写法：

```js
// 严格：任一接口失败就让整条查询报错
if (response.$errors) throw new Error('接口失败：' + JSON.stringify(response.$errors))

// 宽松：失败的接口跳过，能展示多少展示多少（推荐）
const account = response.$errors?.balance ? null : (response.balance ?? {})
```

只有 **generic-http** 认这个声明块：其他 preset 的响应形状由各自适配器固定
（StepFun 是 `{ rate, balance, planName }`、MiniMax 会话通道并进 `credit`），
块写在它们上面会被忽略。

并发不做源内限流：一个源的请求数由用户自己写，建议 2–3 个。

## 四家默认脚本

`default_script(preset, source)` 生成，与 Rust 适配器逻辑**逐 fixture 等价**
（`scripts.rs` 的单测用 `adapters.rs` 同一批真实响应样本对照）。要点：

- **New API / one-api**：路径读取 + `quota` 字段按 500000 折算美元；
  周用量落 `supplements`。
- **智谱 GLM Coding Plan**：遍历 `data.limits[]`，按
  `type + unit + number` 三元组判别窗口；`TIME_LIMIT` 类型落
  `supplements`；未知组合兜底落周档。
- **MiniMax Coding Plan**：`model_remains[]` 里挑 `model_name === 'general'`；
  `current_*_status` 门控（`3` 不限量不展示、`2` 耗尽按 100% 展示、
  百分比缺失也不丢档）；积分余额并进 `raw.credit`。
- **StepFun Step Plan**（国内 / 国际各一个 preset，`step-plan` /
  `step-plan-intl`）：双通道合成 `{ rate, balance, planName }`；
  Coding Plan 走 `five_hour / weekly` 剩余比例（重置时刻为 0 视为
  「本套餐没有这个窗口」，Token Plan 靠这个区分），Token Plan
  汇总 `credit_buckets` 的 total/residual（桶不完整回落剩余比例）；
  余额三档（可用余额 / 累计充值 / 赠送金额）。

  **站点由 preset 决定，不是「国际站」复选框**：一个源只能有一条配置，
  而默认脚本按站点生成（脚本头部写死各自站点的真实接口地址，用户看得见
  也能改），所以国内 / 国际必须是两个模板。两站是**两条独立的线**（登录态
  不互通，官网要分别登录），账号档案按既有规则分配：第一个源拿内置档案，
  后续源退回自己的 provider id。存量 `step-plan + international` 配置在
  读入时自动迁成 `step-plan-intl`。

**恢复默认**：编辑器里一键拿新生成的默认脚本盖掉草稿。切换查询模板时，
若用户没改过脚本会跟着换，改过则保留。

## 调试

设置页「配额管理」对话框里有三件东西专供排错，都不需要猜：

### 1. 「变量」弹窗（脚本编辑器工具栏）

列出这条源**全部可用占位符及其此刻的实际取值**，数据来自 Rust 命令
`quota_script_vars`（前端不拼占位符、不读配置文件）：

| 变量 | 来源 | 说明 |
|------|------|------|
| `{{baseUrl}}` | 内置 | 配置里填的地址；留空则按 preset 的默认站点 |
| `{{providerId}}` | 内置 | 供应商 id |
| `{{apiKey}}` | 凭据 | 与「凭据」区选中的通道一致（models.yml 的 Key / 自定义 / 登录 token） |
| `{{token}}` | 凭据 | 与 `{{apiKey}}` 同值，登录态接口写 `Bearer {{token}}` 语义更清楚 |
| `{{<extraVars 名>}}` | 自定义 | 「通用配置」里填的自定义变量（如 New API 的 `userId`） |

凭据默认打码，点「显示」逐条展开、「复制」取原文。凭据没取到时会写明原因
（如「尚未捕获登录 token」），不会只显示一个空值。

同屏还给**渲染后的请求**（URL / 请求头 / 请求体），可一键复制成 `curl`：
地址拼错、鉴权头没带、凭据被写进 URL（这条在预览里直接标红）这类脚本之外的
故障，拿出去在终端重放就能确认。

该命令返回明文凭据，所以在远程端分级表（`remote-cmd-policy.ts`）里是 **deny**。

### 2. 「试查询」的响应与日志

试查询走 `quota_query_test(includeTrace=true)`，返回体里除快照外还有：

- `response`：**传给脚本的原始 JSON**（多接口时是合并后的对象）。折叠块里
  格式化展示，超过 64 KB 截断显示，完整内容可复制；
- `logs`：「脚本日志」，脚本里 `console.log(...)` 的输出；
- `scriptError`：`{ message, line, column }`，脚本失败时的结构化原因；
- `requests`：渲染后的请求预览。

轮询（`quota_refresh_all`）与托盘只要快照，`includeTrace` 传假——原始响应可能
几十 KB，30 秒一轮不该为调试付传输代价。

### 3. 错误定位

| 错误类别 | 位置来源 | 界面上怎么呈现 |
|----------|----------|----------------|
| 语法错误 | parser 的 `at line N, col M` | 「第 N 行」徽标 + 行号槽标红 + 该行底色带，并自动滚到可见位置 |
| 运行时异常 | `Error.stack` 的**函数名** | 文案里写明「发生在 helper 里」 |
| 引擎抛错（未定义变量、访问 undefined 属性） | 同上；行号**不给** | 见下 |

**为什么运行时错误不给行号**：boa 0.22 对引擎自己抛出的错误生成的栈帧会把
位置算到 `function extract` 的声明行，实测偏差达 3 行。报一个错的行号比不报
更糟，所以只取可信的函数名。用户主动 `throw new Error('...')` 时栈是准的，
但同一个解析器分不清两种来源，统一按函数名处理。

`abrupt end` 这类语法错误不带位置，此时只显示文案，不编造行号。

## 存量配置迁移

老配置的 `request`（声明式字段映射）在**读入时**一次性迁成等价脚本并落盘
（`migrate_request_to_script`）：路径表译成 JS 的点路径读取，
`pathSpec.scale`（New API 的 500000 折算）译成乘法。迁完 `request` 只是
遗留字段，不再参与查询；智谱 / MiniMax / StepFun 的 `request` 从来是空的
（逻辑在 Rust 适配器里），这三家实际走默认脚本。

## 轮询与托盘

`quota_refresh_all` 每 30 秒查全部启用的源，产出同一份快照给
`refresh_tray` 与 `quota://updated` 广播——悬浮面板、悬浮球、托盘三处同源。
脚本执行在 Rust 侧，所以托盘与悬浮窗拿到的就是脚本算出的档位。
