// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // 最早处留一行启动标记：release 没有控制台，若进程在 Tauri/日志插件初始化前
    // 就退出（WebView2 缺失、被安全软件拦截等），日志里什么都看不到，
    // 排查「开机自启动没生效」时至少能知道进程到底有没有被拉起。
    ompdesktop_lib::system::mark_launch();
    ompdesktop_lib::run()
}
