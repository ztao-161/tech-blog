---
title: 对象谁来释放：从 RAII、shared_ptr 到 JVM 与 ART 的内存与 GC
categories: Android
cover: /img/covers/java-memory-gc.svg
tags:
  - Java
  - JVM
  - GC
  - 内存管理
  - 面试
series: 从 C++ 视角理解 Java
interview: true
difficulty: 3
original: true
abbrlink: 72314
date: 2026-12-26 12:30:00
---

> **一句话结论**：C++ 在确定的时刻由作用域和所有权释放对象；Java（JVM / ART）按**可达性**在不确定的时刻回收不可达对象。所以 GC 只管内存，文件、连接等非内存资源仍要用 `try-with-resources`——它就是 Java 版的 RAII。

## 1. 两种释放哲学：确定性析构 vs 可达性回收

C++ 的析构发生在确定的时刻：栈对象离开作用域时（如 `std::ifstream` 出了右花括号就关闭文件）、`shared_ptr` 托管的最后一个强引用消失时。Java 没有析构函数，对象失去引用后只是“可被回收”，真正回收要等到之后某次 GC。`finalize()` 的执行时机不确定（JDK 9 起弃用，JDK 18 的 JEP 421 将其标记为待移除），不能当析构函数用。

| 维度 | C++ | Java（JVM / ART） |
| --- | --- | --- |
| 释放时机 | 确定：离开作用域 / 引用计数归零 | 不确定：不可达之后、某次 GC 之中 |
| 谁来释放 | 代码本身（析构函数） | 运行时（GC） |
| 释放的触发 | 作用域结束、所有权转移 | 分配压力、堆占用达到阈值 |
| 非内存资源 | 析构函数关闭（RAII） | `try-with-resources` / `Cleaner` |
| 回收时机承诺 | 有 | 无：`System.gc()` 按规范只是“建议” |

```java
// Java 版 RAII：无论正常返回还是抛异常，离开代码块都会调用 close()，顺序与声明相反
try (FileInputStream in = new FileInputStream("config.ini");
     BufferedReader reader = new BufferedReader(new InputStreamReader(in))) {
    return reader.readLine();
}
```

## 2. 内存区域对照

| C++（标准口径：存储期） | JVM（JVMS §2.5） | 存放内容 |
| --- | --- | --- |
| 自动存储期（栈帧） | 虚拟机栈中的栈帧：局部变量表 + 操作数栈 | 局部变量、实参、求值的中间结果、对象引用 |
| 指令位置 | 程序计数器 | 当前字节码地址，线程私有 |
| 动态存储期（堆） | 堆 | 所有类实例和数组；线程共享，GC 的主战场 |
| native 代码的栈 | 本地方法栈 | JNI 调用的 native 栈帧 |
| 静态存储期 | 方法区 | 类元数据、运行时常量池、方法字节码；规范说明它逻辑上属于堆 |

- C++ 标准不提“栈/堆”，只定义存储期：自动、线程、静态、动态。“栈帧”是实现层面的说法，面试时用“自动存储期”更准确。
- 方法区是 JVMS 的抽象，HotSpot 的实现换过：JDK 7 把字符串常量池移入堆中；JDK 8 起移除永久代（PermGen），类元数据改放本地内存的**元空间**（Metaspace，受 `MaxMetaspaceSize` 限制）。这一点要按版本作答。

### 2.1 追问：基本类型和对象分别在哪

- 局部变量（无论是 `int` 还是对象引用）在栈帧的局部变量表里；对象本体连同实例字段（包括基本类型字段）在堆上；静态字段与常量在方法区（逻辑上）。
- 对照：C++ 的 `T obj;` 对象本体就在栈帧中；Java 的 `T obj = new T();` 栈帧里只有引用，本体在堆上分配——除非被下面的优化省掉。

### 2.2 追问：“对象一定在堆上”为什么不成立

- HotSpot 的 C2 编译器做**逃逸分析**（`-XX:+DoEscapeAnalysis`，默认开启）：对象不逃逸出方法（不被返回、不存入字段、不被其他线程访问）时，可以做**标量替换**——对象根本不分配，字段拆成寄存器或栈上的局部变量。
- 注意措辞：不是“对象分配在栈上”，而是“对象不存在了”。对象一旦逃逸，就退回堆分配。
- 对照 C++：RVO 和 C++17 的强制拷贝省略同样让“返回对象”不产生多余的分配和拷贝，只是 C++ 靠的是值语义，Java 做不到。

