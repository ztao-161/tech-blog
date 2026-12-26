---
title: synchronized、volatile 与 Java 内存模型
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

写过 C++ 的人初学 Java 并发，最容易把两种语言的 `volatile` 当成同一个东西：C++ 的 `volatile` 只约束编译器在单个线程内的优化，Java 的 `volatile` 是线程之间的同步语义。这篇文章从「一个线程的写入，另一个线程什么时候能看到」出发，讲清 happens-before 规则和 `synchronized`、`volatile`、`final` 的保证，再延伸到原子类、并发工具和 Android 的主线程模型，并与 C++11 的 `memory_order`、`std::mutex` 对照。读完之后你应该能判断一段并发代码有没有数据竞争、该用锁还是 `volatile`，并能用 `jstack` 定位死锁和停止标志失效这类问题。前置知识是 Java 的基本语法和 C++ 的 `std::atomic`。

## 1. 为什么需要内存模型

内存模型回答的问题是：一个线程写入了共享变量，另一个线程在什么条件下能读到这个值。需要这条约定，是因为编译器和处理器都会做「单线程看不出来」的优化，放到多线程里却会改变结果。

{% mermaid %}
flowchart TD
    A["线程 A 写入共享变量"] --> B["写入先停留在写缓冲区，其他核不会立刻看到"]
    B --> C["编译器与处理器还可能调换指令顺序"]
    C --> D{"两个线程之间有 happens-before 吗？"}
    D -- 没有 --> E["数据竞争：读到哪个值没有保证"]
    D -- 有 --> F["按规则传递可见性"]
    F --> G["锁：解锁 happens-before 后续加锁"]
    F --> H["volatile：写 happens-before 后续读"]
    F --> I["线程启动、终止与传递性"]
    G --> J["synchronized、ReentrantLock、并发容器"]
    H --> K["volatile、Atomic 类、VarHandle"]
    I --> L["线程池提交任务、Handler.post"]
{% endmermaid %}

优化来自三处：重排序，JIT 和 CPU 会调换没有数据依赖的指令；写入延迟，写入先进入当前核的写缓冲区（store buffer），稍后才对其他核可见，其他核也可能因为缓存失效消息还没处理完而读到旧值，多级缓存之间虽有一致性协议，同步却不会立刻发生；寄存器缓存，JIT 发现某段代码中没有人修改某个变量，就把值留在寄存器里，不再读取内存。

```java
class ReorderDemo {
    int data = 0;              // 普通变量
    boolean ready = false;     // 普通变量，没有 volatile

    void writer() {            // 线程 A
        data = 42;             // 1
        ready = true;          // 2
    }

    void reader() {            // 线程 B
        if (ready) {                           // 3
            System.out.println(data);          // 4 可能打印 0
        }
    }
}
```

线程 B 可能打印 `0`：JIT 可以把第 4 步对 `data` 的读取提到第 3 步之前，两者没有数据依赖；ARM 这类弱顺序架构还允许两次写入乱序地对 B 可见，x86 不打乱「写-写」和「读-读」的顺序，但拦不住编译器重排。两个线程访问同一个变量、至少一方在写、中间没有同步关系，这就是 Java 内存模型（JMM）所说的数据竞争，规范不保证结果。

## 2. happens-before：可见性的传递规则

JMM（JSR-133，从 JDK 5 起生效）不直接禁止重排，而是定义 happens-before 关系：写 W happens-before 读 R 时，R 不会读到 W 之前的旧值。**happens-before 是可见性保证，不是时间先后**。写入在时钟上先发生，不代表它 happens-before 之后的读取，没有同步关系的写入照样可能读不到；两个动作有 happens-before 关系，实现也仍可调换执行顺序，只要结果与按序执行一致。

| 规则 | 内容 |
| --- | --- |
| 程序顺序 | 同一线程内，前面的动作 happens-before 后面的动作 |
| 监视器锁 | 解锁 happens-before 后续对同一把锁的加锁 |
| volatile | 写 happens-before 后续对同一变量的读 |
| 线程启动 | `Thread.start()` 之前的动作 happens-before 新线程中的所有动作 |
| 线程终止 | 线程中的所有动作 happens-before `join()` 返回 |
| 中断 | `interrupt()` happens-before 被中断线程检测到中断 |
| 传递性 | A happens-before B，B happens-before C，则 A happens-before C |

