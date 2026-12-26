---
title: Handler 与 Looper 原理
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

一条 `handler.post(...)` 背后发生了什么，消息为什么能跑到指定线程去执行，主线程空闲时为什么不占 CPU，这些问题只靠记结论很容易答偏，需要对着源码把链路走一遍。这篇文章以 Android 14（API 34）的源码为例，把 Handler、Looper、MessageQueue 串起来讲：先看全貌，再逐个拆开，末尾是几段可以直接使用的代码和排查手段。读完之后，你应该能在子线程里正确地创建 Handler，说清延迟消息使用的时间基准，并在主线程卡住时用日志找出是哪一条消息。前置知识是 Java 线程基础和 `ThreadLocal` 的用法（站内的 [synchronized、volatile 与 Java 内存模型](/android/java-concurrency-jmm/) 讲过），以及 epoll 的基本概念。

## 1. 全貌：一条消息从 post 到执行

Handler 负责发送和处理消息，Looper 负责在它所在的线程上循环取消息，MessageQueue 负责按执行时间保存消息，并在没有到期消息时让线程休眠。发送可以发生在任意线程，处理只发生在 Looper 所在的线程。一次 `post()` 的完整路径如下：

{% mermaid %}
flowchart LR
    A["任意线程调用<br/>Handler.post 或 sendMessage"] --> B["Handler.enqueueMessage<br/>记下 msg.target"]
    B --> C["MessageQueue.enqueueMessage<br/>按 when 插入单链表"]
    C --> D{"新消息排在队头<br/>且 Looper 线程正在休眠"}
    D -- 是 --> E["nativeWake<br/>向 eventfd 写入 8 字节"]
    E --> F
    D -- 否 --> F["Looper 线程<br/>MessageQueue.next 调用 nativePollOnce<br/>阻塞在 epoll_wait"]
    F --> G{"取到到期消息"}
    G -- 否 --> F
    G -- 是 --> H["msg.target.dispatchMessage"]
    H --> I["运行 Runnable<br/>或 Callback 与 handleMessage"]
    I --> J["Message 清空字段<br/>放回对象池"]
    J --> F
{% endmermaid %}

图里出现了四个类，各自的分工是：

| 类 | 与线程的关系 | 职责 | 文中会出现的方法 |
| --- | --- | --- | --- |
| Handler | 发送方可以是任意线程，处理消息时在 Looper 所在线程 | 把 Runnable 或 Message 交给自己绑定的队列；在目标线程分发消息 | `post`、`sendMessage`、`dispatchMessage`、`handleMessage` |
| Message | 无 | 一次任务的载体，记录 `what`、`obj`、`callback`、目标 Handler 和执行时间 `when` | `obtain()`、`recycle()` |
| MessageQueue | 每个 Looper 一个 | 按执行时间排序的单链表；没有到期消息时通过 native 层休眠 | `next()`、`enqueueMessage()`、`addIdleHandler()` |
| Looper | 每个线程最多一个 | 驱动循环：不断调用 `MessageQueue.next()`，把取到的消息交给 `msg.target` | `prepare()`、`loop()`、`quit()` |

**为什么主线程要用「单线程加消息队列」。** Android 的 View 树不是线程安全的。如果允许多个线程同时修改界面，每次访问控件都得加锁，绘制过程中还要防止别处改动树结构，实现复杂，也容易死锁。框架选了另一条路：整棵 View 树只归一个线程管理，其他线程想操作界面，就把操作封装成消息交给这个线程执行。这个线程是主线程，交付任务的机制就是 Looper 和 MessageQueue。这种结构也叫事件循环，线程在「取任务、执行任务、等待任务」之间反复，等待时休眠。

「只有主线程能改界面」这条规则不是 Looper 执行的。`ViewRootImpl` 在操作 View 树之前调用 `checkThread()`，发现当前线程不是创建它的线程，就抛出 `CalledFromWrongThreadException`，消息是 `Only the original thread that created a view hierarchy can touch its views.`。Looper 提供的只是把任务送到主线程的手段。Qt 的信号槽在跨线程调用时，也是把调用投递到目标线程的事件队列，可以对照 [Qt 线程亲和性与 moveToThread](/qt/qt-thread-affinity/) 来理解。

## 2. Looper：把线程变成消息循环线程

### 2.1 prepare()：用 ThreadLocal 登记 Looper

`Looper.prepare()` 只做一件事：检查当前线程有没有 Looper，没有就创建一个并登记到 `ThreadLocal`。

```java
// frameworks/base/core/java/android/os/Looper.java（Android 14）
public static void prepare() {
    prepare(true);
}

private static void prepare(boolean quitAllowed) {
    if (sThreadLocal.get() != null) {
        throw new RuntimeException("Only one Looper may be created per thread");
    }
    sThreadLocal.set(new Looper(quitAllowed));
}

private Looper(boolean quitAllowed) {
    mQueue = new MessageQueue(quitAllowed);
    mThread = Thread.currentThread();
}
```

`sThreadLocal` 是一个静态的 `ThreadLocal<Looper>`，每个线程从中取到的都是自己登记的那个 Looper。当前线程已经有 Looper 时再调用 `prepare()` 会抛出 `RuntimeException`，所以一个线程最多有一个 Looper。私有构造函数做了两件事：创建这个 Looper 专属的 `MessageQueue`，记下当前线程。

