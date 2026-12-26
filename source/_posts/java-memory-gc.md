---
title: Java 与 ART 的内存管理与 GC
categories: Android
cover: /img/covers/java-memory-gc.svg
tags:
  - Java
  - 内存管理
  - 面试
series: 从 C++ 视角理解 Java
interview: true
difficulty: 3
original: true
abbrlink: 72314
date: 2026-12-26 12:30:00
---

写过 C++ 的人初学 Java，最容易带过来两个假设：引用就代表对象本身；内存不用管，运行时会处理。前者让人看不懂 `WeakReference` 和 JNI 引用，后者让人把文件描述符、socket 和 native 内存也交给 GC，等到泄漏和 `Too many open files` 出现才发现问题。这篇文章按「资源由谁释放、对象如何被判定为可回收、JVM 与 ART 各自怎么回收、JNI 边界怎么守、泄漏怎么排查」的顺序展开，每个环节都与 RAII、`shared_ptr` 对照。读完后你应该能解释一个对象为什么还没被回收，写出不泄漏的 JNI 代码，并用 Android Studio Memory Profiler、`dumpsys meminfo`、MAT 和 Perfetto 定位一次内存问题。前置知识是 C++ 的 RAII 与智能指针、Java 的基本语法。

## 1. 对象的一生：从创建到回收

一个对象从 `new` 出来到被回收只经过两个判断：分配时有没有空间，回收时从 GC Roots 出发能不能走到它。JVM 和 ART 的差别都在这两个判断的实现上，主线相同。

{% mermaid %}
flowchart TD
    A["new：线程在自己的 TLAB 中分配"] --> B{"Eden 区放得下吗？"}
    B -- 放得下 --> C["返回引用，对象进入使用期"]
    B -- 放不下 --> D["触发 Minor GC"]
    C --> D
    D --> E["暂停线程，从 GC Roots 出发做可达性分析"]
    E --> F{"沿强引用可达吗？"}
    F -- 可达 --> G["存活：复制到 Survivor 或晋升老年代，年龄加 1"]
    G --> C
    F -- 不可达 --> H{"还有软、弱或虚引用指向它吗？"}
    H -- 没有 --> I["回收：空间被整体清空或被复制覆盖"]
    H -- 有 --> J["按引用类型清除引用，并入队 ReferenceQueue"]
    I --> K["下次分配复用这块空间"]
    J --> K
{% endmermaid %}

线程在自己的 TLAB（Thread Local Allocation Buffer）里分配，只需要移动一个指针。Eden 放不下时触发新生代回收：暂停所有应用线程扫描根集，存活的对象复制到 Survivor 区或晋升老年代，不可达的对象不用逐个释放，它占的空间随整块区域的清空或复制而被覆盖。

## 2. 三种资源管理方式的对照

三种方式的差别在于谁决定释放时机：RAII 由作用域决定，`shared_ptr` 由最后一个持有者决定，GC 由运行时按可达性决定。前两种可以顺带释放任何资源，GC 只管理内存。

| 维度 | C++ RAII（独占所有权） | C++ `shared_ptr`（共享所有权） | Java / ART 的 GC（可达性） |
| --- | --- | --- | --- |
| 释放时机 | 确定：离开作用域时析构，顺序与构造相反 | 确定：最后一个强引用消失时析构 | 不确定：不可达之后，在某次 GC 中回收 |
| 循环引用 | 所有权是树状，回指父节点用裸指针 | 回收不了，需要 `weak_ptr` 打破 | 不可达的环整体回收 |
| 能管理的资源 | 任意资源：内存、文件描述符、锁、socket | 对象的生命周期，自定义删除器可释放其他资源 | 只有 Java 堆里的内存 |
| 开销 | 几乎没有 | 拷贝和析构时的原子计数 | 分配只是移动指针，成本集中在 GC |
| 典型故障 | 析构顺序设计错误 | 环导致泄漏 | 「无用但可达」的泄漏；非内存资源延迟释放 |