程序顺序规则常被误解成「同一线程内不会重排」，它只保证线程内靠后的动作能看到靠前动作的结果，重排仍然允许，它的作用是与别的规则接力。监视器锁规则保证解锁对后续加锁可见：线程 A 在 `synchronized` 块里写入的全部数据，对之后拿到同一把锁的线程 B 全部可见。volatile 规则针对单个变量，写之前的其他写入跟着一起可见。线程启动和终止规则对应 `Thread.start()` 与 `join()`：启动前准备的数据，新线程里直接可用；线程里的写入，`join()` 返回之后可以放心读取。

把第 1 节 `ReorderDemo` 的 `ready` 声明为 `volatile`，结果就确定了：

{% mermaid %}
sequenceDiagram
    participant A as 线程 A
    participant B as 线程 B
    A->>A: data = 42（普通写）
    A->>A: ready = true（volatile 写）
    Note over A: 程序顺序：写 data happens-before 写 ready
    A->>B: volatile 规则：写 ready happens-before 读到 true 的读
    B->>B: 读 ready，得到 true（volatile 读）
    B->>B: 读 data，一定是 42
    Note over A,B: 传递性：写 data happens-before 读 data
{% endmermaid %}

三条规则接力后，写 `data` happens-before 读 `data`，打印的一定是 `42`。`Handler.post()` 和线程池的 `submit()` 也是同一类交接，第 7 节会用到。

## 3. synchronized：一把锁同时保证原子性与可见性

`synchronized` 做两件事：被包裹的代码同一时刻只有一个线程执行；块内的写入对下一个拿到锁的线程可见。需要互斥时用它，原子性和可见性一起解决，不必再给块内的变量加 `volatile`。

| 写法 | 锁的是哪个对象 |
| --- | --- |
| `synchronized void m()`，实例方法 | 该方法所在的对象，即 `this` |
| `static synchronized void m()`，静态方法 | 方法所在类的 `Class` 对象，例如 `Foo.class` |
| `synchronized (obj) { ... }`，代码块 | 括号里的 `obj` |

实例方法和静态方法锁的是两个不同的对象，同时加 `synchronized` 也不会互斥。同步方法在字节码里是 `ACC_SYNCHRONIZED` 标志，同步代码块编译成一对 `monitorenter` / `monitorexit`，块内抛出异常时由编译器生成的异常处理器释放锁。

`synchronized` 可重入，同一线程可以重复进入自己持有的锁；`std::mutex` 不允许重复 `lock()`，那是未定义行为，需要时用 `recursive_mutex`。

`wait()`、`notify()`、`notifyAll()` 是 `Object` 的方法，必须在持有该对象的锁时调用，否则抛出 `IllegalMonitorStateException`。等待要写成 `while` 循环：规范允许没有任何 `notify` 的虚假唤醒；`notifyAll()` 唤醒的全部线程依次抢锁，后拿到锁的线程看到的条件可能已被改掉。

```java
import java.util.ArrayDeque;
import java.util.Queue;

class TaskQueue {
    private final Queue<Runnable> queue = new ArrayDeque<>();
    private final Object lock = new Object();

    void put(Runnable task) {
        synchronized (lock) {                 // 必须持有 lock 才能调用 notifyAll
            queue.add(task);
            lock.notifyAll();
        }
    }

    Runnable take() throws InterruptedException {
        synchronized (lock) {
            while (queue.isEmpty()) {         // 用 while：醒来后条件可能已不成立
                lock.wait();                  // 释放 lock 并等待，返回时已重新持有 lock
            }
            return queue.remove();
        }
    }
}
```

`notify()` 只唤醒一个等待者，同一把锁上有多个线程等待不同条件时，被唤醒的可能不是需要的那个，拿不准就用 `notifyAll()`。C++ 的 `condition_variable::wait(lock, pred)` 内部就是同样的循环。

实现上，HotSpot 把锁状态记录在对象头的 Mark Word 里，无竞争时用 CAS 加锁，有竞争才膨胀为 `ObjectMonitor`；ART 的做法叫 thin lock。其中偏向锁这一档从 JDK 15 起默认禁用并标记废弃（JEP 374），锁升级的细节不再展开。

## 4. volatile 与 final：不加锁时的两个保证

### 4.1 volatile 保证可见性与有序性

