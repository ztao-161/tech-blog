---
title: 专栏总览
date: 2026-12-25 09:00:00
type: series
comments: false
---

这里按知识域组织全部文章与系列。每个专栏以“问题驱动 + 追问链 + 实战踩坑”的方式组织，既用于系统学习，也方便日后回看和面试前快速复盘。已有文章的专栏排在前面，还在规划中的排在后面。

## 一、C++ 语言与内存模型

- **分类入口**：[C++](/categories/cpp/)
- 内容：内存模型、RAII、智能指针、移动语义、对象模型、STL、原子操作与 memory_order、现代 C++ 特性。
- 已发布：
  - [智能指针与引用计数：shared_ptr 的线程安全边界](/cpp/cpp-shared-ptr/)
  - [移动语义与右值引用：std::move 到底移动了什么](/cpp/move-semantics/)

## 二、操作系统与并发

- **分类入口**：[操作系统](/categories/os/)
- 内容：进程/线程、调度、同步互斥、IPC 全家桶、事件循环（epoll/io_uring）。
- 已发布：
  - [进程与线程的区别，以及 IPC 方式全景](/os/process-vs-thread/)
  - [从 epoll 到 QEventLoop：事件循环如何驱动整个程序](/os/epoll-eventloop/)

## 三、Qt 机制与渲染

- **分类入口**：[Qt](/categories/qt/)
- 内容：元对象系统与 moc、信号槽原理与连接类型、事件循环、线程亲和性、QWidget 绘制链、QML Scene Graph、模型视图。
- 已发布：
  - [Qt 信号槽原理：moc、元对象系统与线程亲和性](/qt/qt-signal-slot/)
  - [Qt 线程亲和性：moveToThread 后槽函数到底在哪个线程执行](/qt/qt-thread-affinity/)

## 四、Android 框架与图形

- **分类入口**：[Android](/categories/android/) · [图形](/categories/graphics/)
- 内容：Binder/AIDL、Looper/Handler、View 绘制三阶段、WindowManager、SurfaceFlinger、HWC、Choreographer、BufferQueue、VSync。
- 已发布：
  - [Android Binder 原理：为什么是“一次拷贝”](/android/binder-one-copy/)
  - [Handler、Looper 与 MessageQueue：Android 主线程消息循环全链路](/android/handler-looper/)
  - [从 invalidate 到像素上屏：Android 图形渲染全链路](/graphics/pixel-to-screen/)
  - [BufferQueue 与 fence：图形缓冲区如何在生产者和消费者之间安全流转](/graphics/bufferqueue-fence/)

## 五、经验随笔与精选导读

- **分类入口**：[经验随笔](/categories/notes/) —— 学习方法、知识地图、职业思考。
  - [一个 C++ 工程师的知识地图：把面试八股织成体系](/notes/knowledge-map/)
  - [我的面试复习流水线：把八股文拆成可追问的原子卡](/notes/interview-review-system/)
- **精选导读**（归入「操作系统」分类）：转载与导读的外部好文章，统一标注作者与原文链接。
  - [select、poll、epoll 怎么选：IO 多路复用经典资料导读](/os/repost-demo/)
  - [从 epoll 到 io_uring：Linux 异步 IO 接口演进导读](/os/epoll-io-uring-guide/)

## 六、Java：从 C++ 视角理解

Android 工程师绕不开 Java：ART 的 GC、JNI 引用、并发原语都是客户端开发和面试中的常见话题。这个专栏暂不设独立分类——文章归入「Android」，用标签「Java」聚合——统一用「C++ 怎么做 ↔ Java 怎么做」的对照来写。

- [对象谁来释放：从 RAII、shared_ptr 到 JVM 与 ART 的内存与 GC](/android/java-memory-gc/)
- [synchronized、volatile 与 Java 内存模型：对照 C++ memory_order 和 Android 线程模型](/android/java-concurrency-jmm/)

