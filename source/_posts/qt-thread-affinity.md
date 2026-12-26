---
title: Qt 线程亲和性：moveToThread 后槽函数到底在哪个线程执行
categories: Qt
cover: /img/covers/qt-thread-affinity.svg
tags:
  - Qt
  - 信号槽
  - 多线程
  - 事件循环
  - 面试
series: Qt 机制与渲染
interview: true
difficulty: 3
original: true
abbrlink: 41550
date: 2026-12-26 11:00:00
---

> **一句话结论**：QObject 的线程亲和性决定它的事件由哪个线程的事件循环分发；`moveToThread()` 改变对象归属，跨线程信号槽默认变成队列连接，槽函数在接收对象所属线程执行，而不是在 `emit` 的线程执行。

## 1. 线程亲和性是什么

每个 `QObject` 都记录一个所属线程，即 `thread()` 返回的 `QThread*`。普通对象创建在哪个线程，默认就属于哪个线程。

```cpp
QThread workerThread;
Worker* worker = new Worker;       // 此时属于当前主线程
worker->moveToThread(&workerThread);
workerThread.start();
```

`moveToThread()` 要求对象没有父对象，因为父子对象必须处于同一线程。

## 2. 信号槽连接类型

- `DirectConnection`：发射信号的线程直接调用槽函数；
- `QueuedConnection`：把事件投递到接收对象所属线程的事件队列；
- `AutoConnection`：同线程时等价于直连，跨线程时等价于队列连接；
- `BlockingQueuedConnection`：跨线程投递并阻塞发送线程，直到槽执行完成。

```cpp
connect(&timer, &QTimer::timeout, worker, &Worker::doWork);
// worker 已 moveToThread：槽在 workerThread 执行
```

## 3. 完整时序

{% mermaid %}
sequenceDiagram
    participant UI as 主线程
    participant Q as 工作线程事件队列
    participant W as Worker
    UI->>Q: emit signal / post event
    Q->>W: workerThread 事件循环取出事件
    W->>W: 执行槽函数
    W-->>UI: 通过信号回传结果
{% endmermaid %}

工作线程必须运行事件循环，否则队列连接不会被处理：

```cpp
QThread thread;
thread.start();  // QThread::run() 默认调用 exec()
```

如果重写 `QThread::run()` 并执行自己的长循环，就需要在合适位置调用 `exec()`，否则该线程的定时器和队列槽可能失效。

## 4. 高频追问链

1. **子对象能 moveToThread 吗？** 不能。带父对象的 QObject 必须与父对象同线程，移动时应移动整个对象树。
2. **槽函数里操作 UI 会怎样？** 非 GUI 线程直接操作 QWidget 可能崩溃或出现未定义行为；UI 只能在主线程访问。
3. **`emit` 后槽函数立即执行吗？** 跨线程队列连接不会立即执行；它只是把事件放入目标线程队列。
4. **如何把任务投递到工作线程？** 可使用 `QMetaObject::invokeMethod`、队列信号槽，或 `QThreadPool` + `QRunnable`。
5. **BlockingQueuedConnection 有什么风险？** 如果目标线程正在等待发送线程，或目标事件循环未运行，会死锁。
6. **QThread 本身属于哪个线程？** QThread 对象通常属于创建它的线程，而 `run()` 中的代码运行在新线程；不要把“QThread 对象归属”和“线程执行体”混为一谈。

## 5. 易混对比

| 写法 | 执行位置 | 适用场景 |
| --- | --- | --- |
| 普通直连 | `emit` 所在线程 | 同线程或明确要求同步 |
| 自动连接 | 同线程直连，跨线程队列 | 最常用 |
| 队列连接 | 接收对象所属线程 | 跨线程安全切换 |
| BlockingQueued | 接收线程，发送线程阻塞 | 必须立即拿结果且确定不会死锁 |

## 6. 实战踩坑

- 把 `Worker` 设为 `QThread` 的子对象后再 `moveToThread`，会触发 Qt 警告；应在无父对象时移动。
- 在工作线程中直接 `setText()` 更新控件，偶发崩溃且问题难复现；应定义结果信号，由主线程槽更新 UI。
- 线程退出时仍有排队事件或未完成回调；应先断开信号、请求退出，再 `wait()`，避免对象析构时事件仍在队列中。
- 以为 `moveToThread` 会移动所有线程局部资源；实际上线程亲和性只影响 QObject 事件分发，不自动迁移锁、文件句柄或裸指针。

## 7. 参考资料

- [Qt：Threads & QObjects](https://doc.qt.io/qt-6/threads-qobject.html)
- [Qt：Signal & Slot Mechanism](https://doc.qt.io/qt-6/signalsandslots.html)
- [QMetaObject::invokeMethod](https://doc.qt.io/qt-6/qmetaobject.html#invokeMethod)