最该记住的是「能管理的资源」这一行。GC 的依据只有对象图：它知道一个 Java 对象是否可达，不知道这个对象背后打开了一个文件描述符、占着一块 `malloc` 出来的内存，还是持有一个 socket。这些资源不计入 Java 堆，GC 也不会因为它们紧张而回收对象（Android 8.0 起的 `NativeAllocationRegistry` 是一个例外，见第 5 节）。所以非内存资源必须显式释放，`try-with-resources` 就是作用域绑定的析构：无论正常返回还是抛异常，离开代码块都会按声明的逆序调用 `close()`。

```java
try (FileInputStream in = new FileInputStream("config.ini");
     BufferedReader reader = new BufferedReader(new InputStreamReader(in))) {
    return reader.readLine();   // 离开代码块时先关闭 reader，再关闭 in
}
```

把释放推迟到 GC 的做法是覆盖 `finalize()`，这条路已被官方否定：JDK 9 起 `finalize()` 标记为 `@Deprecated`，JDK 18 的 JEP 421 把它标记为待移除，因为执行时机取决于 GC 什么时候发生，甚至进程退出也不执行。没有明确生命周期的对象，比如包装了一块 native 内存的类，可以用 JDK 9 加入的 `java.lang.ref.Cleaner`：`Cleaner.create().register(obj, runnable)` 登记一个清理任务，对象被回收后 runnable 在独立线程里执行。注意 runnable 不能捕获 obj 本身，否则对象永远不会被回收。`Cleaner` 只是兜底，能 `close()` 的地方仍然要 `close()`。

## 3. 对象如何被判定为可回收

对象只有在从 GC Roots 出发不可达时才可能被回收。这里的「可达」沿强引用计算；软引用和弱引用在各自条件下会被清除，清除之后对象才真正不可达。

GC Roots 是不需要经过其他对象就能直接触达的引用，主要包括：

- 每个线程栈帧里局部变量表和操作数栈中的引用，即正在执行的方法正在使用的对象；
- 类的静态字段，以及运行时常量池里的常量引用；
- JNI 的局部引用表和全局引用表中的表项，见第 6 节；
- 运行时内部持有的引用，例如系统类加载器、基本类型的 `Class` 对象；
- 正被线程持有锁（monitor）的对象。

从这些根出发遍历对象图，走不到的就是垃圾。环不是问题：两个对象互相引用但都不连着根，会一起被回收。所以 Java 不需要 `weak_ptr` 来打破环，`WeakReference` 的用途是避免延长生命周期。

| 引用类型 | 语义 | 何时被清除 | 典型用途 | C++ 对照 |
| --- | --- | --- | --- | --- |
| 强引用 | `Object o = new Object()` | 强可达期间永不回收 | 默认写法 | `shared_ptr` 的强引用 |
| `SoftReference<T>` | 内存不足时才放弃 | 抛出 `OutOfMemoryError` 之前保证清除；平时是否清除取决于运行时 | 内存敏感的缓存 | 无直接对应 |
| `WeakReference<T>` | 不阻止回收 | 下一次 GC 发现对象只被弱引用关联时，清除并入队 | `WeakHashMap` 的键、LeakCanary 的监测点 | `weak_ptr` |
| `PhantomReference<T>` | 不阻止回收，`get()` 永远返回 `null` | GC 确定对象只被虚引用关联时，把虚引用入队 | `Cleaner` 的实现基础 | 无直接对应 |

后三种引用都继承 `Reference<T>`，构造时可以传入 `ReferenceQueue`。引用被清除后，引用对象本身进入队列，清理线程取到它就知道关联的对象已经被回收，`Cleaner` 就是用「虚引用加队列」实现的。弱引用最常见的误用是 `WeakHashMap` 的值强引用了键：这个 Map 靠「键的弱引用被清除」移除条目，值持有键的强引用，条目就永远不会被移除。

## 4. JVM 的堆布局与收集器