## 3. 引用语义：Java 只有按值传递

- Java 的参数永远是按值传递。传对象时传的是**引用的副本**，相当于 C++ 的 `void f(T* p)`：方法内让 `p` 指向别的对象不影响调用方，通过 `p` 修改对象状态则会影响调用方。
- Java 引用更像指针而不是 `T&`：可以为 `null`，可以重新指向别的对象。
- `final` 引用相当于 `T* const`（指针本身不能改），不是 `const T*`（指向的内容不能改）。Java 没有 `const` 正确性，不可变只能靠类设计（`String`、`List.of()`）。
- `==` 比较的是引用。自动装箱走 `Integer.valueOf()`，缓存范围至少覆盖 -128~127（JLS §5.1.7）：`Integer a = 127, b = 127;` 时 `a == b` 为 true，换成 128 则为 false——比较内容要用 `equals()`。

## 4. 引用计数 vs 追踪

| | C++ `shared_ptr`（引用计数） | Java GC（追踪 / 可达性分析） |
| --- | --- | --- |
| 回收时机 | 计数归零立即回收 | 不可达之后，等下一次 GC |
| 循环引用 | 回收不了，要用 `weak_ptr` 打破 | 不可达的环整体回收 |
| 日常开销 | 每次拷贝、析构都有原子增减 | 平时没有，成本集中在 GC |
| 是否移动对象 | 不移动 | 会移动（复制 / 整理） |
| 弱引用的用途 | 破环 | 缓存、避免延长生命周期 |

追踪式 GC 从 **GC Roots** 出发遍历对象图，走不到的对象就是垃圾；环只要不连着 Roots 就整体成为垃圾。所以 Java 不需要 `weak_ptr` 来破环。

GC Roots（面试口径）：① 各线程虚拟机栈中局部变量表引用的对象；② 方法区中类静态字段引用的对象；③ 方法区中常量引用的对象（如字符串常量）；④ 本地方法栈中 JNI 持有的引用；⑤ 运行时内部持有的引用（基本类型的 `Class` 对象、类加载器、正在处理的异常等）。

| Java 引用 | 何时回收 | C++ 对应 | 典型用途 |
| --- | --- | --- | --- |
| 强引用（默认） | 可达期间永不回收 | `shared_ptr` | 普通字段、局部变量 |
| `SoftReference` | 内存不足时才回收（抛 OOM 前保证已清除） | 无直接对应 | 内存敏感的缓存 |
| `WeakReference` | 对象只被弱引用关联时，下一次 GC 即回收 | `weak_ptr` | `WeakHashMap` 的键、防泄漏 |
| `PhantomReference` | 不阻止回收，配合 `ReferenceQueue` | 无直接对应 | 替代 `finalize()` 回收堆外资源（`Cleaner`） |

## 5. 算法与收集器

### 5.1 三种基础算法

| 算法 | 做法 | 优点 | 代价 | 典型场景 |
| --- | --- | --- | --- | --- |
| 标记-清除 | 标记存活对象，回收其余 | 不用移动对象 | 产生碎片；效率随堆增大而下降 | CMS 的老年代 |
| 复制 | 把存活对象复制到另一块空间 | 无碎片，分配只需移动指针 | 浪费空间（工程上 Eden 与 Survivor 并非对半） | 新生代 |
| 标记-整理 | 标记后把存活对象移向一端 | 无碎片且不浪费空间 | 要移动对象，停顿更长 | 老年代（Serial Old、Parallel Old） |

### 5.2 分代与 Minor / Full GC 的触发条件

- 新生代 = Eden + 两个 Survivor（默认 8:1:1）。对象先在 Eden 分配，Eden 放不下时触发 **Minor GC**；存活对象在两个 Survivor 之间复制，每熬过一次年龄加 1，默认到 15 晋入老年代。
- **Full GC** 的典型触发条件（经典分代收集器的口径）：
  1. 老年代空间不足：晋升对象放不下，或空间分配担保失败；
  2. 方法区 / 元空间不足（类加载过多；JDK 8 之前表现为永久代溢出）；
  3. 显式调用 `System.gc()`（HotSpot 默认执行 Full GC，可用 `-XX:+DisableExplicitGC` 关闭）；
  4. CMS 并发回收期间老年代被写满（concurrent mode failure）。