`volatile` 适合一个线程写、其他线程读的变量：写入对后续读取可见，写之前的其他写入一起可见，读写两侧的普通读写不会被重排到另一侧。用普通 `boolean` 做停止标志时，`while (!stop)` 里的读取会被 JIT 提到循环外，线程再也停不下来；声明为 `volatile` 后每次循环都重新读取。

Java 的 `volatile` 只有一档，读写都是顺序一致的，相当于 C++ 的 `memory_order_seq_cst`，比 acquire / release 更强。更细的档位由 JDK 9 引入的 `VarHandle` 提供（JEP 193），例如 `getAcquire()` 和 `setRelease()`，见第 5 节。实现上，以 x86-64 的 HotSpot 为例，volatile 写之后有一条带 `lock` 前缀的加法指令（`lock addl $0, (%rsp)`），让之前的写入对其他处理器可见；volatile 读只是一条普通 load 指令。

`volatile` 不保证复合操作的原子性。`count++` 是读取、加一、写回三步，两个线程可能同时读到 5、各自写回 6，各执行一万次后结果通常小于两万：

```java
class LostUpdate {
    volatile int count = 0;         // 每次读写都可见，但 ++ 仍然丢失更新

    void increment() {
        count++;                    // 读取、加一、写回：三步之间可能被其他线程插入
    }
}
```

需要原子计数时用 `AtomicInteger.incrementAndGet()`，见第 6 节。另外，`volatile` 修饰数组或对象时只保证引用本身可见：`volatile int[] arr` 之后执行 `arr[0] = 1`，其他线程不保证看到新的 `arr[0]`。

### 4.2 双重检查锁定为什么需要 volatile

```java
class Singleton {
    private static volatile Singleton instance;   // 去掉 volatile，下面的写法就是错的

    static Singleton get() {
        if (instance == null) {                   // 第一次检查：volatile 读，避免每次都加锁
            synchronized (Singleton.class) {
                if (instance == null) {           // 第二次检查：拿到锁后重新读取
                    instance = new Singleton();   // volatile 写：构造函数中的写入先于引用可见
                }
            }
        }
        return instance;
    }

    private Singleton() {}
}
```

`new Singleton()` 分三步：分配内存、执行构造函数写入字段、把引用保存到 `instance`。没有 `volatile` 时后两步可能被重排，另一个线程在方法开头的检查处读到非空的 `instance`，拿到的对象却还没有完成字段赋值。加上 `volatile` 后，构造函数里的写入先于引用对其他线程可见。更简单的写法是静态内部类或枚举，类初始化由 JVM 用初始化锁保证只执行一次（JLS §12.4.2）；C++ 里函数内的 `static` 局部变量从 C++11 起由运行时保证只初始化一次，效果相同。

### 4.3 final 字段的初始化安全

JLS §17.5 规定：线程在对象构造完成之后才拿到它的引用时，一定能看到所有 `final` 字段在构造函数里被设置的值，即使这个对象的发布存在数据竞争。「不可变对象可以在多线程之间自由共享」就来自这里，条件是字段全部 `final`、构造过程中不泄漏 `this`、字段指向的对象本身也不可变。

这个保证只覆盖 `final` 字段本身：同一对象里的普通字段不受保护；`final` 字段指向可变对象时，例如 `final List<String> names`，列表内容的变化仍然需要同步。

前提是 `this` 不在构造过程中逸出。在构造函数里注册监听器、启动线程、调用可被子类重写的方法、把 `this` 存进静态字段，都会让其他线程在构造完成之前拿到引用，此时 `final` 字段可能还是默认值。C++ 的 `const` 没有这种跨线程语义，要在启动线程之前完成构造（`std::thread` 的构造函数自带 happens-before），或用 `atomic<T*>` 以 release / acquire 发布指针。

## 5. Java 与 C++ 内存操作的对照

