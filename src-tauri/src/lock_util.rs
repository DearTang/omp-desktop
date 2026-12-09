//! 锁中毒（poison）容忍的统一入口。
//!
//! ## 为什么需要它
//!
//! Rust 的 `Mutex` 在**持锁线程 panic** 时会被毒化（poisoned）：此后所有
//! `lock()` 都返回 `Err(PoisonError)`，而 `unwrap()` 会把它变成又一次 panic。
//! 于是「一次 panic」被放大成「该子系统此后每次调用都崩」。
//!
//! 这个放大效应在本项目里代价很高：
//! - `remote/mod.rs` 有 49 处锁调用，分布在状态快照、手机上行处理、帧发送
//!   这些**高频路径**上；
//! - `agent.rs` 15 处、`pty.rs` 11 处、`workflow.rs` 7 处；
//! - 整个 `remote` 模块的 `catch_unwind` 只包了工作流调度线程，包不到这些。
//!
//! 一旦某处在持锁期间 panic（例如 `snapshot()` 里克隆大结构时分配失败），
//! 远程控制就永久瘫痪，重启应用才能恢复。
//!
//! ## 约定
//!
//! **用 `lock()` 取代裸 `lock().unwrap()`**。中毒后取回内层值继续用：
//! 临界区里的数据本身没有被破坏（panic 发生时守卫的析构已经释放了锁），
//! 「上一次写了一半」的问题由各模块自己的不变量保证（如 `models.rs` 的
//! 写锁、`context_files.rs` 的乐观并发校验）。
//!
//! 已有同款写法的模块（`models.rs`、`context_files.rs`、`remote/config.rs`）
//! 也统一改到这里，避免同一件事有两个写法。
//!
//! 用法：
//! ```ignore
//! use crate::lock_util::lock;
//! let guard = lock(&self.tabs);
//! ```

use std::sync::{Mutex, MutexGuard};

/// 取锁；锁已中毒时取回内层值继续用。
///
/// 一次 panic 不该让子系统永久不可用——这与 `models.rs` / `context_files.rs`
/// 里既有的 `unwrap_or_else(|poisoned| poisoned.into_inner())` 是同一个取舍。
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}