参数 `quitAllowed` 决定这个 Looper 能否退出。`prepare()` 传入 `true`；主线程用的 `prepareMainLooper()` 传入 `false`，并把实例保存到静态字段 `sMainLooper`，之后 `Looper.getMainLooper()` 返回的就是它。

### 2.2 loop()：取消息、分发、回收

`Looper.loop()` 的主体是一个 `for (;;)` 循环，只有 `loopOnce()` 返回 false 时才退出。Android 14 把循环体放在 `loopOnce()` 里，下面是删减后的骨架：

```java
// frameworks/base/core/java/android/os/Looper.java（Android 14，有删减）
public static void loop() {
    final Looper me = myLooper();
    if (me == null) {
        throw new RuntimeException("No Looper; Looper.prepare() wasn't called on this thread.");
    }
    // ...
    for (;;) {
        if (!loopOnce(me, ident, thresholdOverride)) {
            return;
        }
    }
}

private static boolean loopOnce(final Looper me,
        final long ident, final int thresholdOverride) {
    Message msg = me.mQueue.next(); // might block
    if (msg == null) {
        // No message indicates that the message queue is quitting.
        return false;
    }
    // ...
    try {
        msg.target.dispatchMessage(msg);
        // ...
    } finally {
        // ...
    }
    // ...
    msg.recycleUnchecked();
    return true;
}
```

这段代码里有三点需要记住。其一，`next()` 可能阻塞：队列里没有到期消息时，线程停在 `next()` 内部，直到有消息到期或者被别的线程唤醒。其二，分发时调用的是 `msg.target.dispatchMessage(msg)`，`target` 是消息入队时记下的 Handler；Looper 自己不保存 Handler，只认消息，所以多个 Handler 可以绑定同一个 Looper。其三，每条消息处理完后调用 `msg.recycleUnchecked()`，把字段清空并放回对象池，供下次 `Message.obtain()` 复用。

分发前后还有两个可选的回调：调用 `setMessageLogging(Printer)` 后，每条消息前后各输出一行日志；设置了 `Observer`，会依次调用 `messageDispatchStarting()` 和 `messageDispatched()`。排查一节会用到前者。

### 2.3 quit() 与 quitSafely()

这两个方法都转到 `MessageQueue.quit(boolean safe)`，区别在于清理队列时保留哪些消息。

| 方法 | 已到期但还没执行的消息 | 未到期的延迟消息 | `loop()` 何时返回 |
| --- | --- | --- | --- |
| `quit()` | 丢弃 | 丢弃 | 立即返回 |
| `quitSafely()` | 继续执行完 | 丢弃 | 已到期的消息处理完后返回 |

两个限制。其一，只有 `quitAllowed` 为 true 的 Looper 才能退出，在主线程上调用 `Looper.getMainLooper().quit()` 或 `quitSafely()` 都会抛出 `IllegalStateException`，消息是 `Main thread not allowed to quit.`。其二，退出之后不能恢复：此后通过这个 Looper 的 Handler 发送消息会返回 false，logcat 里会出现一条警告 `... sending message to a Handler on a dead thread`。需要继续处理任务，只能新建线程。

### 2.4 主线程的 Looper 从哪里来

应用进程的入口是 `ActivityThread.main()`。主线程的 Looper 就是在这里创建并开始循环的：

```java
// frameworks/base/core/java/android/app/ActivityThread.java（Android 14，有删减）
public static void main(String[] args) {
    // ...
    Looper.prepareMainLooper();
    // ...
    ActivityThread thread = new ActivityThread();
    thread.attach(false, startSeq);
    // ...
    Looper.loop();

    throw new RuntimeException("Main thread loop unexpectedly exited");
}
```

`prepareMainLooper()` 在 `attach()` 之前执行，所以任何 Activity、Service 的代码开始运行时，主线程已经有了 Looper 和消息队列。`loop()` 正常情况下不会返回；万一返回，下一行会抛出异常使进程崩溃，因为没有消息循环的主线程已经无法响应任何事件。

### 2.5 示例：HandlerThread 的正确用法

普通线程默认没有 Looper。`HandlerThread` 是一个自带 Looper 的 `Thread`，它的 `run()` 先调用 `Looper.prepare()` 并把 Looper 保存到 `mLooper`，再进入 `Looper.loop()`。使用时有三个要点：必须调用 `start()`，否则 `getLooper()` 返回 null；Handler 要用 `thread.getLooper()` 构造，明确它绑定的是工作线程；不再需要时调用 `quitSafely()`，线程才会退出。

```java
public final class DbWorker {
    private final HandlerThread thread = new HandlerThread("db-worker");
    private final Handler workerHandler;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    public DbWorker() {
        thread.start();                             // 不 start() 时 getLooper() 返回 null
        workerHandler = new Handler(thread.getLooper());
    }

    /** 查询在 db-worker 线程执行，结果交回主线程 */
    public void loadName(String userId, TextView target) {
        workerHandler.post(() -> {
            String name = queryName(userId);        // 耗时操作在后台线程
            mainHandler.post(() -> target.setText(name));   // 界面操作在主线程
        });
    }

    private String queryName(String userId) {
        SystemClock.sleep(200);                     // 模拟一次磁盘读取
        return "user-" + userId;
    }

    /** 在 Activity.onDestroy() 中调用 */
    public void shutdown() {
        thread.quitSafely();
    }
}
```