HotSpot 的经典布局把堆分成新生代（Eden 加两个 Survivor 区）和老年代，依据是「大多数对象存活时间很短」：新生代用复制算法频繁回收，熬过多次回收的对象进入老年代，用标记清除或标记整理低频回收。

三种基础算法的取舍决定了收集器的形态：标记-清除不移动对象，但会留下碎片；复制把存活对象搬到另一块空间，没有碎片、分配快，但要预留空间；标记-整理把存活对象移到一端，不产生碎片也不浪费空间，但停顿更长。新生代存活对象少，适合复制；老年代存活对象多，适合标记-清除（CMS）或标记-整理（Serial Old、Parallel Old）。

新生代默认按 Eden : Survivor : Survivor = 8 : 1 : 1 划分（`-XX:SurvivorRatio=8` 是 Eden 与单个 Survivor 的比值）。对象先在 Eden 分配，Eden 放不下时触发 Minor GC，存活对象在两个 Survivor 区之间来回复制，每熬过一次年龄加 1，默认到 15 晋入老年代。以 Serial、Parallel、CMS 这类经典分代收集器为例，两类回收的触发条件如下。

| 回收类型 | 触发条件 | 范围 |
| --- | --- | --- |
| Minor GC | Eden 区放不下新对象 | 新生代 |
| Full GC | 老年代放不下要晋升的对象，或空间分配担保失败 | 整个堆和方法区 |
| Full GC | 元空间不足（JDK 8 之前是永久代），通常是加载的类过多 | 整个堆和方法区 |
| Full GC | 调用 `System.gc()`，HotSpot 默认照做，`-XX:+DisableExplicitGC` 可关闭 | 整个堆和方法区 |
| Full GC | CMS 并发回收期间老年代被写满（concurrent mode failure） | 整个堆 |

G1 从 JDK 9 起是 HotSpot 的默认收集器（JEP 248）。它把堆切成大小相等的 Region（1 MB 到 32 MB），年轻代和老年代都是 Region 的逻辑集合。并发标记阶段统计每个 Region 的存活对象比例，回收时优先复制垃圾最多的 Region，这是「Garbage First」名字的来源；它以 `-XX:MaxGCPauseMillis` 设定停顿目标（默认 200 ms），靠调整每轮参与回收的 Region 数量逼近目标。疏散时目标空间不够会退化为 Full GC，JDK 10 起（JEP 307）这次 Full GC 是多线程并行的。

ZGC 把标记、对象搬迁和引用修正全部做成与应用并发（JDK 11 实验，JEP 333；JDK 15 正式，JEP 377；JDK 21 起有分代模式，JEP 439）。它在指针高位做标记，应用线程每次从堆里加载引用都经过读屏障，发现引用还指向没修正的旧地址就改写成新地址。停顿只剩根集扫描这类不随堆大小增长的工作，JEP 333 设定的目标是停顿不超过 10 ms。

## 5. ART 与 JVM 的差别

ART 是 Android 5.0 起取代 Dalvik 的运行时，面向内存小、对掉帧敏感的设备。Android 8.0 起默认收集器是并发复制（Concurrent Copying，CC）：对象会被移动，应用线程靠读屏障跟到新地址，停顿时间不随堆大小增长。

| Android 版本 | 默认方案 | 要点 |
| --- | --- | --- |
| 5.0 至 7.x | CMS（并发标记清除） | 很少压缩，只在应用进入后台后暂停线程做压缩；分配走 RosAlloc 空闲链表 |
| 8.0 至 9 | CC（并发复制） | 堆按 Region 划分，RegionTLAB 碰撞指针分配；复制与应用线程并发，靠读屏障修正引用；只有一次很短的暂停，时长与堆大小无关 |
| 10 及以上 | 分代 CC | 在 CC 上增加年轻代，优先回收存活时间短的对象，推迟全堆回收 |

OEM 可以在构建时切换方案（`ART_USE_READ_BARRIER`），不同机型的默认收集器不保证一致。

