---
title: synchronized、volatile 与 Java 内存模型：对照 C++ memory_order 和 Android 线程模型
categories: Android
cover: /img/covers/java-concurrency-jmm.svg
tags:
  - Java
  - 并发
  - 面试
series: 从 C++ 视角理解 Java
interview: true
difficulty: 4
original: true
abbrlink: 90427
date: 2026-12-26 13:00:00
---

> **一句话结论**：JMM（JSR-133）和 C++11 内存模型都建立在 **happens-before** 之上，`synchronized`、`volatile`、`final` 的语义对应 C++ 的 `mutex` 与 `std::atomic` 的各档 memory_order。区别在于：C++ 的数据竞争是未定义行为，Java 的不是（JMM 禁止 out-of-thin-air 值），但竞争的结果同样不可靠。

## 1. 两套内存模型的共同骨架：happens-before

- 硬件基础相同：多核都有写缓冲、缓存和乱序执行，编译器也都会重排。内存模型是语言对“一个线程的写入，另一个线程何时能看到”的承诺。
- C++11 用 `std::atomic` 的 memory_order 和 `mutex` 定义 synchronizes-with，再推出 happens-before；没有同步的冲突访问是**数据竞争，属于未定义行为**，编译器可以据此做激进优化。
- JMM（JSR-133，JDK 5 起生效）用 happens-before 规则定义可见性。数据竞争不是未定义行为：读到的值必须是某个线程真正写入的值（或默认值），不能凭空出现，只是读到哪一个不确定。
- 共同点：只要程序没有数据竞争（“正确同步”），两边的执行都表现为顺序一致（JLS §17.4.3；C++11 同样保证 data-race-free 的程序是顺序一致的）。

| happens-before 规则 | Java（JLS §17.4） | C++11 |
| --- | --- | --- |
| 同一线程内 | 程序顺序规则 | sequenced-before |
| 解锁 → 加锁 | monitor 的 unlock synchronizes-with 后续对同一 monitor 的 lock | `mutex::unlock()` synchronizes-with 后续的 `lock()` |
| volatile 写 → 读 | `volatile` 写 synchronizes-with 后续对同一变量的读 | `atomic` 的 release 写 → acquire 读 |
| 线程启动 | `Thread.start()` happens-before 线程内的所有动作 | `std::thread` 构造函数的完成 synchronizes-with 新线程的执行 |
| 线程结束 | 线程内的所有动作 happens-before `join()` 返回 | 线程执行完成 synchronizes-with `join()` 返回 |
| 传递性 | A happens-before B，B happens-before C，则 A happens-before C | 相同 |

## 2. 线程模型：std::thread ↔ Thread / ExecutorService

| C++ | Java | 说明 |
| --- | --- | --- |
| `std::thread` | `Thread` | 都是 OS 线程的薄封装，Android / Linux 上最终都是 pthread |
| `join()` / `detach()` | `join()` / 守护线程 `setDaemon(true)` | C++ 的 `std::thread` 未 join 就析构会 `std::terminate`；Java 的 `Thread` 对象被回收不影响线程继续运行 |
| `std::jthread` + `stop_token`（C++20） | `interrupt()` + `InterruptedException` | 都是协作式取消，不会强制杀死线程 |
| `std::async` + `std::future` | `ExecutorService.submit()` + `Future<T>` | C++ 标准库没有线程池 |
| `thread_local` | `ThreadLocal` | 见下文 |