两个 Handler 绑定了不同的 Looper，两个 `post()` 的任务因此运行在不同的线程上。`quitSafely()` 会丢弃还没到期的消息，已经到期的执行完后，线程从 `Looper.loop()` 返回并结束。

## 3. MessageQueue：按时间排序的单链表

### 3.1 入队：按 when 插入

`MessageQueue` 只有一个链表头 `mMessages`，消息之间通过 `Message.next` 连接。链表按每条消息的 `when` 升序排列，`when` 相同的消息保持入队顺序。所以它不是简单的先进先出：一条 `postDelayed(r, 60_000)` 的消息，会排在之后调用 `post()` 的消息后面。

`Handler.enqueueMessage()` 在入队前把 `msg.target` 设为自己，然后调用 `MessageQueue.enqueueMessage()`，后者在 `synchronized` 块里找到插入位置：

```java
// frameworks/base/core/java/android/os/MessageQueue.java（Android 14，有删减）
boolean enqueueMessage(Message msg, long when) {
    // ...（target 为 null 时抛出 IllegalArgumentException）
    synchronized (this) {
        // ...（消息已在队列中时抛出 IllegalStateException；队列已退出时返回 false）
        msg.markInUse();
        msg.when = when;
        Message p = mMessages;
        boolean needWake;
        if (p == null || when == 0 || when < p.when) {
            // New head, wake up the event queue if blocked.
            msg.next = p;
            mMessages = msg;
            needWake = mBlocked;
        } else {
            needWake = mBlocked && p.target == null && msg.isAsynchronous();
            Message prev;
            for (;;) {
                prev = p;
                p = p.next;
                if (p == null || when < p.when) {
                    break;
                }
                if (needWake && p.isAsynchronous()) {
                    needWake = false;
                }
            }
            msg.next = p; // invariant: p == prev.next
            prev.next = msg;
        }
        // We can assume mPtr != 0 because mQuitting is false.
        if (needWake) {
            nativeWake(mPtr);
        }
    }
    return true;
}
```

这段代码里最需要看懂的是 `needWake`。新消息成为队头（队列为空、`when` 为 0，或者它比原队头更早到期）时，`needWake` 取 `mBlocked`，也就是只有 Looper 线程正停在 `nativePollOnce()` 里休眠，才需要叫醒它。新消息插在队头之后时，队头比它更早到期，`epoll_wait` 的超时会在队头到期时把线程叫醒，这条新消息那时自然会被看到，不需要额外的唤醒。唯一的例外是队头为同步屏障、新消息是队列里最早的异步消息，5.2 节会解释。

### 3.2 next()：等到有到期消息为止

`next()` 也是一个 `for (;;)` 循环。每一轮先调用 `nativePollOnce()` 等待，再重新检查链表：

```java
// frameworks/base/core/java/android/os/MessageQueue.java（Android 14，有删减）
Message next() {
    // ...
    int nextPollTimeoutMillis = 0;
    for (;;) {
        nativePollOnce(ptr, nextPollTimeoutMillis);

        synchronized (this) {
            final long now = SystemClock.uptimeMillis();
            Message prevMsg = null;
            Message msg = mMessages;
            if (msg != null && msg.target == null) {
                // Stalled by a barrier.  Find the next asynchronous message in the queue.
                do {
                    prevMsg = msg;
                    msg = msg.next;
                } while (msg != null && !msg.isAsynchronous());
            }
            if (msg != null) {
                if (now < msg.when) {
                    // Next message is not ready.  Set a timeout to wake up when it is ready.
                    nextPollTimeoutMillis = (int) Math.min(msg.when - now, Integer.MAX_VALUE);
                } else {
                    // Got a message.
                    mBlocked = false;
                    // ...（从链表中摘掉这条消息）
                    msg.markInUse();
                    return msg;
                }
            } else {
                // No more messages.
                nextPollTimeoutMillis = -1;
            }
            // ...（处理退出请求和 IdleHandler）
        }
        // ...
    }
}
```

变量 `nextPollTimeoutMillis` 是传给 `nativePollOnce()` 的等待时长，它决定了 `epoll_wait` 的超时参数：0 表示看一眼就返回，-1 表示一直等到被唤醒，正数表示等到下一条消息到期的时刻。队头消息还没到期时，等待时长是 `msg.when - now`；队列里没有任何消息时是 -1。

### 3.3 休眠发生在 native 层

在 `MessageQueue.java` 里找不到 `wait()` 或者 `LockSupport.park()`，因为休眠在 native 层。`nativePollOnce()` 是 JNI 方法，实现在 `frameworks/base/core/jni/android_os_MessageQueue.cpp` 的 `NativeMessageQueue::pollOnce()`，它调用 native `Looper` 的 `pollOnce()`，最终停在 `system/core/libutils/Looper.cpp` 里的 `epoll_wait()` 上。

`MessageQueue` 构造时通过 `nativeInit()` 创建 native `Looper`。这个对象在构造函数里建立一个用于唤醒的 fd，并把它注册进 epoll 实例：

