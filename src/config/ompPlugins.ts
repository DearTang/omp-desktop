/**
 * 推荐插件（不进市场目录也能装）。
 *
 * 与 `ompMarketplaces.ts` 的分工：那边推荐的是**市场源**（装完得到一份目录，
 * 还得再从目录里挑条目）；这里推荐的是**单个插件**，直接给 npm 包名 / 本地路径，
 * 点一下就装。用于两类东西：
 *
 * - 横切能力（安全防护、风格约束）：与用户装哪个市场无关，值得单独露出来；
 * - 我们明确知道地址的插件（不必让用户猜 npm 包名）。
 *
 * 收录标准：与项目主线强相关、装完即用、无需额外凭据。宁缺毋滥——列表越长
 * 越没人看，也会把「安全类」这种真需要用户注意的条目淹掉。
 */
export interface OmpRecommendedPlugin {
  /** 传给 `installPlugin` 的安装目标：npm 包名（`npm:` 前缀可选）/ 本地路径 */
  target: string
  /** 展示名（专有名词，不翻译） */
  label: string
  /** 一句话说明的 i18n key */
  noteKey: 'omp.recommendPluginSafetyNetNote' | 'omp.recommendPluginPiMarketplaceNote'
  /** 分组：安全类要在界面上单独标注，用户装它前应知道它拦什么 */
  kind: 'security' | 'general'
}

/**
 * 内置推荐插件（可整体调整；已安装的条目在界面上标记「已安装」）。
 */
export const OMP_RECOMMENDED_PLUGINS: OmpRecommendedPlugin[] = [
  {
    // cc-safety-net：执行前守卫，拦 `git reset --hard` / `rm -rf` 与 `.env`、
    // `~/.ssh` 等敏感文件读取。omp 的 yolo 审批档下 read 级调用直接放行，
    // 这一层正好补「模型把密钥读进上下文再外发」的洞。
    // 它自带 Pi 入口（package.json 的 pi.extensions），omp 兼容该字段。
    target: 'npm:cc-safety-net',
    label: 'cc-safety-net',
    noteKey: 'omp.recommendPluginSafetyNetNote',
    kind: 'security',
  },
  {
    // pi-marketplace：pi 包生态的搜索 / 审计 / 安装入口（四个工具：
    // marketplace_search / detail / audit / install）。omp 的插件市场源
    // 只能是 git 仓库（根带 marketplace.json），而 pi 的分发在 npm
    // （pi install npm:xxx），两者的目录互不相通——这个插件正是把 npm
    // 那一侧接进 omp 的桥。
    // 已知限制：marketplace_install 内部执行 `pi install`，omp 环境没有
    // `pi` 命令，安装那一步会失败；搜索 / 详情 / 审计可用。
    target: 'npm:pi-marketplace',
    label: 'pi-marketplace',
    noteKey: 'omp.recommendPluginPiMarketplaceNote',
    kind: 'general',
  },
]