| 需求 | Java | C++ | 对应程度 |
| --- | --- | --- | --- |
| 只有可见性要求的标志 | `volatile boolean` | `atomic<bool>`，`load` / `store` 默认 `seq_cst` | 语义相同 |
| 原子计数与比较并交换 | `AtomicInteger.incrementAndGet()`、`compareAndSet()` | `atomic<int>::fetch_add(1)`、`compare_exchange_strong()` | 相同 |
| 只要 acquire / release | `VarHandle.getAcquire()` / `setRelease()` | `memory_order_acquire` / `memory_order_release` | 相同 |
| 松弛访问 | `VarHandle.getOpaque()` / `setOpaque()` | `memory_order_relaxed` | 接近：都保证单个变量的修改顺序，不建立 happens-before |
| 互斥 | `synchronized`、`ReentrantLock` | `std::mutex` 加 `lock_guard` | 内存语义相同；`synchronized` 可重入，`std::mutex` 不可 |
| 条件等待 | `wait()` / `notifyAll()` | `condition_variable` | 相同；`notify_one()` 不要求持锁 |
| 发布构造完成的对象 | `final` 字段的初始化安全 | 无对应，`const` 没有线程语义 | 不能对应 |
| 数据竞争的后果 | 读到某个真实写入的值或默认值，可能是旧值 | 未定义行为 | 不能对应 |
| `volatile` 关键字 | 线程间的可见性与有序性 | 只禁止编译器优化，用于访问设备寄存器和信号处理 | 同名不同义 |

数据竞争的后果是两边差别最大的地方。C++ 标准把数据竞争定为未定义行为，编译器可以假设它不会发生，把循环里的读取提升到循环外，`while (!stop) {}` 可能被优化成死循环。Java 的数据竞争不是未定义行为：读到的值一定是某个线程真正写入的值或默认值，只是可能是旧值，所以 `while (!stop) {}` 的最坏结果是循环不退出。另外，正确同步的 Java 程序整体表现为顺序一致（JLS §17.4.3）；C++ 程序一旦混入 acquire / release 或 relaxed，即使没有数据竞争也不保证这一点。

## 6. 原子类与并发工具

`AtomicInteger` 的基础操作是比较并交换：`compareAndSet(int expect, int update)` 只在当前值等于 `expect` 时把值改成 `update`，成功返回 `true`，失败返回 `false`，比较和写入不可分割。`incrementAndGet()` 由「读取旧值、计算新值、CAS、失败重试」的循环组成，对应 C++ 的 `fetch_add(1)`。

高竞争下大量线程对同一个变量做 CAS，只有一个成功，其余空转重试。`LongAdder`（JDK 8 引入）为此把计数拆成一个 `base` 和多个 `Cell`，没有竞争时只更新 `base`，出现竞争后线程按哈希分散到不同的 `Cell` 上各自累加，`sum()` 时再相加。代价是 `sum()` 不是某一时刻的精确快照，所以统计请求量、打点计数这类写多读少的场景用 `LongAdder`，需要读到精确值或需要 CAS 语义时仍然用 `AtomicLong`。

`ReentrantLock` 与 `synchronized` 内存语义相同，都可重入，多出的能力是：`lockInterruptibly()` 可以被中断，`tryLock(timeout, unit)` 可以限时等待，构造时传入 `true` 得到公平锁，`newCondition()` 可以创建多个条件队列；代价是必须手写 `unlock()` 并放进 `finally`。默认用 `synchronized`，它由 JVM 负责释放；需要上述能力时才换 `ReentrantLock`。

| 类 | 解决的问题 | 注意点 |
| --- | --- | --- |
| `ConcurrentHashMap` | 并发读写哈希表，读不加锁，JDK 8 起用 CAS 和 `synchronized` 锁住桶的头节点 | 不允许 null 键值；`size()` 是估计值 |
| `CopyOnWriteArrayList` | 读多写少的列表，写时复制底层数组，读不加锁 | 写入代价高；迭代器是快照 |
| `BlockingQueue` | 生产者与消费者交接任务，`put` / `take` 在队列满或空时阻塞 | `ArrayBlockingQueue` 有界，`LinkedBlockingQueue` 默认近似无界 |
| `CountDownLatch`、`CyclicBarrier`、`Semaphore` | 分别用于等待一组操作完成、让一组线程互相等待、限制并发访问的线程数 | `CountDownLatch` 不可重用 |
| `CompletableFuture` | 异步任务的编排、组合与异常处理 | 回调不保证在主线程执行，需要时指定线程池 |

`ThreadPoolExecutor` 提交任务时的顺序是 core、队列、max、拒绝策略：线程数少于 `corePoolSize` 就新建线程，否则入队，队列满了才继续新建线程直到 `maximumPoolSize`，再满就执行拒绝策略。`Executors.newFixedThreadPool` 用无界的 `LinkedBlockingQueue`，队列永远不会满，任务只会一直积压。

## 7. Android 线程模型：子线程工作，主线程刷新界面