- G1 不同：它只在疏散失败（to-space exhausted）等情况下才退化为 Full GC，且这个 Full GC 从 JDK 10 起是并行的（JEP 307）。

### 5.3 HotSpot 收集器时间线

| 收集器 | 版本节点 | 算法 | 要点 |
| --- | --- | --- | --- |
| Serial / Parallel Scavenge | 一直可用 | 新生代，复制 | Parallel Scavenge 追求吞吐量，是 JDK 8 的默认新生代收集器 |
| CMS | JDK 9 弃用（JEP 291），JDK 14 移除（JEP 363） | 老年代，标记-清除，并发标记 | 常与 ParNew 搭配；停顿短，但有碎片和浮动垃圾，失败时退化为 Serial Old 的 Full GC |
| G1 | JDK 9 起默认（JEP 248） | Region 化；整体是标记-整理，Region 之间是复制 | 用 `-XX:MaxGCPauseMillis` 设定停顿目标，优先回收收益最大的 Region |
| ZGC | JDK 11 实验（JEP 333），JDK 15 正式（JEP 377） | 并发标记 + 并发搬迁（染色指针、读屏障） | 停顿与堆大小无关，目标是不超过 10 ms；JDK 21 起有分代 ZGC（JEP 439） |

### 5.4 ART：Concurrent Copying 与掉帧

- ART（Android 5.0 起取代 Dalvik）的堆是**移动式**的。Android 8.0 起默认收集器为 **Concurrent Copying（CC）**：对象在 Region 空间里分配，GC 时把存活对象从 from-space 搬到 to-space；搬迁的大部分时间与应用线程并发执行，靠读屏障把旧地址转发到新地址。
- 因为对象会被搬走，`jobject` 不是裸地址，而是 GC 维护的间接句柄；自己缓存的“对象地址”在一次 GC 之后就会失效。
- 再并发的收集器也有 **STW（Stop-The-World）** 阶段：挂起所有托管（Java）线程去扫描线程栈、翻转空间。暂停期间主线程和 RenderThread 都不能运行，VSync 来了也处理不了；暂停一旦跨过帧截止时间（60 Hz 下约 16.7 ms），就掉一帧。并发阶段还会与 UI 线程争抢 CPU，所以分配越频繁、GC 越频繁，卡顿和耗电越明显。
- 优化方向是减少分配：不在 `onDraw`、`onDrawFrame` 和消息回调里创建临时对象，使用 `Message.obtain()` 这类对象池，给 `StringBuilder` 预设容量。

## 6. “泄漏”的两种定义互补

- **C++ 的泄漏**：内存块已分配，却没有任何可达的指针指向它——不可达但未释放（LSan 的判定口径）。
- **Java 的泄漏**：对象已经没用，却仍被某条从 GC Roots 出发可达的引用链持有——无用但可达。GC 不会回收它，因为在 GC 眼里它是“活的”。
- 所以 Java 的泄漏工具只能告诉你“谁在持有”，该不该持有要由人判断；C++ 的泄漏工具则直接报告“再也释放不了”的内存块。

| 常见 Java 泄漏源 | 持有链 | 修复 |
| --- | --- | --- |
| static 集合 | 类 → 静态字段 → 集合 → 对象 | 有界缓存、`WeakHashMap`、及时 `remove` |
| 非静态内部类 Handler | `MessageQueue` → `Message` → `Handler` → 外部 `Activity` | 静态内部类 + 弱引用；`onDestroy` 中 `removeCallbacksAndMessages(null)` |
| 单例持有 Context | 单例 → `Activity` | 改用 `ApplicationContext` |
| 未反注册的监听器 / 广播 | 系统服务 → 监听器 → `Activity` | `onDestroy` 中反注册 |
| JNI 全局引用 | 全局引用表 → 对象 | 用完 `DeleteGlobalRef` |