```cpp
// system/core/libutils/Looper.cpp（Android 14，有删减）
Looper::Looper(bool allowNonCallbacks)
    : mAllowNonCallbacks(allowNonCallbacks),
      mSendingMessage(false),
      mPolling(false),
      mEpollRebuildRequired(false),
      mNextRequestSeq(WAKE_EVENT_FD_SEQ + 1),
      mResponseIndex(0),
      mNextMessageUptime(LLONG_MAX) {
    mWakeEventFd.reset(eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC));
    // ...（创建失败时直接 abort）
    AutoMutex _l(mLock);
    rebuildEpollLocked();    // epoll_create1()，再把 mWakeEventFd 以 EPOLLIN 加入
}

void Looper::wake() {
    uint64_t inc = 1;
    ssize_t nWrite = TEMP_FAILURE_RETRY(write(mWakeEventFd.get(), &inc, sizeof(uint64_t)));
    // ...（写入的字节数不足且不是 EAGAIN 时直接 abort）
}

void Looper::awoken() {
    uint64_t counter;
    TEMP_FAILURE_RETRY(read(mWakeEventFd.get(), &counter, sizeof(uint64_t)));
}
```

`wake()` 向 eventfd 写入 8 个字节，`epoll_wait` 因为这个 fd 变为可读而返回，`pollInner()` 识别出是唤醒 fd 后调用 `awoken()` 把数据读掉，Java 层的 `next()` 接着重新检查链表。eventfd 是一个计数器，多次写入会累加、一次读取全部取走，所以多次唤醒不会堆积。

从 Android 6.0（API 23）起，唤醒 fd 用的是 eventfd；更早的版本是一对 pipe，`wake()` 往写端写入一个字节。不少资料仍按 pipe 来讲，阅读时要对照源码版本。

这与 [epoll 原理与事件循环](/os/epoll-eventloop/) 里「用唤醒 fd 向循环线程投递任务」是同一个模型：线程睡在 `epoll_wait` 上，其他线程往唤醒 fd 写数据把它叫醒。区别在于 Looper 的定时任务没有对应的 fd，它用最早一条消息的到期时间作为 `epoll_wait` 的超时，返回后由 Java 层判断消息是否到期。

### 3.4 时序：从 enqueueMessage 到 wake

下图从 Looper 线程进入休眠开始，依次是发送线程入队、按需唤醒、取出消息：

{% mermaid %}
sequenceDiagram
    participant T as 发送线程
    participant H as Handler
    participant Q as MessageQueue
    participant N as native Looper
    participant L as Looper 线程
    L->>N: nativePollOnce，阻塞在 epoll_wait
    T->>H: postDelayed(r, delay)
    H->>H: when = uptimeMillis() + delay
    H->>Q: enqueueMessage(msg, when)
    Q->>Q: 加锁，按 when 插入链表
    alt 新消息排在队头，且 Looper 线程正在休眠
        Q->>N: nativeWake，向 eventfd 写 8 字节
        N-->>L: epoll_wait 返回
    else 新消息排在队头之后
        Q->>Q: 不唤醒，由 epoll_wait 的超时负责
    end
    L->>Q: next() 重新检查链表
    Q-->>L: 返回到期的消息
    L->>H: msg.target.dispatchMessage(msg)
{% endmermaid %}

## 4. Handler 的分发契约与时间基准

### 4.1 dispatchMessage 的三级顺序

Handler 收到一条消息后，按下面的顺序决定由谁处理：

```java
// frameworks/base/core/java/android/os/Handler.java（Android 14）
public void dispatchMessage(@NonNull Message msg) {
    if (msg.callback != null) {
        handleCallback(msg);
    } else {
        if (mCallback != null) {
            if (mCallback.handleMessage(msg)) {
                return;
            }
        }
        handleMessage(msg);
    }
}
```

第一级，`msg.callback` 不为 null，说明消息来自 `post(Runnable)`，直接调用 `message.callback.run()`，不再经过 `mCallback` 和 `handleMessage()`。第二级，构造 Handler 时传入了 `Callback`，调用 `mCallback.handleMessage(msg)`，返回 true 表示消息已处理，分发结束。第三级，调用 `handleMessage(msg)`，它在 `Handler` 中的默认实现是空方法，由子类覆写。

所以在同一个 Handler 上，`post(Runnable)` 投递的任务和 `sendMessage()` 发送的消息走的是两条路径。想让所有任务经过同一套处理逻辑，就统一使用 `sendMessage()` 系列。

### 4.2 示例：带 Callback 的 Handler

不继承 Handler，也能接收消息。`Handler.Callback` 是一个只有 `boolean handleMessage(Message msg)` 方法的接口，通过构造函数 `Handler(Looper, Callback)` 传入：

```java
public final class RefreshHandler {
    private static final int MSG_REFRESH = 1;

    private final Handler handler;

    public RefreshHandler() {
        // 显式绑定主线程，用 Callback 接收消息
        handler = new Handler(Looper.getMainLooper(), new Handler.Callback() {
            @Override
            public boolean handleMessage(@NonNull Message msg) {
                if (msg.what == MSG_REFRESH) {
                    refresh((String) msg.obj);
                    return true;     // 已处理，不再调用 Handler.handleMessage()
                }
                return false;        // 未处理，交给 Handler.handleMessage()，那里默认是空方法
            }
        });
    }

    /** 任意线程都可以调用，refresh() 在主线程执行 */
    public boolean requestRefresh(String page) {
        return handler.sendMessage(Message.obtain(handler, MSG_REFRESH, page));
    }

    private void refresh(String page) {
        Log.d("Refresh", "refresh " + page + " on " + Thread.currentThread().getName());
    }
}
```

`Message.obtain(handler, what, obj)` 从对象池取一条消息，设置好 `target`、`what` 和 `obj`。`sendMessage()` 的返回值表示消息是否进入了队列。