Android 规定界面只能在主线程（UI 线程）更新，它负责 `Activity` 的生命周期回调、输入事件和绘制，一条消息耗时长就会掉帧甚至 ANR。耗时任务放到子线程，结果通过 `Handler` 投递回主线程，再由主线程修改控件。

界面控件不是线程安全的，这是 View 系统的设计选择。View 的内部状态（尺寸、位置、子节点列表、绘制缓存）相互关联，一次更新往往要连续修改多处；允许多线程访问，就要在每个方法上加锁，布局和绘制的调用链上到处是锁竞争。Android 选了只允许一个线程访问，View 系统内部因此没有任何同步代码，改由运行时检查兜底：`ViewRootImpl.checkThread()` 发现当前线程不是创建 View 层级的线程时，抛出 `CalledFromWrongThreadException`。检查只在操作走到 `ViewRootImpl` 时触发，而 `ViewRootImpl` 要到 `Activity` 的视图被添加到窗口时才创建，所以 `onCreate()` 里在子线程修改控件常常不会报错。这不是允许，只是没有被检查到。

```java
public class ProfileActivity extends Activity {
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Handler uiHandler = new Handler(Looper.getMainLooper());   // 绑定主线程的 Looper
    private TextView nameView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_profile);
        nameView = findViewById(R.id.name);
        worker.execute(() -> {                        // 子线程：只做耗时工作
            String name = loadProfile();              // 网络请求或数据库查询
            uiHandler.post(() -> showName(name));     // 主线程：只更新界面
        });
    }

    private String loadProfile() { return null; }     // 实际实现是网络请求或数据库查询

    private void showName(String name) {
        if (isFinishing() || isDestroyed()) return;   // Activity 已销毁就不再碰控件
        nameView.setText(name);
    }
}
```

{% mermaid %}
sequenceDiagram
    participant W as 工作线程
    participant Q as 主线程 MessageQueue
    participant M as 主线程 Looper
    participant V as 界面控件
    W->>W: 调用 loadProfile，得到结果 name
    W->>Q: handler.post，入队一个更新界面的 Runnable
    Note over W,Q: enqueueMessage 持锁入队，post 之前的写入对主线程可见
    Q->>M: next 取出消息，持锁
    M->>V: 在主线程调用 setText
    V-->>M: 标记重绘，后续在主线程完成布局与绘制
{% endmermaid %}

这段代码没有显式的锁，可见性却有保证：`Handler.post()` 最终进入 `MessageQueue.enqueueMessage()`，它和取消息的 `next()` 都在 `synchronized (this)` 里操作队列，主线程取到消息时，`post()` 之前写的数据已经可见。`View.post()`、`Activity.runOnUiThread()` 和 Kotlin 协程的 `Dispatchers.Main` 都建立在同一个机制上。消息循环的细节见 [Handler 与 Looper 原理](/android/handler-looper/)；Qt 的 QWidget 同样只能在 GUI 线程访问，见 [Qt 线程亲和性与 moveToThread](/qt/qt-thread-affinity/)。

## 8. 常见错误与排查

| 错误写法 | 后果与原因 | 正确做法 |
| --- | --- | --- |
| 用普通 `boolean` 做停止标志 | JIT 把读取提到循环外，线程停不下来 | 声明为 `volatile`，或用 `Thread.interrupt()` |
| 在持有锁时调用外部回调 | 回调里再获取其他锁会死锁，回调耗时会拖住所有等锁的线程 | 锁内只复制数据，解锁后再调用回调 |
| 锁对象选择不当 | `String` 常量、`Integer.valueOf` 返回的缓存对象会与无关代码共用一把锁；`this` 或 `getClass()` 外部也能持有；会被重新赋值的字段让两个线程锁到不同的对象 | 私有的 `final Object lock = new Object()` |
| 用 `volatile` 修饰数组或集合 | 只保证引用可见，元素的变化没有保证 | `AtomicIntegerArray`、并发容器，或加锁 |
| 对 `volatile int` 做 `++` | 丢失更新 | `AtomicInteger`、`LongAdder`，或加锁 |
| `if (cond) wait();` | 虚假唤醒，或条件被其他线程改掉后仍然继续执行 | `while (!cond) wait();` |
| 线程池里的 `ThreadLocal` 不清理 | value 被 `ThreadLocalMap` 的 `Entry` 强引用，线程长期存活时一直泄漏，下一个任务还会读到残留的值 | `finally` 中调用 `remove()` |