- `thread_local` 是语言级存储期：每个线程一份，生命周期随线程，访问的是线程本地存储。`ThreadLocal` 是库级实现：每个 `Thread` 内部有一个 `ThreadLocalMap`，以 `ThreadLocal` 对象为键，`get()` 是一次散列查找。两者都不能代替同步。
- **Android 主线程只是带 Looper 的普通线程**：`ActivityThread.main()` 里调用 `Looper.prepareMainLooper()` 和 `Looper.loop()`，它没有任何语言层面的特权。
- “子线程不能更新 UI”来自框架检查：`ViewRootImpl.checkThread()` 发现当前线程不是创建 View 层级的线程时，抛出 `CalledWithWrongThreadException`。这是运行时检查，不是语言限制；而且 `ViewRootImpl` 创建之前（例如 `onCreate` 阶段）这条检查不会触发，所以“子线程改 UI 没崩”只是侥幸。
- 对照 Qt：QWidget 同样只能在 GUI 线程访问，Qt 用 `QMetaObject::invokeMethod(..., Qt::QueuedConnection)` 切线程，Android 用 `Handler(Looper.getMainLooper()).post(...)`。两者都是把调用打包投递到目标线程的事件队列，并且都自带 happens-before：`MessageQueue` 的入队和出队都持锁，`post()` 之前写的数据在 Runnable 里一定可见。

## 3. synchronized ↔ std::mutex + lock_guard

| | `synchronized` | `std::mutex` + `lock_guard` |
| --- | --- | --- |
| 粒度 | 以对象为单位，每个对象一把监视器锁 | 独立的 `mutex` 对象 |
| 可重入 | 是，同一线程可以重复进入 | 否，重复加锁是未定义行为（需要时用 `recursive_mutex`） |
| 自动释放 | 离开代码块时由编译器生成的 `monitorexit` 释放，异常退出也一样 | `lock_guard` / `unique_lock` 析构时释放 |
| 配套的条件变量 | `wait` / `notify` / `notifyAll` | `condition_variable` |
| 内存语义 | 解锁 happens-before 后续加锁 | `unlock()` synchronizes-with 后续的 `lock()` |
| 实现 | HotSpot：对象头 Mark Word + `ObjectMonitor`；ART：thin lock，竞争时膨胀为 Monitor | pthread_mutex（futex） |

- 锁的状态要按版本作答。经典路径是 无锁 → 偏向锁 → 轻量级锁 → 重量级锁：无竞争时用 CAS 做轻量级锁，竞争激烈才膨胀为带 OS 互斥量的重量级锁。偏向锁从 **JDK 15 起默认禁用并弃用（JEP 374）**，因为撤销偏向的代价在现代应用中已经高于收益。ART 没有偏向锁这一档。
- 内存语义与 `mutex` 一致：`synchronized` 块内的写入，对之后拿到同一把锁的线程全部可见。

```java
synchronized (lock) {                 // 不持锁调用 wait() 会抛 IllegalMonitorStateException
    while (!ready) {                  // 用 while 而不是 if：存在虚假唤醒，且 notifyAll 后条件可能已变
        lock.wait();                  // 释放锁并等待；被唤醒后重新竞争锁
    }
}
```

```cpp
std::unique_lock<std::mutex> lk(m);
cv.wait(lk, [] { return ready; });    // 内部就是 while (!pred()) cv.wait(lk);
```

- 两边的 `wait` 都必须持锁调用，也都要防**虚假唤醒**：Java 必须把条件检查写进 `while`，C++ 用 `wait(lock, pred)`。即使没有虚假唤醒，`notifyAll` 之后所有线程被唤醒去抢锁，抢到锁时条件可能又变了，所以循环是必须的。
- 一个差别：`notify()` 要求持有 monitor；C++ 的 `notify_one()` 允许在不持锁时调用，但条件本身必须在锁内修改。

## 4. volatile ↔ std::atomic

- Java 的 `volatile` 做两件事。**可见性**：volatile 写 synchronizes-with 之后对同一变量的 volatile 读，写之前的所有写入对读之后的代码可见。**有序性**：volatile 读具有 acquire 语义（之后的读写不会重排到它之前），volatile 写具有 release 语义（之前的读写不会重排到它之后）。
- `volatile` 不提供原子的复合操作：`count++` 是“读—加—写”三步，多线程下会丢失更新。需要原子计数时用 `AtomicInteger`，它对应 `std::atomic<int>::fetch_add`；CAS 对应 `compare_exchange_strong`。