### 4.3 postDelayed 用的是开机运行时间

`sendMessageDelayed()` 的实现只有几行：

```java
// frameworks/base/core/java/android/os/Handler.java（Android 14）
public final boolean sendMessageDelayed(@NonNull Message msg, long delayMillis) {
    if (delayMillis < 0) {
        delayMillis = 0;
    }
    return sendMessageAtTime(msg, SystemClock.uptimeMillis() + delayMillis);
}
```

`SystemClock.uptimeMillis()` 的官方说明是 "Returns milliseconds since boot, not counting time spent in deep sleep"：从开机算起的毫秒数，不包含深度睡眠的时间。它和 `System.currentTimeMillis()` 有两点区别：进程运行期间，它不会因为用户修改系统时间或网络校时而跳变；设备进入深度睡眠、CPU 挂起期间，它停止增长。

第二点决定了延迟消息在休眠后的行为。调用 `postDelayed(r, 60_000)` 之后，如果设备休眠了 10 分钟，这条消息不会在唤醒时立刻执行，因为休眠的时间没有计入那 60 秒，它要等设备醒来后再把剩余的时间走完。Handler 的官方文档对此的描述是 "Time spent in deep sleep will add an additional delay to execution"。如果需求是「在某个日历时刻执行」，这个时间基准就不合适，应改用 `AlarmManager`，并选择基于墙上时间的闹钟类型。

`postAtTime(Runnable r, long uptimeMillis)` 的第二个参数同样基于 `SystemClock.uptimeMillis()`，含义是执行的绝对时刻，不是延迟时长。传入一个已经过去的时刻，消息会排到队列最前面，效果等同于立即执行，只有 `postAtFrontOfQueue()` 发出的消息（`when` 为 0）能排在它前面。

### 4.4 Message.obtain() 与对象池

`Message` 内部用一个静态链表做对象池，最多保存 50 个实例（`MAX_POOL_SIZE = 50`）。`Message.obtain()` 先看池里有没有空闲对象，有就取出来并把 `flags` 清零，没有才 `new` 一个。`Looper` 处理完一条消息后调用 `msg.recycleUnchecked()`，把 `what`、`obj`、`target`、`callback` 等字段全部清空，再放回池中。

用 `obtain()` 代替 `new Message()`，省的是对象分配和垃圾回收的开销，两者在功能上没有区别。有两个注意点：消息入队之后不要再修改它的字段，因为它随时可能被 Looper 线程分发或者回收；也不要对已经入队的消息调用 `recycle()`，否则 `Message` 会抛出 `IllegalStateException`，消息是 `This message cannot be recycled because it is still in use.`。`Handler.obtainMessage(int what)` 与 `Message.obtain(handler, what)` 的作用相同。

### 4.5 关键方法对照

Handler 的几个发送方法，差别在于入队的内容、执行时间和由谁处理：

| 方法 | 入队的内容 | 执行时间 | 处理入口 |
| --- | --- | --- | --- |
| `post(Runnable r)` | `callback` 为 `r` 的 Message | 立即 | 直接调用 `r.run()` |
| `postDelayed(Runnable r, long delayMillis)` | 同上 | 当前运行时间加 `delayMillis`，负值按 0 处理 | 直接调用 `r.run()` |
| `postAtTime(Runnable r, long uptimeMillis)` | 同上 | `uptimeMillis` 指定的绝对时刻 | 直接调用 `r.run()` |
| `sendMessage(Message msg)` | 调用方准备好的 Message | 立即 | `Callback` 或 `handleMessage()` |
| `sendMessageDelayed(Message msg, long delayMillis)` | 同上 | 当前运行时间加 `delayMillis` | `Callback` 或 `handleMessage()` |

五个方法的返回值都是 boolean，true 表示消息已进入队列，false 表示 Looper 正在退出、消息被丢弃。`post` 系列只需要一个 Runnable，`sendMessage` 系列需要自己设置 `what`、`obj` 等字段，并按 `what` 分支处理。

Looper 和消息队列的几个常用入口：

| 方法 | 返回值 | 说明 |
| --- | --- | --- |
| `Looper.myLooper()` | 当前线程的 Looper，没有则为 null | 只看调用时所在的线程，与 Handler 绑定哪个线程无关 |
| `Looper.getMainLooper()` | 主线程的 Looper | 进程启动后，任何线程都可以调用 |
| `Looper.myQueue()` | 当前线程的 `MessageQueue` | 当前线程没有 Looper 时抛出 `NullPointerException` |
| `MessageQueue.addIdleHandler(IdleHandler handler)` | 无 | 参数为 null 时抛出 `NullPointerException`；任意线程可调用 |
| `Handler.removeCallbacksAndMessages(Object token)` | 无 | `token` 为 null 时移除该 Handler 所有未执行的消息 |

## 5. 两个进阶机制：IdleHandler 与同步屏障

### 5.1 IdleHandler：趁队列空闲时执行

`IdleHandler` 是 `MessageQueue` 的内部接口，只有 `boolean queueIdle()` 一个方法。用 `Looper.myQueue().addIdleHandler()` 注册之后，它在「队列里没有消息，或者队头消息还没到执行时间」的时候被调用，时机是这个线程即将进入休眠之前。返回 true 表示保留，下次空闲时继续调用；返回 false 表示执行一次后移除。