{% mermaid %}
sequenceDiagram
    participant App as 应用线程
    participant GC as GC 线程
    Note over App,GC: 短暂 STW：挂起应用线程，扫描线程栈和 JNI 引用表得到根集，翻转空间
    GC->>GC: 并发复制：把存活对象搬到 to-space，在旧对象里留下转发地址
    App->>App: 恢复运行，继续分配和读写引用
    App->>GC: 读到指向 from-space 的引用，读屏障返回新地址
    Note over App,GC: 复制完成，from-space 整块回收
{% endmermaid %}

GC 开始时短暂暂停所有线程，扫描线程栈和 JNI 引用表得到根集，翻转 from-space 与 to-space 的角色后恢复运行。复制线程随后把存活对象搬到 to-space，并在旧对象里留下转发地址；这期间应用线程读到的引用可能还指向旧副本，读屏障拦截每次从堆中读取引用的操作，发现是已搬走的对象就返回新地址。对象会被搬走，对 native 代码有一个直接后果：`jobject` 不是对象地址，而是指向引用表某个槽位的间接句柄，GC 移动对象时更新表里的内容，自己缓存的「对象地址」在一次 GC 之后就会失效。

Android 8.0 前后的变化有四处：收集器从 CMS 换成 CC；分配器从空闲链表换成 RegionTLAB；Bitmap 的像素数据从 Java 堆移到 native 堆，ART 用 `NativeAllocationRegistry` 把这笔 native 内存与 Java 对象关联，对象回收时释放它，native 分配总量过大时也会触发 GC；JNI 局部引用不再有数量上限，见下一节。

再并发的收集器也有 STW（Stop-The-World）阶段。暂停期间主线程和 RenderThread 都不能运行，暂停一旦跨过帧截止时间（60 Hz 下约 16.7 ms）就掉一帧；并发阶段还会与应用线程争抢 CPU。能做的是减少分配：不在 `onDraw`、`onDrawFrame` 和消息回调里创建临时对象，用 `Message.obtain()` 这类对象池，给 `StringBuilder` 预设容量。

## 6. JNI 引用：GC 与 native 代码的边界

JNI 引用是 GC 根的一部分：native 代码持有的引用让对象保持存活，引用本身占用引用表的槽位。规则只有两条：全局引用必须手动删除，局部引用在循环里要及时清理。

| JNI 引用类型 | 创建与释放 | 生命周期 | 是否阻止回收 | C++ 对照 |
| --- | --- | --- | --- | --- |
| 局部引用 `jobject` | 由 JNI 函数返回或参数传入；`DeleteLocalRef` 或方法返回时自动释放 | 当前 native 方法调用期间 | 是 | 函数内的局部 `shared_ptr` |
| 全局引用 `jobject` | `NewGlobalRef` / `DeleteGlobalRef` | 直到显式删除 | 是 | `shared_ptr<T>`，每创建一次相当于多持有一个强引用 |
| 弱全局引用 `jweak` | `NewWeakGlobalRef` / `DeleteWeakGlobalRef` | 直到显式删除 | 否，对象随时可能被回收 | `weak_ptr<T>`，`NewLocalRef` 相当于 `lock()` |

局部引用的来源比直觉多：传给 native 方法的每个参数，以及 `FindClass`、`GetObjectArrayElement`、`NewStringUTF` 这类返回对象的 JNI 函数都会创建一个，`jmethodID` 和 `jfieldID` 则不是引用。Android NDK 文档的说法是，实现只需要为 16 个局部引用预留槽位，需要更多时要调用 `EnsureLocalCapacity` 或 `PushLocalFrame`。Android 8.0 之前局部引用的数量上限由版本决定，超出时进程被直接中止，Android 7.x 及更早版本上的日志是 `JNI ERROR (app bug): local reference table overflow (max=512)`，这不是可以捕获的 Java 异常；Android 8.0 起不再有数量上限。但局部引用会让对象一直存活到方法返回，遍历几万个元素的循环如果不在每轮释放，这些对象都被引用表钉住，堆只能一直涨。通过 `AttachCurrentThread` 附着的线程在 `DetachCurrentThread` 之前不会自动释放任何局部引用。