> 标签入口：[Java](/tags/java/)。后续按需补充 Python 核心机制（GIL、协程）与 C++ 混合开发（pybind11）、Go/Rust 等；某个语言积累到 5 篇左右再升级为独立分类。

## 七、后续规划

以下专栏还没有文章，先记下打算写什么，写够一篇再单独列出：

- **音视频编解码**：MediaCodec、Stagefright、Codec2、FFmpeg、硬解链路、音视频同步、解码帧与 Surface/BufferQueue 的衔接。
- **算法题型模板**：按题型模式组织（双指针、滑动窗口、二分、DP、图论、单调栈、回溯），每题含思路、复杂度、代码与变形题。
- **性能与调试**：内存泄漏定位（ASan/LSan、Valgrind、heaptrack、UMDH、LeakCanary、MAT）、CPU/卡顿分析（perf、Perfetto、gfxinfo）、启动优化、ANR 分析。
- **中间件与工程**：RPC 原理、消息队列（Kafka）、缓存（Redis）、服务发现、可靠性与一致性；C++ 工程实践（CMake、gdb、性能剖析）。

---

## 跨领域主线

下面几条主线把分散在不同专栏里的知识点串成一条链路。带链接的节点已有对应文章，虚线节点还在规划中。

<div class="mainlines">

<div class="mainline">
  <h3 class="mainline__title">IPC 演进线</h3>
  <ol class="mainline__chain">
    <li><a class="mainline__node" href="/os/process-vs-thread/">管道 / 共享内存 / Socket</a></li>
    <li><a class="mainline__node" href="/android/binder-one-copy/">Binder（mmap 一次拷贝）</a></li>
    <li><a class="mainline__node" href="/qt/qt-signal-slot/">Qt 队列信号槽</a></li>
  </ol>
</div>

<div class="mainline">
  <h3 class="mainline__title">事件循环线</h3>
  <ol class="mainline__chain">
    <li><a class="mainline__node" href="/os/epoll-eventloop/">epoll / io_uring</a></li>
    <li><a class="mainline__node" href="/os/epoll-eventloop/">QEventLoop</a></li>
    <li><a class="mainline__node" href="/android/handler-looper/">Android Looper / Handler</a></li>
    <li><span class="mainline__node mainline__node--todo">UI 线程为什么不能阻塞</span></li>
  </ol>
</div>

<div class="mainline">
  <h3 class="mainline__title">像素上屏线</h3>
  <ol class="mainline__chain">
    <li><span class="mainline__node mainline__node--todo">QWidget / QML Scene Graph</span></li>
    <li><a class="mainline__node" href="/graphics/pixel-to-screen/">View.draw / RenderThread</a></li>
    <li><a class="mainline__node" href="/graphics/pixel-to-screen/">Choreographer / VSync</a></li>
    <li><a class="mainline__node" href="/graphics/bufferqueue-fence/">BufferQueue + fence</a></li>
    <li><a class="mainline__node" href="/graphics/pixel-to-screen/">SurfaceFlinger → HWC</a></li>
  </ol>
</div>

<div class="mainline">
  <h3 class="mainline__title">缓冲区主线</h3>
  <ol class="mainline__chain">
    <li><a class="mainline__node" href="/graphics/bufferqueue-fence/">BufferQueue</a></li>
    <li><span class="mainline__node mainline__node--todo">Qt backing store</span></li>
    <li><span class="mainline__node mainline__node--todo">MediaCodec 输出 Buffer</span></li>
    <li><span class="mainline__node mainline__node--idea">本质都是生产者-消费者队列</span></li>
  </ol>
</div>

<div class="mainline">
  <h3 class="mainline__title">内存与性能线</h3>
  <ol class="mainline__chain">
    <li><a class="mainline__node" href="/cpp/cpp-shared-ptr/">RAII / shared_ptr</a></li>
    <li><a class="mainline__node" href="/android/java-memory-gc/">JVM / ART 的 GC</a></li>
    <li><span class="mainline__node mainline__node--todo">泄漏与卡顿定位（三套工具链）</span></li>
  </ol>
</div>

</div>