| 需求 | Java | C++ |
| --- | --- | --- |
| 只需可见性的标志位 | `volatile boolean stop` | `atomic<bool>`（`load` / `store` 默认是 `seq_cst`） |
| 原子计数 | `AtomicInteger.incrementAndGet()` | `atomic<int>::fetch_add(1)` |
| CAS | `compareAndSet()` | `compare_exchange_strong()` |
| 只要 acquire / release | `VarHandle.getAcquire` / `setRelease`（JDK 9） | `memory_order_acquire` / `memory_order_release` |
| 松弛访问 | `VarHandle.getPlain` / `setPlain`（JDK 9） | `memory_order_relaxed` |

- 强度对照：Java 的 `volatile` 只有一档。volatile 读写都在全局一致的 synchronization order 里（JLS §17.4.5），相当于 C++ 默认的 `memory_order_seq_cst`，比 acquire / release 更强。C++ 可以按需选择 `relaxed` / `acquire` / `release`；Java 直到 JDK 9 的 `VarHandle` 才有这些档位。
- 数据竞争的后果对照：C++ 中未同步的冲突访问是未定义行为，编译器可以把循环里的普通读提升到循环外，`while (!stop) {}` 可能变成死循环。Java 中不加 `volatile` 的 `stop` 也可能永远看不到新值，但这是可见性延迟，不是未定义行为——读到的值一定是某次真实写入的值。

```java
volatile int count = 0;                    // 可见性有了，但 ++ 仍是三步
count++;                                   // 读 → 加 → 写：两个线程同时读到 5，都写回 6
AtomicInteger atomic = new AtomicInteger();
atomic.incrementAndGet();                  // 原子自增，HotSpot 在 x86 上是一条 lock xadd 指令
atomic.compareAndSet(expect, update);      // 对应 std::atomic::compare_exchange_strong
```

## 5. final 字段：Java 有而 C++ const 没有的保证

- JLS §17.5：对象在构造函数结束时视为“完全初始化”。只要线程是在构造完成**之后**才看到该对象的引用，就保证看到 `final` 字段的正确值——即使对象的发布本身存在数据竞争。
- 前提是构造过程中 `this` 不逃逸：不在构造函数里注册监听器、启动线程或调用可被子类重写的方法。这个保证只覆盖 `final` 字段本身，不覆盖同一对象的普通字段，也不覆盖 `final` 字段所指向的可变对象。
- C++ 的 `const` 没有这种跨线程语义：未经同步发布一个对象的指针就是数据竞争，成员是不是 `const` 都一样。C++ 的对应做法是在启动线程之前完成构造（`std::thread` 的构造自带 happens-before），或用 `atomic<T*>` 以 release / acquire 发布。
- 这就是“不可变对象可以在多线程间自由共享”的来源：所有字段 `final`、构造时不泄漏 `this`、引用的对象本身不可变。

## 6. 追问：DCL、ThreadLocal 与线程池

### 6.1 DCL 为什么需要 volatile

```java
class Singleton {
    private static volatile Singleton instance;     // volatile 不可省略

    static Singleton get() {
        Singleton s = instance;                     // 只做一次 volatile 读
        if (s == null) {
            synchronized (Singleton.class) {
                if ((s = instance) == null) {
                    instance = s = new Singleton();  // 没有 volatile 时，引用可能先于字段写入被看到
                }
            }
        }
        return s;
    }
}
```

- 没有 `volatile` 时，其他线程可能看到非空的 `instance`，却看到尚未初始化的字段——引用的发布与构造函数里的写入被重排。`volatile` 写具有 release 语义，保证构造函数的写入先于引用的发布对其他线程可见。
- C++ 对照：函数内的静态变量从 C++11 起线程安全，运行时用 guard 变量保证只初始化一次，等价于“自带 DCL”。Java 里更简单的替代是“静态内部类持有者”，利用类初始化锁（JLS §12.4.2）实现懒加载加线程安全。

```cpp
Singleton& Singleton::get() {
    static Singleton instance;   // C++11 起线程安全：运行时用 guard 保证只构造一次
    return instance;
}
```

### 6.2 ThreadLocal 为什么会泄漏