两个限制：IdleHandler 运行在 Looper 所在线程，在主线程注册的 IdleHandler 里做耗时操作，同样会推迟后面的消息；只要队列里还有到期的消息，IdleHandler 就不会执行，所以它不适合有实时性要求的任务。框架自身有使用它的例子：`ActivityThread` 在主线程注册了 `GcIdler`，在空闲时按需触发一次垃圾回收，还注册了 `Idler`，把已经显示完成的 Activity 报告给系统。应用里常见的用法是延迟初始化，把启动阶段不必立刻完成的加载放到首帧显示之后的空档里执行。

### 5.2 同步屏障：让异步消息插队

同步屏障是一条 `target` 为 null 的普通 `Message`，由 `MessageQueue.postSyncBarrier()` 插入队列，`arg1` 字段保存一个用于标识的 token。`next()` 发现队头的 `target` 为 null 时，不再取队头，而是向后找第一条异步消息，也就是 `msg.isAsynchronous()` 返回 true 的消息；同步消息一律跳过。直到 `removeSyncBarrier(token)` 把它移除，同步消息才恢复执行。屏障和普通消息一样按 `when` 排在链表里，排在它前面的消息照常处理。

异步消息有两个来源：对 `Message` 调用 `setAsynchronous(true)`，或者使用 `Handler.createAsync(looper)` 创建的 Handler 发送。平时异步消息和同步消息一起按时间排序，只有遇到屏障时才会被优先取出。

界面绘制依赖这个机制。`ViewRootImpl.scheduleTraversals()` 是界面刷新的入口：

```java
// frameworks/base/core/java/android/view/ViewRootImpl.java（Android 14）
void scheduleTraversals() {
    if (!mTraversalScheduled) {
        mTraversalScheduled = true;
        mTraversalBarrier = mHandler.getLooper().getQueue().postSyncBarrier();
        mChoreographer.postCallback(
                Choreographer.CALLBACK_TRAVERSAL, mTraversalRunnable, null);
        notifyRendererOfFramePending();
        pokeDrawLockIfNeeded();
    }
}
```

它先插入同步屏障，再向 `Choreographer` 登记一次绘制请求。下一个 VSync 信号到来时，`Choreographer` 把 `doFrame` 作为一条异步消息发送到主线程：

```java
// frameworks/base/core/java/android/view/Choreographer.java（Android 14，有删减）
Message msg = Message.obtain(mHandler, this);
msg.setAsynchronous(true);
mHandler.sendMessageAtTime(msg, timestampNanos / TimeUtils.NANOS_PER_MS);
```

没有屏障时，绘制消息要排在积压任务后面，这一帧会赶不上 VSync。有了屏障，即使队列里积压了许多 `post()` 进来的同步任务，绘制消息也能越过它们先执行。`doTraversal()` 开始后的第一件事是调用 `removeSyncBarrier(mTraversalBarrier)`，然后进入 `measure`、`layout`、`draw`，完整链路见 [Android 渲染上屏全链路](/graphics/pixel-to-screen/)。

屏障存在期间所有同步消息都被推迟，所以框架总是成对地插入和移除。`postSyncBarrier()` 是隐藏 API（源码中标注了 `@hide` 和 `@TestApi`），应用代码无法直接调用；如果有任务需要在绘制屏障期间也能执行，可以用 `Handler.createAsync()` 创建异步 Handler。

## 6. 常见错误与排查

### 6.1 在没有 Looper 的线程里创建 Handler

在线程池的线程或者普通的 `new Thread()` 里执行 `new Handler()`，会得到这样的异常：

```text
java.lang.RuntimeException: Can't create handler inside thread Thread[pool-1-thread-1,5,main] that has not called Looper.prepare()
```

线程名部分来自 `Thread.currentThread()`，这里是在 `Executors.newFixedThreadPool()` 创建的第一个线程里触发时的样子，线程的创建方式不同，这部分内容也不同。

原因是 `Handler()` 和 `Handler(Callback)` 这两个构造函数不接收 Looper 参数，它们隐式地绑定当前线程的 Looper。当前线程没有调用过 `Looper.prepare()`，`Looper.myLooper()` 返回 null，构造函数随即抛出异常。这两个构造函数从 Android 11（API 30）起被标记为 `@Deprecated`，原因就是这种隐式绑定容易出错。

修法有三种，按常用程度排列。目标明确是主线程时，写成 `new Handler(Looper.getMainLooper())`。需要一个长期串行执行任务的后台线程时，使用 `HandlerThread`，参考 2.5 节的示例。确实要自己管理线程时，在线程的 `run()` 里依次调用 `Looper.prepare()`、创建 Handler、`Looper.loop()`。

还有一种相反的遗漏：调用了 `Looper.prepare()` 却忘记调用 `Looper.loop()`。这时 Handler 能创建成功，消息也能入队，但没有线程去取，任务不会执行。

### 6.2 非静态 Handler 持有 Activity 导致内存泄漏

在 Activity 里用匿名子类创建 Handler 并覆写 `handleMessage()`，子类会隐式持有外部类，也就是 Activity。Handler 被 `Message.target` 引用，消息在 `MessageQueue` 的链表里，消息队列被主线程 Looper 持有，主线程 Looper 又被静态字段 `sMainLooper` 持有。这是一条通往 GC Root 的强引用链：一条延迟 60 秒的消息入队后，即使用户已经退出页面，Activity 在这 60 秒内也无法被回收。如果消息被反复投递，Activity 就一直不能回收。泄漏的判定方法和排查工具见 [Java 与 ART 的内存管理与 GC](/android/java-memory-gc/)。