| 函数 | 参数与返回值 | 用途 |
| --- | --- | --- |
| `EnsureLocalCapacity` | 参数 `capacity`；成功返回 `JNI_OK`，失败返回负数并挂起 `OutOfMemoryError` | 保证还能再创建 `capacity` 个局部引用 |
| `PushLocalFrame` | 参数 `capacity`，返回值同上 | 新建一个至少容纳 `capacity` 个局部引用的帧 |
| `PopLocalFrame` | 参数 `result`，返回它在上一帧中的局部引用，传入 `nullptr` 则返回 `nullptr` | 弹出当前帧，帧内局部引用一并释放 |
| `NewLocalRef` | 参数可以是弱全局引用；对象已被回收时返回 `nullptr` | 把弱引用提升为强引用 |

正确的写法如下：先用 `EnsureLocalCapacity` 预留容量，循环里每用完一个引用就删掉它。错误写法只是去掉了 `DeleteLocalRef` 调用，后果就是上面说的进程中止或堆持续上涨。一轮里要创建很多引用时，改为每轮开始时 `PushLocalFrame(16)`、结束时 `PopLocalFrame(nullptr)`，帧内的引用随之全部释放，不用逐个删除。

```cpp
#include <jni.h>

extern "C" JNIEXPORT jint JNICALL
Java_com_example_Native_sumIds(JNIEnv* env, jobject, jobjectArray items) {
    jsize n = env->GetArrayLength(items);
    // 预留 16 个局部引用；失败时已挂起 OutOfMemoryError，应尽快返回
    if (env->EnsureLocalCapacity(16) != JNI_OK) {
        return -1;
    }
    jclass cls = env->FindClass("com/example/Item");         // 局部引用
    jmethodID getId = env->GetMethodID(cls, "getId", "()I"); // jmethodID 不是引用
    jint sum = 0;
    for (jsize i = 0; i < n; ++i) {
        jobject item = env->GetObjectArrayElement(items, i); // 每轮新增一个局部引用
        sum += env->CallIntMethod(item, getId);
        env->DeleteLocalRef(item);                           // 当轮释放，不等到方法返回
        if (env->ExceptionCheck()) return -1;                // getId() 抛出异常时立即返回，异常交给 Java 层
    }
    env->DeleteLocalRef(cls);
    return sum;
}
```

全局引用和弱全局引用的用法如下。弱引用在使用前必须用 `NewLocalRef` 提升为强引用：对象已被回收时它返回 `nullptr`，否则返回一个局部引用，之后的使用不再有竞态，和 `weak_ptr` 要先 `lock()` 是同一个道理。`IsSameObject(weak, nullptr)` 可以判活，但判活和使用之间可能发生 GC，先提升再使用才没有这个窗口。

```cpp
static jobject g_listener;    // 全局引用：不调用 DeleteGlobalRef，对象就永远不会被回收
static jweak g_weakListener;  // 弱全局引用：不阻止回收

extern "C" JNIEXPORT void JNICALL
Java_com_example_Native_setListener(JNIEnv* env, jclass, jobject listener) {
    if (g_listener != nullptr) env->DeleteGlobalRef(g_listener);  // 重复设置前先释放旧的
    g_listener = env->NewGlobalRef(listener);
    g_weakListener = env->NewWeakGlobalRef(listener);
}
```

## 7. 内存泄漏：典型场景、LeakCanary 与排查工具

Java 的泄漏和 C++ 的定义正好相反。C++ 的泄漏是内存块已分配，却没有任何可达的指针指向它，也就是「不可达但没有释放」，LeakSanitizer 报告的就是这种情况。Java 的泄漏是对象已经没用，却仍被某条从 GC Roots 出发可达的引用链持有，也就是「无用但可达」，GC 眼里它还活着，所以 Java 的泄漏工具只能回答「谁在持有」，该不该持有要由人判断。