| 场景 | Java / Android | C++ |
| --- | --- | --- |
| 堆转储与引用链 | Android Studio Memory Profiler、MAT（Leak Suspects / Dominator Tree） | heaptrack、Valgrind |
| 自动检测泄漏 | LeakCanary（销毁后仍可达的 Activity / Fragment / View） | ASan 的 LeakSanitizer、Valgrind memcheck |
| 系统级观测 | `dumpsys meminfo`、Perfetto | Perfetto heapprofd、malloc debug |

- 堆外内存不在 Java 堆的统计之内。以 `Bitmap` 为例：Android 8.0（API 26）起像素数据存放在 native 堆，Java 堆里只剩一个很小的 `Bitmap` 对象；ART 通过 `NativeAllocationRegistry` 把 native 分配与 Java 对象关联，native 内存紧张时也会触发 GC。

## 7. JNI 引用对照智能指针

| JNI 引用 | 生命周期 | 是否阻止回收 | C++ 对应 |
| --- | --- | --- | --- |
| 局部引用（local） | 当前 native 方法返回前有效，返回后自动失效 | 有效期内阻止 | 函数内的 `shared_ptr` 局部变量，作用域结束自动释放 |
| 全局引用（global） | `NewGlobalRef` 到 `DeleteGlobalRef` | 阻止 | `shared_ptr<T>`：每创建一次相当于多持有一个强引用，必须手动删除 |
| 弱全局引用（`jweak`） | 同全局引用 | 不阻止，对象随时可能被回收 | `weak_ptr<T>` + `lock()` |

- 局部引用有两个坑：**数量有上限**（取决于实现和版本），而且**方法返回前不会自动释放**。循环里每次 `NewStringUTF` / `NewObject` 都会占用一个槽位，很快触发 `local reference table overflow` 并中止进程。局部引用和全局引用都可以包成 RAII 守卫（析构时调用 `DeleteLocalRef` / `DeleteGlobalRef`），获得和智能指针一致的安全性。
- 弱全局引用不能直接使用。判活可以写 `IsSameObject(weak, nullptr)`；更稳妥的做法是 `NewLocalRef(weak)`：对象已被回收时得到 `nullptr`，否则得到一个强引用，之后的使用不再有竞态——这正是 `weak_ptr::lock()` 的语义。

```cpp
for (const auto& item : items) {
    jstring name = env->NewStringUTF(item.name.c_str());  // 每次循环占用一个局部引用
    env->CallVoidMethod(listener, g_onItem, name);
    env->DeleteLocalRef(name);                            // 不释放 → 局部引用表溢出
}

extern "C" JNIEXPORT void JNICALL Java_com_example_Native_dispatch(JNIEnv* env, jclass, jweak weak_listener) {
    jobject listener = env->NewLocalRef(weak_listener);   // 相当于 weak_ptr::lock()
    if (listener == nullptr) return;                      // 对象已被 GC 回收
    env->CallVoidMethod(listener, g_onEvent);
    env->DeleteLocalRef(listener);
}
```

## 8. 高频追问链

1. **Java 有析构函数吗？资源靠谁释放？** 没有。`finalize()` 时机不确定且已弃用；用 `try-with-resources`，堆外资源用 `Cleaner`。
2. **对象一定在堆上吗？** 规范规定类实例和数组从堆分配（JVMS §2.5.3），但 HotSpot 的逃逸分析加标量替换可以让不逃逸的对象根本不分配。
3. **基本类型和对象分别在哪？** 局部变量在栈帧的局部变量表；实例字段在堆上的对象内；静态字段在方法区。
4. **永久代为什么被移除？** 大小难以预估和调优，容易 `OutOfMemoryError: PermGen space`；JDK 8 起类元数据放进本地内存的元空间。
5. **Java 有循环引用问题吗？** 没有“回收不了”的问题，不可达的环会被整体回收；被 Roots 可达的环仍然存活，这是持有问题，不是环的问题。
6. **`WeakReference` 和 `weak_ptr` 有什么不同？** 用途不同：`weak_ptr` 主要用来打破 `shared_ptr` 的环；`WeakReference` 用于缓存和防止生命周期被意外延长。
7. **Minor GC / Full GC 什么时候触发？** Eden 满触发 Minor GC；老年代或元空间不足、`System.gc()`、CMS concurrent mode failure 触发 Full GC。
8. **GC 会造成卡顿吗？** 会。STW 阶段所有 Java 线程都被挂起；ART 的 CC 把大部分工作并发化，但仍有短暂 STW，并发阶段还会争抢 CPU。