两种修法可以单独使用，也可以一起用。第一种是让 Handler 不再强持有 Activity：把 Handler 写成静态内部类，用 `WeakReference` 保存 Activity，处理消息时取出引用，发现 Activity 已经被回收或者正在销毁，就直接返回。第二种是在 `Activity.onDestroy()` 里调用 `handler.removeCallbacksAndMessages(null)`，把这个 Handler 所有还没执行的消息移出队列，引用链随之断开。

```java
public final class ProfileActivity extends Activity {
    private static final int MSG_LOAD = 1;

    /** 静态内部类不持有 Activity，需要时通过弱引用获取 */
    private static final class LoadHandler extends Handler {
        private final WeakReference<ProfileActivity> owner;

        LoadHandler(ProfileActivity activity) {
            super(Looper.getMainLooper());
            owner = new WeakReference<>(activity);
        }

        @Override
        public void handleMessage(@NonNull Message msg) {
            ProfileActivity activity = owner.get();
            if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
                return;                           // Activity 已销毁，放弃这条消息
            }
            if (msg.what == MSG_LOAD) {
                activity.render((String) msg.obj);
            }
        }
    }

    private LoadHandler handler;

    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        handler = new LoadHandler(this);
        handler.sendEmptyMessageDelayed(MSG_LOAD, 30_000);   // 30 秒后才执行的消息
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);   // 移除未执行的消息，断开引用链
        super.onDestroy();
    }

    private void render(String text) {
        // 更新界面
    }
}
```

`removeCallbacksAndMessages(null)` 只能移除这个 Handler 发出的、尚未执行的消息。如果 Activity 对象被放进了 `Message.obj`，或者被 lambda 捕获，同样会延长它的生命周期，排查时要一并检查。

### 6.3 耗时消息：从掉帧到 ANR

主线程上的每条消息都在占用同一段时间。一条消息执行太久，后果分两级。轻的一级是掉帧：`Choreographer` 投递的绘制消息被推迟，这一帧的画面没有按时更新。重的一级是 ANR（Application Not Responding）：系统对几类主线程工作设有超时，超时后弹出不响应对话框。下表是 Android 14 中 AOSP 的默认值，部分硬件会乘以一个倍率，厂商也可以调整：

| 触发 ANR 的条件 | 默认超时 | 定义位置 |
| --- | --- | --- |
| 输入事件在超时时间内没有被处理完 | 5 秒 | `frameworks/native/libs/input/android/os/IInputConstants.aidl` |
| 前台广播的 `onReceive()` | 10 秒 | `ActivityManagerService` 中的 `BROADCAST_FG_TIMEOUT` |
| 前台 Service 的生命周期回调，如 `onStartCommand()`、`onBind()` | 20 秒 | `ActivityManagerConstants` 中的 `DEFAULT_SERVICE_TIMEOUT` |

后台广播和后台 Service 的超时分别是 60 秒和 200 秒。Handler 在这里的角色是：Activity 的生命周期回调、广播的 `onReceive()` 都是主线程上的消息。一条执行了 6 秒的消息排在前面，后面的回调就只能等待，等到超时就触发 ANR。

### 6.4 排查手段

| 现象 | 要确认的事 | 手段 |
| --- | --- | --- |
| 界面卡顿、滑动不流畅 | 哪一条消息耗时最长 | 给主线程 Looper 设置 `Printer`，统计每条消息的执行时间 |
| 发生 ANR | 主线程当时停在哪个调用上 | `adb shell dumpsys activity lastanr` 查看最近一次 ANR；`adb bugreport` 导出的报告里有各线程的调用栈 |
| 页面退出后内存不回落 | 是哪条引用链还持有 Activity | Android Studio Profiler 抓取堆转储，查看 Activity 的引用链 |
| 一帧耗时过长 | 这一帧的时间花在哪个阶段 | Perfetto 抓取 trace，查看主线程上 `Choreographer#doFrame` 及其内部的 `measure`、`layout`、`draw` 切片 |

Printer 的用法很简单。`android.util.Printer` 只有 `println(String x)` 一个方法，把它交给 `Looper.getMainLooper().setMessageLogging()` 之后，每条消息处理前后 Looper 各调用它一次。下面的实现在收尾的那一行上计算耗时，超过阈值就输出一条警告：

```java
public final class MessageCostPrinter implements Printer {
    private static final String START = ">>>>> Dispatching to ";
    private static final String END = "<<<<< Finished to ";
    private long startAt;

    @Override
    public void println(String x) {
        if (x.startsWith(START)) {
            startAt = SystemClock.uptimeMillis();
        } else if (x.startsWith(END) && startAt > 0) {
            long costMs = SystemClock.uptimeMillis() - startAt;
            startAt = 0;
            if (costMs >= 16) {          // 60 Hz 屏幕一帧约 16.6 ms
                Log.w("MessageCost", "took " + costMs + " ms: " + x);
            }
        }
    }

    /** 在 Application.onCreate() 中调用，调试结束后传入 null 关闭 */
    public static void install() {
        Looper.getMainLooper().setMessageLogging(new MessageCostPrinter());
    }
}
```