- `ThreadLocalMap` 的 `Entry` 继承 `WeakReference<ThreadLocal<?>>`：**key 是弱引用，value 是强引用**。
- `ThreadLocal` 对象被回收后 key 变成 `null`，但 value 仍被 `Entry` 强引用，只有后续的 `set` / `get` / `remove` 顺带清理时才会释放。
- 线程池里的线程长期存活，任务结束不调用 `remove()`，value 就一直泄漏；下一个任务还可能读到上一个任务留下的值。

```java
private static final ThreadLocal<Context> CTX = new ThreadLocal<>();
try {
    CTX.set(loadContext());
    handle();
} finally {
    CTX.remove();          // 线程池线程不会退出，不清理就一直持有 value
}
```

### 6.3 ThreadPoolExecutor 的处理顺序

- 提交任务时依次判断：**core → 队列 → max → 拒绝**。
  1. 运行中的线程数小于 `corePoolSize`：创建新的核心线程，即使已有空闲线程；
  2. 否则尝试入队；队列已满才进入下一步；
  3. 线程数小于 `maximumPoolSize`：创建非核心线程；
  4. 已到上限：执行拒绝策略。默认 `AbortPolicy` 抛 `RejectedExecutionException`；`CallerRunsPolicy` 由提交任务的线程自己执行；`DiscardPolicy` / `DiscardOldestPolicy` 直接丢弃。
- 陷阱：`Executors.newFixedThreadPool` 用的是无界的 `LinkedBlockingQueue`，队列永远不满，于是永远到不了 max 和拒绝策略，任务积压直到 OOM；`newCachedThreadPool` 的 max 是 `Integer.MAX_VALUE`，可能创建大量线程。应手工构造 `ThreadPoolExecutor`，使用有界队列、命名的 `ThreadFactory` 和明确的拒绝策略。

## 7. 高频追问链

1. **JMM 是什么？** 对多线程读写共享变量的可见性与有序性的规范，核心是 happens-before：程序顺序、monitor 解锁→加锁、volatile 写→读、线程启动、`join`，以及传递性。
2. **`volatile` 能保证原子性吗？** 不能，只保证可见性和有序性；`i++` 需要 `AtomicInteger` 或加锁。
3. **`volatile` 对应哪一档 memory_order？** 相当于 `seq_cst`，不是 acquire / release；JDK 9 的 `VarHandle` 才提供 acquire / release 和 plain（约等于 relaxed）档位。
4. **Java 的数据竞争是未定义行为吗？** 不是。JMM 禁止凭空造值，读到的一定是某次写入的值，但结果不确定，所以同样要避免；C++ 的数据竞争则是未定义行为。
5. **锁升级怎么答？** 经典路径是 无锁 → 偏向锁 → 轻量级锁 → 重量级锁；偏向锁从 JDK 15 起默认禁用并弃用（JEP 374），ART 则没有偏向锁。
6. **`wait()` 为什么要写在循环里？** 防虚假唤醒；`notifyAll` 后多个线程竞争，拿到锁时条件可能已不成立。`condition_variable::wait(lock, pred)` 内部同样是循环。
7. **DCL 为什么要加 `volatile`？** 防止对象引用先于构造函数的写入对其他线程可见；C++ 用函数内静态变量（C++11 起线程安全）即可。
8. **`final` 字段有什么线程安全保证？** 构造完成后，即使发布存在竞争，其他线程也能看到 `final` 字段的正确值；前提是构造过程中 `this` 不逃逸。
9. **子线程为什么不能更新 UI？** `ViewRootImpl.checkThread()` 的框架检查，抛 `CalledWithWrongThreadException`；不是语言限制，切回主线程用 `Handler.post`。
10. **虚拟线程下的 `synchronized`（加分项）？** JDK 21 的虚拟线程在 `synchronized` 块里阻塞会“钉住”载体线程，JDK 24（JEP 491）已改为不再钉住。

## 8. 常见错误

