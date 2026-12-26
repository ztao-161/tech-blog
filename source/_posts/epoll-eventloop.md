---
title: 从 epoll 到 QEventLoop：事件循环如何驱动整个程序
categories: 操作系统
cover: /img/covers/epoll-eventloop.svg
tags:
  - epoll
  - 事件循环
  - 面试
series: 操作系统与并发
interview: true
difficulty: 3
original: true
abbrlink: 46389
date: 2026-12-26 10:10:00
---

> **一句话结论**：事件循环的本质是“不断等待就绪事件 → 取出事件 → 分发给对应回调”；Linux 上常见的事件等待后端是 `epoll`，Qt 的 `QEventLoop`、Android 的 `Looper` 都是在不同平台多路复用机制之上封装的消息与事件调度层。

## 1. 为什么需要事件循环

GUI 程序、网络服务和 Android 主线程都不能用一个阻塞调用永久等待某一个 fd。它们需要同时处理：

- 网络 socket 可读/可写；
- 定时器；
- 鼠标、键盘、绘制事件；
- 跨线程投递的消息；
- 信号和文件描述符事件。

事件循环把这些来源统一成队列或 fd 集合，主线程不必为每个来源创建一个线程。

```text
等待事件 → 取事件 → 执行回调 → 再次等待
```

## 2. epoll 的核心机制

`epoll` 由三个系统调用组成：

1. `epoll_create1()`：创建 epoll 实例；
2. `epoll_ctl()`：向兴趣列表注册、修改或删除 fd；
3. `epoll_wait()`：阻塞等待，只返回已经就绪的 fd。

内核通过就绪链表和回调机制避免每次遍历全部 fd。水平触发 LT 会持续通知就绪状态，边缘触发 ET 只在状态变化时通知一次，通常要求非阻塞 IO 并读到 `EAGAIN`。

{% mermaid %}
sequenceDiagram
    participant App as 事件循环
    participant Kernel as epoll/内核
    participant Fd as socket/管道/定时器
    App->>Kernel: epoll_ctl 注册 fd
    loop 事件循环
        App->>Kernel: epoll_wait
        Fd-->>Kernel: 数据到达/状态变化
        Kernel-->>App: 返回就绪 fd 列表
        App->>Fd: 读取并分发回调
    end
{% endmermaid %}

## 3. QEventLoop 与 epoll 的关系

Qt 并不要求开发者直接操作 `epoll`。`QEventLoop` 负责：

- 处理事件队列；
- 执行定时器和异步回调；
- 在 Windows 上使用 IOCP、macOS 上使用 kqueue、Linux 上使用 `epoll` 等平台后端；
- 支持嵌套事件循环，如模态对话框。

可大致理解为：

```text
QEventLoop：事件类型 + 分发策略 + 定时器 + 跨线程队列
平台事件分发器：epoll / IOCP / kqueue / select 等等待后端
```

Qt 的信号槽跨线程投递并不是直接让接收对象在别的线程执行，而是把事件 post 到接收对象所属线程的事件队列，由该线程的 `QEventLoop` 取出。

## 4. Android Looper 的对应关系

Android 主线程的 `Looper` 同样是消息循环：

- `MessageQueue` 保存消息；
- `nativePollOnce` 底层依赖 Linux 的 epoll/pipe 等唤醒机制；
- `Handler` 向队列投递消息；
- `Looper.loop()` 不断取出消息并分发。

区别在于 Android 还额外处理了同步屏障、异步消息、Choreographer 调度和 UI 绘制消息。

## 5. 高频追问链

1. **epoll 为什么比 select 快？** `epoll_ctl` 注册一次，就绪回调只返回活动 fd；select/poll 每次都要拷贝并线性遍历全部 fd。
2. **LT 和 ET 怎么选？** LT 编程简单、不易漏事件；ET 减少唤醒次数但必须配合非阻塞 fd，一次读到 `EAGAIN`。
3. **epoll 是线程安全的吗？** `epoll_ctl` 可从不同线程调用，但同一个 fd 的并发读写、关闭和生命周期仍需应用层同步。
4. **QEventLoop 和 QThread 是什么关系？** `QThread` 默认在 `run()` 中启动事件循环；对象的线程亲和性决定其槽函数在哪个线程执行。
5. **UI 线程为什么不能阻塞？** 阻塞期间无法处理输入、绘制和消息，会导致卡顿、ANR；耗时任务应移到工作线程或异步回调。

## 6. 易混概念对比

| 机制 | 关注点 | 典型使用者 |
| --- | --- | --- |
| `select/poll` | 跨平台多路复用，线性遍历 fd | 通用网络程序 |
| `epoll` | Linux 高并发 fd 就绪通知 | Redis、Netty、Qt 后端 |
| `QEventLoop` | Qt 事件、定时器、跨线程队列 | Qt 应用 |
| Android `Looper` | Handler/MessageQueue/UI 调度 | Android Framework |

## 7. 实战踩坑

- 在 Qt 主线程执行阻塞网络请求，事件循环无法继续处理绘制和输入，界面会“假死”。
- `QObject` 移动到工作线程后，仍在原线程直接调用其方法；跨线程调用应使用队列连接或 `QMetaObject::invokeMethod`。
- 使用 ET 模式却只读取一次数据，剩余数据没有再次触发通知，导致连接饥饿。
- 在 Android 主线程做同步 IO 或锁等待，即使底层 epoll 很快，也会让 `Looper` 无法处理后续消息。

## 8. 参考资料

- [`epoll(7)` Linux man-pages](https://man7.org/linux/man-pages/man7/epoll.7.html)
- [Qt 文档：The Event System](https://doc.qt.io/qt-6/events.html)
- [Android `Looper` 官方文档](https://developer.android.com/reference/android/os/Looper)