Looper 输出的两行分别是 `>>>>> Dispatching to <Handler> <callback>: <what>` 和 `<<<<< Finished to <Handler> <callback>`，其中 `<Handler>` 是 Handler 的类名加哈希值，`<callback>` 是 Runnable 或者 null，足以定位到具体的类。日志里出现了一行 `>>>>>` 却迟迟没有对应的 `<<<<<`，主线程就停在那条消息里。Android 10（API 29）给 `Looper` 增加了 `Observer` 接口，在 `messageDispatchStarting()` 和 `messageDispatched()` 之间同样能算出每条消息的耗时，但它是隐藏 API，应用代码不能直接使用，能稳定依靠的是 Printer。

应用进程的主线程 Looper 默认不会为每条消息生成 trace 切片，所以 Perfetto 里要先看框架自己埋的 `Choreographer#doFrame`、`measure`、`layout`、`draw`，判断一帧的时间花在哪个阶段；想看业务代码的耗时，需要在可疑位置自己调用 `Trace.beginSection()` 和 `Trace.endSection()`。

## 7. 学习路径与难点

### 7.1 学习路径

按下面的顺序，每一步都可以用代码验证：

1. 记住四个类的职责，以及「发送在任意线程，处理在 Looper 线程」这句话，能默画出第 1 节的总览图。
2. 读 `Looper.java`，不到 500 行。对照源码确认 `prepare()`、`loop()` 的逻辑，找到 Printer 的两行日志。
3. 读 `Handler.java` 的 `dispatchMessage()` 和几个 `send`、`post` 方法，确认 `post` 系列最终也走到了 `sendMessageDelayed()`。
4. 读 `MessageQueue.java` 的 `next()` 和 `enqueueMessage()`，重点是 `nextPollTimeoutMillis` 和 `needWake` 这两个变量。
5. 读 `android_os_MessageQueue.cpp` 和 `Looper.cpp` 里的 `pollInner()`、`wake()`、`awoken()`，和 [epoll 原理与事件循环](/os/epoll-eventloop/) 对照。
6. 练手：用 `HandlerThread` 写一个串行执行任务的小组件；用 Printer 统计消息耗时，在一条消息里加入 `SystemClock.sleep()`，观察日志的变化；用 `postDelayed()` 写一个倒计时，让设备休眠后再唤醒，验证时间基准。

### 7.2 难点

- Handler 绑定的是 Looper，不是线程。多个 Handler 可以绑定同一个 Looper，它们共享同一个 `MessageQueue`，消息按时间混排。一个线程最多一个 Looper，Handler 的数量不限。
- 阻塞不在 Java 层。线程停在 `nativePollOnce()` 里的 `epoll_wait()` 上，所以在 Java 代码里找不到 `wait()`。
- 队列不是先进先出。排序的依据是 `when`，`postAtFrontOfQueue()` 发出的消息 `when` 为 0，排在最前面。
- `post(Runnable)` 不经过 `handleMessage()`。它的消息带有 `callback`，分发时直接调用 `run()`。
- 延迟消息的时间基准是 `SystemClock.uptimeMillis()`。修改系统时间不影响它，深度睡眠会让它推迟。
- 同步屏障只拦截同步消息，而且只在它排到队头时生效。应用代码不能直接调用 `postSyncBarrier()`。

### 7.3 面试常见追问

子线程怎么创建 Handler？先调用 `Looper.prepare()`，然后创建 Handler 并调用 `Looper.loop()`；或者直接使用 `HandlerThread`；如果只是想回到主线程，写成 `new Handler(Looper.getMainLooper())` 即可。

一个线程能有几个 Looper？最多一个。`prepare()` 通过 `ThreadLocal` 检查当前线程是否已经有 Looper，重复调用会抛出 `RuntimeException`。

主线程一直在循环，为什么不会 ANR？`loop()` 没有消息时，线程休眠在 `epoll_wait()` 上，不占用 CPU。ANR 的原因是某一条消息的处理时间超过了系统规定的超时，不是循环本身。

为什么推荐 `Message.obtain()`？它从对象池里取空闲消息，减少分配和回收。Looper 处理完消息后会把它放回池中。

## 8. 下一步读什么与参考资料

主线程的消息循环如何驱动界面绘制，见 [Android 渲染上屏全链路](/graphics/pixel-to-screen/)；阻塞和唤醒使用的 epoll 模型，见 [epoll 原理与事件循环](/os/epoll-eventloop/)；Handler 泄漏时如何分析引用链，见 [Java 与 ART 的内存管理与 GC](/android/java-memory-gc/)。更多文章见 [Android 分类](/categories/android/) 和 [系列总览](/series/)。

参考资料：

- AOSP 源码（以 Android 14 为例）：`frameworks/base/core/java/android/os/` 下的 `Looper.java`、`Handler.java`、`MessageQueue.java`、`Message.java`、`HandlerThread.java`；`frameworks/base/core/java/android/app/ActivityThread.java`；`frameworks/base/core/java/android/view/ViewRootImpl.java` 和 `Choreographer.java`；`frameworks/base/core/jni/android_os_MessageQueue.cpp`；`system/core/libutils/Looper.cpp`
- [Android `Looper` 官方文档](https://developer.android.com/reference/android/os/Looper)
- [Android `Handler` 官方文档](https://developer.android.com/reference/android/os/Handler)
- [Android `MessageQueue` 官方文档](https://developer.android.com/reference/android/os/MessageQueue)
