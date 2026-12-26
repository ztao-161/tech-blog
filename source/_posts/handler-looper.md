---
title: Handler、Looper 与 MessageQueue：Android 主线程消息循环全链路
categories: Android
cover: /img/covers/handler-looper.svg
tags:
  - Android
  - Handler
  - Looper
  - 消息队列
  - 面试
series: Android 框架与图形
interview: true
difficulty: 2
original: true
abbrlink: 54698
date: 2026-12-26 12:00:00
---

> **一句话结论**：`Looper` 为线程维护 `MessageQueue`，`Handler` 负责把消息或 Runnable 入队，`Looper.loop()` 不断取出并分发；主线程在 `ActivityThread.main()` 中已准备好 Looper，因此应用启动后可以持续处理 UI、输入、生命周期和异步任务。

## 1. 三个角色的职责

- **Handler**：发送消息、处理消息；可绑定指定 Looper。
- **MessageQueue**：按时间和优先级维护消息队列，底层通过 native 机制阻塞等待。
- **Looper**：调用 `loop()` 驱动消息循环，通过 `ThreadLocal` 为每个线程保存独立实例。

```kotlin
val handler = Handler(Looper.getMainLooper())
handler.post {
    // 该 Runnable 在主线程执行
}
```

## 2. 一次 post 的完整链路

```text
Handler.post(Runnable)
  → getPostMessage / enqueueMessage
  → MessageQueue.enqueueMessage
  → nativeWake 唤醒等待
  → Looper.loop() 取出 Message
  → Message.target.dispatchMessage()
  → Handler.handleMessage() 或 Runnable.run()
```

如果消息的执行时间在未来，`MessageQueue` 会按 `when` 排序；`next()` 在没有到期消息时通过 `nativePollOnce` 进入阻塞。

## 3. 同步屏障与异步消息

UI 绘制等场景需要优先处理消息，Android 引入同步屏障：

1. `postSyncBarrier()` 向队列插入一个 target 为 null 的屏障消息；
2. `MessageQueue.next()` 遇到屏障后，寻找异步消息；
3. 异步消息可跳过屏障，例如 `Choreographer` 的帧回调；
4. 处理完成后 `removeSyncBarrier()` 移除屏障。

这保证了 VS/VSync 相关的关键消息能够优先于普通消息执行，但屏障使用不当会导致普通消息长期无法处理。

## 4. 为什么主线程不会卡死

主线程的 `Looper.loop()` 是一个持续循环。只要消息队列中有事件，就处理；没有事件时在 native 层休眠，不会持续占用 CPU。真正造成卡顿的是**某一条消息处理太久**，而不是循环本身。

## 5. 高频追问链

1. **子线程如何创建 Handler？** 必须先调用 `Looper.prepare()`，再创建 Handler，最后调用 `Looper.loop()`；也可直接使用 `HandlerThread`。
2. **一个线程可以有几个 Looper？** `ThreadLocal` 保证一个线程一个 Looper；`prepare()` 重复调用会抛出异常。
3. **Handler 内存泄漏怎么产生？** 非静态内部类 Handler 隐式持有 Activity，延迟消息未清理时会延长 Activity 生命周期；应使用静态类、弱引用并在销毁时 `removeCallbacksAndMessages(null)`。
4. **主线程 Handler 为什么能更新 UI？** 主线程 Looper 负责分发消息，`handleMessage` 运行在主线程；子线程更新 UI 仍需切回主线程。
5. **IdleHandler 什么时候执行？** 消息队列即将空闲时执行，适合延迟初始化、预加载等不紧急任务，但不能做耗时操作。
6. **Message 是否必须 new？** 推荐 `Message.obtain()` 从对象池复用，减少频繁分配。

## 6. 易混对比

| 概念 | 作用 | 常见误解 |
| --- | --- | --- |
| Handler | 发送/处理消息 | Handler 本身不维护队列 |
| Looper | 驱动循环 | 不是每个 Handler 一个 Looper |
| MessageQueue | 存储和调度消息 | 不只是先进先出，还按时间排序 |
| AsyncTask | 旧的线程切换封装 | 现代代码更推荐协程/Executor + Handler 或生命周期感知组件 |

## 7. 实战踩坑

- 在 `Activity.onDestroy()` 后仍有延迟消息执行 UI 操作，导致崩溃；应清理 Handler 消息并判断生命周期。
- 在主线程 `handleMessage()` 中做数据库、网络或大对象解析，引发掉帧甚至 ANR。
- 错误地在子线程创建无 Looper 的 Handler，触发 “Can't create handler inside thread that has not called Looper.prepare()”。
- 同步屏障后忘记移除，普通消息被阻塞，表现为界面无响应但 VSync 消息仍可能执行。

## 8. 参考资料

- [Android `Looper`](https://developer.android.com/reference/android/os/Looper)
- [Android `Handler`](https://developer.android.com/reference/android/os/Handler)
- [Android `MessageQueue`](https://developer.android.com/reference/android/os/MessageQueue)