| 场景与现象 | 原因 | 验证手段 | 修复 |
| --- | --- | --- | --- |
| 多次旋转屏幕后 Activities 的数量只增不减 | 非静态内部类 Handler 隐式持有 Activity，延迟消息留在主线程的 `MessageQueue` 里 | `dumpsys meminfo` 的 Objects 一栏；LeakCanary 的泄漏链 | 静态内部类加 `WeakReference`；`onDestroy` 里调用 `removeCallbacksAndMessages(null)` |
| GC 之后 Java 堆仍不回落 | 静态字段或 static 集合持有 Activity、View、Context | Memory Profiler 抓取堆转储，在 MAT 里执行 Path to GC Roots | 改用 `applicationContext`；有界缓存（如 `LruCache`）；`onDestroy` 里清空字段 |
| 注册后忘记取消 | 系统服务或单例事件总线持有监听器、`BroadcastReceiver`、`ContentObserver`，后者持有 Activity | 同上，引用链指向注册方 | 在 `onStop` 或 `onDestroy` 里成对反注册 |
| 长时间运行后出现 `Too many open files` | 流、cursor、socket 只靠 `finalize()` 关闭 | 多次执行 `adb shell ls /proc/<pid>/fd` 统计条目数是否持续增长；StrictMode 的 `detectLeakedClosableObjects` | `try-with-resources`，Kotlin 用 `use` |
| JNI 处理大数组后进程中止，日志含 `local reference table overflow` | 循环内创建的局部引用没有释放 | 开启 CheckJNI（`adb shell setprop debug.checkjni 1`）复现 | `DeleteLocalRef`，或 `PushLocalFrame` / `PopLocalFrame` |

Handler 这一条能跨过 `onDestroy`，是因为消息在到达时间之前一直被 `MessageQueue` 持有，消息队列的细节见 [Handler 与 Looper 原理](/android/handler-looper/)。

LeakCanary 把第 3 节的弱引用机制用在生命周期上。它通过生命周期回调监听 Activity、Fragment、Fragment 的 View 和 ViewModel，对象销毁后交给 `ObjectWatcher`，后者为每个对象创建一个带 `ReferenceQueue` 的弱引用。等待一段时间（文档给出的默认值是 5 秒）并触发一次 GC 之后，弱引用还没有被清除，这个对象就被判定为「已销毁但仍被持有」（retained）。保留对象的数量达到阈值时，LeakCanary 把 Java 堆转储成 `.hprof` 文件，再用自带的 Shark 解析堆转储，找到这些对象，算出阻止它们被回收的引用链，也就是泄漏报告里的 leak trace。

排查工具按成本从低到高排列，每个工具回答的问题不同。

| 工具 | 回答什么问题 |
| --- | --- |
| `adb shell dumpsys meminfo <包名>` | 进程内存按类别的分布（Java Heap、Native Heap 等），以及 Activities、Views 等对象的数量 |
| Android Studio Memory Profiler | 内存曲线何时异常上涨，手动 GC 后是否回落，哪些类的实例数异常多，对象由哪条调用栈分配 |
| MAT | 堆转储里谁持有泄漏对象，最短引用链是什么（Path to GC Roots，可排除弱引用和软引用） |
| LeakCanary | 哪些已销毁的对象仍然可达，引用链是什么 |
| Perfetto 的 heapprofd | native 内存由哪些调用栈分配（Android 10 起） |

顺序上，先用 `dumpsys meminfo` 判断有没有泄漏、泄漏在 Java 堆还是 native 侧；再用 Memory Profiler 看曲线，手动触发一次 GC 后曲线回落，说明只是分配过多，不回落才可能是泄漏，这时抓取堆转储，用 Profiler 或 MAT 查看引用链；Java 堆里找不到原因而 Native Heap 持续上涨时，转向 heapprofd。

## 8. 学习路径与难点