排查并发问题时先看线程处于什么状态。`jstack <pid>` 打印每个线程的状态、调用栈和它正在等待或持有的锁，`jcmd <pid> Thread.print -l` 的输出相同，`-l` 还会列出 `ReentrantLock` 这类同步器的持有者。`BLOCKED` 表示在等待进入 `synchronized` 方法或代码块，堆栈里出现 `waiting to lock <0x...> which is held by "线程名"`；`WAITING` 表示调用了不带超时的 `wait()`、`join()` 或 `LockSupport.park()`。多执行几次对比，一直停在同一位置的线程就是可疑对象；检测到死锁时，`jstack` 会在末尾打印 `Found one Java-level deadlock`。

| 现象 | 常见原因 | 验证手段 |
| --- | --- | --- |
| 工作线程不退出，CPU 占用高 | 停止标志不是 volatile | 多次 `jstack`，线程一直 `RUNNABLE` 且栈顶停在同一段循环 |
| 多个线程长期不动 | 死锁 | `jstack` 末尾的死锁报告；Android 上查看 ANR 目录导出的线程栈 |
| 接口耗时持续上升，最终 OOM | 线程池队列无界积压 | 线程数始终等于 `corePoolSize`，`getQueue().size()` 持续增长 |
| 后台回调偶现崩溃，栈顶是 `ViewRootImpl.checkThread` | 回调在工作线程里直接操作了控件 | 日志中的 `CalledFromWrongThreadException`；Android Studio Debugger 的 Threads 视图 |

Android 上可以用 `adb shell kill -3 <pid>` 让进程把所有线程的调用栈写到 `/data/anr/` 目录。ThreadSanitizer 只覆盖 native 代码（NDK 编译时加 `-fsanitize=thread`），Java 层的可见性问题只能靠代码审查和 `jcstress` 这类压力测试，它让两个线程反复交错执行同一段代码，统计每种输出出现的次数。

## 9. 学习路径与难点

学习分四步：用 `jcstress` 跑第 1 节的示例，弄懂 happens-before 的几条规则；把 `synchronized` 的三种用法和 `wait` / `notify` 写熟，手工实现一个有界阻塞队列，再对照 `ArrayBlockingQueue` 的源码；学 `java.util.concurrent`，重点是 `AtomicInteger` 的 CAS 循环、`ReentrantLock` 与 AQS 的等待队列、`ThreadPoolExecutor` 的参数；再回到 Android，用 `Handler` 写一次「子线程请求、主线程显示」，并故意在子线程里修改控件，观察 `CalledFromWrongThreadException` 在什么时机出现。

难点集中在五处：

- happens-before 是可见性关系，不是时间顺序。
- `volatile` 只保证它修饰的那个变量，数组、集合、对象字段的内部元素要另外处理。
- `final` 的保证以构造过程中 `this` 不逸出为前提，也不覆盖 `final` 字段指向的可变对象。
- 「子线程不能更新界面」是框架的运行时检查，没有抛异常不代表安全。
- Java 的 `volatile` 与 C++ 的 `volatile` 只是同名，C++ 中对应的是 `std::atomic`。

### 下一步读什么

[Java 与 ART 的内存管理与 GC](/android/java-memory-gc/) 是本系列的前一篇，[shared_ptr 原理与线程安全陷阱](/cpp/cpp-shared-ptr/) 讲的是 C++ 一侧的原子引用计数。

### 参考资料

- [JLS Chapter 17：Threads and Locks（Java SE 17）](https://docs.oracle.com/javase/specs/jls/se17/html/jls-17.html)，§17.4 是内存模型，§17.5 是 final 字段语义
- [JEP 193：Variable Handles](https://openjdk.org/jeps/193)、[JEP 374：Disable and Deprecate Biased Locking](https://openjdk.org/jeps/374)
- [cppreference：std::memory_order](https://en.cppreference.com/w/cpp/atomic/memory_order)
- [jcstress](https://github.com/openjdk/jcstress)：OpenJDK 的并发压力测试工具
- Android 官方文档：`Handler`、`Looper`、[ThreadSanitizer](https://developer.android.com/ndk/guides/tsan)
- Brian Goetz 等《Java 并发编程实战》（Java Concurrency in Practice）第 16 章
- Anthony Williams《C++ Concurrency in Action》第 5 章
- 周志明《深入理解 Java 虚拟机（第 3 版）》第 12、13 章
