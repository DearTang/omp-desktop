/**
 * 应用外部入口（Gitee 仓库 / Issue）。
 *
 * 单独一个配置文件：侧栏页脚（入口 chunk）双击产品名要开仓库主页，
 * 反馈弹窗（懒加载）要开 Issue 页；放这里两边都能引用而不互相牵连。
 */
export const APP_REPO_URL = 'https://gitee.com/argustang/omp-desktop'
/** 新建 Issue（反馈入口） */
export const APP_ISSUES_URL = `${APP_REPO_URL}/issues/new`