学习分四步。第一步建立概念：分清「引用」和「对象」，理解可达性，写几个小程序观察 `WeakReference` 什么时候被清除，例如把强引用置为 `null`，调用 `System.gc()`，再轮询 `ReferenceQueue`。第二步养成资源管理习惯：所有 `Closeable` 都用 `try-with-resources`，注册和反注册成对出现在 `onStart` 与 `onStop` 或 `onDestroy` 里。第三步理解分代和收集器的思路，能讲清 Minor GC 和 Full GC 的触发条件，不背调优参数。第四步学 JNI 引用和排查工具，在项目里接入 LeakCanary，再故意写一个泄漏的 Activity 把它抓出来。

难点集中在五处：

- 不可达不等于已回收。把引用置为 `null` 只是去掉了这条引用，对象要等下一次 GC 才回收；`System.gc()` 按 JVM 规范只是一个建议。
- 三种非强引用的清除时机不同，还与运行时实现有关。软引用是否清除取决于当时的内存压力和运行时策略，ART 与 HotSpot 的策略并不保证一致，业务逻辑不要依赖「软引用指向的对象一定还在」。
- `WeakReference` 不是 `weak_ptr`。`weak_ptr` 主要用来打破 `shared_ptr` 的环，Java 的环不需要打破；`WeakReference` 用在想引用一个对象、又不想让它多活一段时间的场合。
- 移动式 GC 下 `jobject` 不是对象地址，把 `jobject` 当裸指针用或缓存「对象地址」，一次 GC 之后就是错误。
- 堆转储给出的引用链需要人来判断：缓存持有的对象不是泄漏，已销毁的 Activity 被持有才是。

面试追问的答案都在正文里：Java 没有析构函数，非内存资源靠 `try-with-resources` 和 `Cleaner`；对象在不可达之后的某次 GC 中回收，时机不确定；Minor GC 由 Eden 区放不下触发，Full GC 由老年代或元空间不足、`System.gc()`、CMS 的 concurrent mode failure 触发。至于「对象一定在堆上吗」，规范要求从堆分配，但 HotSpot 的 C2 可以通过逃逸分析和标量替换让不逃逸的对象根本不分配。

## 9. 参考资料

下一步读什么：[synchronized、volatile 与 Java 内存模型](/android/java-concurrency-jmm/) 是本系列的下一篇，[shared_ptr 原理与线程安全陷阱](/cpp/cpp-shared-ptr/) 是第 2 节对照的 C++ 一侧，复习顺序可以参考 [C++ 工程师知识地图与学习路径](/notes/knowledge-map/)。

- [JVMS §2.5 Run-Time Data Areas（Java SE 17）](https://docs.oracle.com/javase/specs/jvms/se17/html/jvms-2.html#jvms-2.5)
- [JEP 421](https://openjdk.org/jeps/421)（弃用 finalization）、[JEP 248](https://openjdk.org/jeps/248)（G1 成为默认）、[JEP 307](https://openjdk.org/jeps/307)（G1 并行 Full GC）、[JEP 333](https://openjdk.org/jeps/333)（ZGC）、[JEP 439](https://openjdk.org/jeps/439)（分代 ZGC）
- [Android 官方：Manage your app's memory](https://developer.android.com/topic/performance/memory)、[Memory Profiler](https://developer.android.com/studio/profile/memory-profiler)、[Manage bitmap memory](https://developer.android.com/topic/performance/graphics/manage-memory)
- [Android NDK：JNI tips](https://developer.android.com/ndk/guides/jni-tips)
- [AOSP：调试 ART 垃圾回收](https://source.android.com/docs/core/runtime/gc-debug)
- [Perfetto：Native heap profiling](https://perfetto.dev/docs/data-sources/heapprofd)
- 周志明《深入理解 Java 虚拟机（第 3 版）》第 2、3 章
- [LeakCanary](https://square.github.io/leakcanary/)、[Eclipse Memory Analyzer](https://eclipse.dev/mat/)