| 错误 | 后果 | 正确做法 |
| --- | --- | --- |
| 用 `volatile int` 做 `++` | 丢失更新 | `AtomicInteger` / `LongAdder`，或加锁 |
| `if (cond) wait();` | 虚假唤醒后条件不成立仍继续执行 | `while (!cond) wait();`；C++ 用 `wait(lock, pred)` |
| 不持锁调用 `wait()` / `notify()` | `IllegalMonitorStateException` | 在 `synchronized` 块内调用 |
| DCL 不加 `volatile` | 可能读到未完全构造的对象 | 加 `volatile`，或改用静态内部类 |
| 线程池中 `ThreadLocal` 不清理 | 泄漏、任务之间串数据 | `finally` 中 `remove()` |
| 用 `Executors` 默认工厂建线程池 | 无界队列积压或线程数失控 | 手工构造 `ThreadPoolExecutor`，有界队列 + 拒绝策略 |
| 认为子线程改 UI“没崩就是安全” | 竞态、偶现崩溃 | 一律切回主线程 |
| C++ 侧对 `std::mutex` 递归加锁 | 未定义行为 | 改用 `recursive_mutex`，或重构去掉递归 |

## 9. 实战踩坑

- **volatile 计数器少加**：现象是并发压测后计数小于预期；定位时写多线程单测反复累加并对比期望值，发现丢失更新与并发度正相关；根因是 `volatile int` 的 `++` 仍是非原子的三步操作；修复为改用 `AtomicInteger.incrementAndGet()`，竞争激烈时用 `LongAdder`。
- **线程池任务读到上一次的数据**：现象是偶发处理了别的请求的上下文，堆转储中 `ThreadLocalMap$Entry` 的 value 占比很高；定位时用 MAT 沿 `Thread` → `threadLocals` 找到被持有的 value；根因是任务结束没有 `remove()`，而线程池线程长期存活；修复为在 `finally` 中调用 `CTX.remove()`。
- **固定线程池任务积压导致 OOM**：现象是任务延迟越来越大，最终堆内存溢出；定位时堆转储里 `LinkedBlockingQueue` 持有大量待执行任务，而线程数始终等于 core；根因是 `newFixedThreadPool` 的无界队列使流程永远到不了 max 和拒绝策略；修复为手工构造 `ThreadPoolExecutor`，使用有界队列并配置明确的拒绝策略。
- **后台线程偶现 UI 崩溃**：现象是崩溃栈顶部为 `ViewRootImpl.checkThread` 抛出的 `CalledWithWrongThreadException`，且并非每次必现；定位时回溯日志发现是回调跑在工作线程；根因是回调线程直接调用了 View 的方法，而检查只在到达 `ViewRootImpl` 的路径上触发；修复为用 `Handler(Looper.getMainLooper()).post()` 或 `View.post()` 切回主线程。
- **用 `if` 等待条件导致偶发异常**：现象是消费者偶发在条件不成立时取到空对象；定位时日志显示 `notifyAll` 之后多个线程依次醒来；根因是 `notifyAll` 唤醒了所有等待者，后拿到锁的线程条件已被改掉，而代码只在 `if` 里判断了一次；修复为改为 `while (!ready) wait();`。

## 10. 参考资料

- [JLS Chapter 17：Threads and Locks（Java SE 17）](https://docs.oracle.com/javase/specs/jls/se17/html/jls-17.html)
- [cppreference：std::memory_order](https://en.cppreference.com/w/cpp/atomic/memory_order)
- [JEP 374：Disable and Deprecate Biased Locking](https://openjdk.org/jeps/374)、[JEP 491：Synchronize Virtual Threads without Pinning](https://openjdk.org/jeps/491)
- Brian Goetz 等《Java 并发编程实战》（Java Concurrency in Practice）第 16 章
- Android 官方文档：`Handler`、`Looper`；另见本站[《Handler、Looper 与 MessageQueue：Android 主线程消息循环全链路》](/android/handler-looper/)
- 本系列上一篇：[对象谁来释放：从 RAII、shared_ptr 到 JVM 与 ART 的内存与 GC](/android/java-memory-gc/)