## 9. 常见错误

| 错误 | 后果 | 正确做法 |
| --- | --- | --- |
| 把 `finalize()` 当析构函数 | 释放时机不确定，甚至不执行 | `try-with-resources` / `Cleaner` |
| 循环内创建 JNI 局部引用不释放 | `local reference table overflow` 崩溃 | `DeleteLocalRef`，或 `PushLocalFrame` / `PopLocalFrame` |
| 用 `==` 比较装箱后的 `Integer` | 缓存范围之外结果为 false | 用 `equals()` 或基本类型 |
| 把 `final` 当成 `const` | 对象内容仍可被修改 | 使用不可变类型或防御性拷贝 |
| static 集合只增不减 | 无用但可达，内存持续上涨 | 有界缓存、弱引用、及时清理 |
| 先 `IsSameObject` 判活再使用弱全局引用 | 判活之后对象仍可能被回收 | 用 `NewLocalRef` 提升为强引用后再使用 |

## 10. 实战踩坑

- **延迟消息持有 Activity**：现象是屏幕多次旋转后堆里的 Activity 实例越来越多，LeakCanary 报出泄漏链；定位时泄漏链显示 `MessageQueue` → `Message` → `Handler` → `MainActivity`；根因是非静态内部类 Handler 隐式持有 Activity，`sendMessageDelayed` 发出的消息在 Activity 销毁后仍留在队列中；修复为静态内部类加 `WeakReference`，或在 `onDestroy()` 中调用 `removeCallbacksAndMessages(null)`。
- **依赖 GC 关闭文件描述符**：现象是长时间运行后出现 `Too many open files`，StrictMode 报告存在未关闭的 Closeable；定位时发现 `/proc/<pid>/fd` 下的条目持续增长，代码只靠 `finalize()` 关闭流；根因是 GC 时机不确定，fd 的释放远远滞后于分配；修复为使用 `try-with-resources`（或 Kotlin 的 `use`），离开作用域即关闭。
- **JNI 循环处理大数组时崩溃**：现象是日志出现 `JNI local reference table overflow`，随后进程中止；定位时崩溃栈落在 native 方法的循环体内，每次迭代都调用 `NewObject` / `NewStringUTF`；根因是局部引用在方法返回前不会释放，循环次数超过了引用表容量；修复为循环内调用 `DeleteLocalRef`，或每轮用 `PushLocalFrame` / `PopLocalFrame` 批量管理。
- **static 缓存导致内存只升不降**：现象是 Memory Profiler 曲线在 GC 之后也不回落，最终 OOM；定位时 dump 出 hprof，用 MAT 查看 Dominator Tree，最大的支配者是某个静态 `HashMap`；根因是缓存没有上限和淘汰策略，对象“无用但可达”；修复为换成 `LruCache` 或有界缓存，并在页面销毁时移除对应条目。

## 11. 参考资料

- [JVMS §2.5 Run-Time Data Areas（Java SE 17）](https://docs.oracle.com/javase/specs/jvms/se17/html/jvms-2.html#jvms-2.5)
- [Android 官方：Manage your app's memory](https://developer.android.com/topic/performance/memory)
- [Android 官方：JNI tips](https://developer.android.com/training/articles/perf-jni)
- [cppreference：std::shared_ptr](https://en.cppreference.com/w/cpp/memory/shared_ptr)
- [JEP 421：Deprecate Finalization for Removal](https://openjdk.org/jeps/421)、[JEP 291：Deprecate the CMS Collector](https://openjdk.org/jeps/291)、[JEP 248：Make G1 the Default Garbage Collector](https://openjdk.org/jeps/248)
- 周志明《深入理解 Java 虚拟机（第 3 版）》第 2、3 章
- [LeakCanary](https://square.github.io/leakcanary/)、[Eclipse Memory Analyzer](https://eclipse.dev/mat/)
- 本系列下一篇：[synchronized、volatile 与 Java 内存模型：对照 C++ memory_order 和 Android 线程模型](/android/java-concurrency-jmm/)
