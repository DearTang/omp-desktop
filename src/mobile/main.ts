/**
 * 手机端入口。
 *
 * 刻意不引 Element Plus / MyUI：那些是桌面布局取向的（固定行高、hover 态、
 * 桌面断点），在手机上又大又重。这里只引 reset + tokens 拿到同一套配色与
 * 间距口径，交互用原生元素 + 触控尺寸。
 */
import { createApp } from 'vue'
import '@/styles/reset.scss'
import '@/styles/tokens.scss'
import App from './App.vue'
import { remote } from './store'

createApp(App).mount('#app')
// 现场排障用：手机端没有 devtools 快捷方式，出问题时在浏览器控制台里
// `__ompRemote.fatal.value` / `__ompRemote.link.state` 直接读，比猜快。
;(window as unknown as { __ompRemote?: unknown }).__ompRemote = remote
remote.start()
