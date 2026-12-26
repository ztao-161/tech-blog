---
title: C++ 工程师知识地图与学习路径
categories: 经验随笔
cover: /img/covers/knowledge-map.svg
tags:
  - 学习方法
  - 面试
series: 工程师成长与经验
interview: false
difficulty: 1
original: true
abbrlink: 30186
date: 2026-12-26 09:30:00
---

> 这篇文章不讨论某个具体的 API，它回答的是另一个问题：C++、操作系统、Qt、Android、图形渲染、编解码这些看起来分散的知识，应该怎样组织，才能既应对面试，又支撑真实工作。我把它们排成五层，每层说清楚四件事：包含哪些主题，学到什么程度算够，怎样检验自己真的会了，以及对应的资料和源码。读完之后，你可以用这张地图给自己定位，决定先补哪一层、补到什么程度，遇到讲不清的问题时也知道回到哪一层找原因。前置条件是写过一段时间的 C++，并且用过 Qt 或 Android 当中的一个。

## 知识不按课程分类：领域树加主线网

学校里的课程按学科分开，“操作系统”“计算机网络”“计算机图形学”“多媒体技术”各讲各的，工程问题却很少守这个边界。一个 `invalidate()` 最终会牵动 View 绘制、RenderThread、BufferQueue、SurfaceFlinger、HWC 和 VSync；一次 `emit` 背后是元对象系统、事件队列和线程亲和性，它和 epoll、Looper 的事件循环是同一个模式；一段内存泄漏，可能要用 ASan、Valgrind、heaptrack、LeakCanary、MAT 这些互不相干的工具去定位。

所以我用两种方式同时组织知识。一种是领域树，按方向列出 C++、OS、Qt、Android、Graphics、Media、Debug、Algorithm 八个分支，保证覆盖面。另一种是主线网，用几条跨领域的主线把不同分支上的知识点串起来，保证能讲深、讲通。两种结构要同时建，否则知识不是一摞互不相干的卡片，就是只在一条线上走得深。

八个分支在后文都有位置：C++ 对应前两层，OS 对应第三层，Qt、Android、Graphics、Media 同属第四层，Debug 分在第二层和第五层。Algorithm 不依赖其他层，这里不展开。我反复打磨的主线有五条：

| 主线 | 经过的环节 | 跨过的层 |
| --- | --- | --- |
| IPC 演进 | 管道 → 共享内存加信号量 → Unix Socket → Binder（mmap 一次拷贝）→ Qt 队列信号槽 | 操作系统、平台与领域 |
| 事件循环 | epoll、io_uring → QEventLoop → Android Looper，以及“UI 线程为什么不能阻塞” | 操作系统、平台与领域 |
| 像素上屏 | QWidget/QPainter、QML Scene Graph → View.draw、RenderThread → BufferQueue → SurfaceFlinger → HWC → VSync | 平台与领域 |
| 缓冲区 | BufferQueue、Qt backing store、MediaCodec 输出 Buffer，都是生产者-消费者队列加 fence 同步 | 操作系统、平台与领域 |
| 性能工具 | Linux、Windows、Android 三套内存与卡顿工具链各自的适用边界 | 通用能力 |

每学一个新知识点，我先问自己两个问题：它属于哪条主线？它和主线前后的环节是什么关系？答不上来，说明它还只是挂在领域树上，没有进入主线网。

## 地图总览：五个层次怎样互相支撑

把领域树按依赖关系重排，就得到五层。下面一层是上面一层的地基，上面每层的框架 API 基本都是下层的封装。学习顺序大体上自下而上，但不必把一层学完才开始上一层，带着上层的问题回头补下层是更常见的做法。

{% mermaid %}
flowchart TD
    G["第五层 通用能力：阅读源码、性能分析、可维护的代码"]
    subgraph L4["第四层 平台与领域"]
        Q["Qt 事件循环与线程亲和性"]
        AN["Android framework 与图形栈"]
        M["音视频基础"]
    end
    subgraph L3["第三层 操作系统"]
        O1["进程线程、内存管理"]
        O2["文件、I/O 多路复用、IPC"]
    end
    subgraph L2["第二层 标准库与工程基础"]
        N1["STL 容器与算法、智能指针"]
        N2["构建系统、调试与测试"]
    end
    subgraph L1["第一层 语言本身"]
        C1["对象模型、生命周期与 RAII、移动语义"]
        C2["模板与泛型、并发内存模型"]
    end
    C1 --> N1
    C2 --> O1
    N1 --> O1
    N2 --> O2
    O1 --> Q
    O1 --> AN
    O2 --> Q
    O2 --> AN
    O1 --> M
    G -.-> C1
    G -.-> N2
    G -.-> O2
    G -.-> AN
{% endmermaid %}

这张图有两种读法。竖着读，实线箭头表示“不懂下面这一层，上面的行为就只能靠背”：不懂对象生命周期，`shared_ptr` 的循环引用和 `weak_ptr` 只能记结论；不懂 `mmap` 和文件描述符，Binder 的“一次拷贝”和 BufferQueue 的 fence 传递就只剩两个名词。横着看最上面的节点，通用能力通过虚线连到每一层。

## 第一层：语言本身

这一层的重点不是记住多少语法，而是能回答三个问题：资源归谁管，对象活多久，多个线程同时访问时靠什么保证顺序。主题有五个，我建议的顺序是生命周期与 RAII、对象模型、移动语义、并发内存模型、模板与泛型。前三个每天写代码都会用到，应当最先学扎实。并发内存模型放在这一层，但要在第三层学过线程之后再回头加深。模板与泛型排在末尾，因为读 STL 和 Qt 源码时真正用到的那部分，带着具体的编译报错去补更快。

学到什么程度算够，我的标准是能做出判断，而不是背出标准条文。对象模型方面，能说出带虚函数的对象里多了一个指向虚函数表的指针，以及构造函数里调用虚函数为什么不会走到派生类的版本，因为构造期间对象的动态类型就是正在构造的那个类。生命周期方面，能自己写出管理文件描述符、锁、内存这类资源的类，知道析构函数不能让异常逸出，C++11 起析构函数默认是 `noexcept`，逸出会调用 `std::terminate`。移动语义方面，能解释 `std::move` 只是一个把表达式转成右值引用的类型转换，自己不搬任何数据；被搬走的对象处于“有效但未指定”的状态，不能假设它是空的。并发方面，能说清数据竞争的定义，也就是两个线程访问同一内存位置、至少一个是写、中间没有同步顺序，知道 `mutex` 和默认顺序的 `std::atomic` 足以应付日常代码。模板方面，能看懂实例化报错，能写带 `concepts` 约束（C++20）的函数模板，不要求会写元编程。

这一层经常被讲错的有两处。一是 `shared_ptr` 的“线程安全”：安全的是控制块里的引用计数，以及不同的 `shared_ptr` 实例被不同线程同时访问；同一个 `shared_ptr` 实例被多个线程读写仍然是数据竞争，C++20 可以改用 `std::atomic<std::shared_ptr<T>>`，否则要加锁；被指向的对象也不会因此变成线程安全的。二是 `volatile`：它只约束编译器对访问的优化，不提供原子性和内存序，不能用来做线程同步。

检验的方法是不看资料写出下面这个类，再回答三个问题。

```cpp
#include <cstdio>
#include <stdexcept>

// 用 RAII 管理 FILE*：构造时获取资源，析构时释放
class File {
public:
    explicit File(const char* path) : fp_(std::fopen(path, "r")) {
        if (fp_ == nullptr) {
            throw std::runtime_error("fopen failed");  // 构造失败就抛出，不留半成品对象
        }
    }
    ~File() {
        if (fp_ != nullptr) {
            std::fclose(fp_);  // 析构函数不能让异常逸出
        }
    }
    // 资源句柄不允许拷贝，否则同一个 FILE* 会被 fclose 两次
    File(const File&) = delete;
    File& operator=(const File&) = delete;
    // 移动构造标 noexcept：容器扩容时才会优先调用移动而不是拷贝
    File(File&& other) noexcept : fp_(other.fp_) {
        other.fp_ = nullptr;  // 让 other 进入“不持有资源”的状态
    }
    File& operator=(File&& other) noexcept {
        if (this != &other) {
            if (fp_ != nullptr) {
                std::fclose(fp_);
            }
            fp_ = other.fp_;
            other.fp_ = nullptr;
        }
        return *this;
    }
    std::FILE* get() const noexcept { return fp_; }
private:
    std::FILE* fp_ = nullptr;
};
```

第一个问题，去掉移动构造函数上的 `noexcept`，把 `File` 放进 `std::vector` 再 `push_back`，扩容时会发生什么。答案是仍然调用移动构造，因为这个类删除了拷贝构造；换成一个拷贝和移动都有、移动又可能抛异常的类型，`vector` 才会在扩容时退回拷贝，依据是 `std::move_if_noexcept`。第二个问题，`File b = std::move(a);` 之后 `a.get()` 返回什么。在这个类里是 `nullptr`，因为移动构造显式把源对象的指针置空；但这是这个类的实现给出的保证，不是移动语义的通用规则。第三个问题，假如 `get()` 是虚函数并且在 `File` 的构造函数里被调用，派生类重写的版本会被调用吗。不会。

资料：基础语法和标准库用法查《C++ Primer》；对象模型与接口设计看《Effective C++》；移动语义、智能指针和并发看《Effective Modern C++》，其中讲 `std::move`、智能指针，以及 `std::atomic` 与 `volatile` 如何分工的条款要精读；并发内存模型想学透再读《C++ Concurrency in Action》。站内入口是[《C++ 移动语义与 std::move》](/cpp/move-semantics/)和[《shared_ptr 原理与线程安全陷阱》](/cpp/cpp-shared-ptr/)；学 `memory_order` 时可以对照[《synchronized、volatile 与 Java 内存模型》](/android/java-concurrency-jmm/)。分类入口是 [C++ 专栏](/categories/cpp/)。

## 第二层：标准库与工程基础

这一层决定你写的东西能不能被别人构建、测试和调试。主题有四个：STL 容器与算法、智能指针、构建系统、调试与测试。顺序是先学容器选型和迭代器失效，再学三种智能指针的分工，然后独立搭一个带第三方依赖的 CMake 工程，随后把 sanitizer 和单元测试接进去。

够的标准分四块。容器方面，能按访问模式选容器，尾部追加和随机下标用 `vector`，按键查找用 `unordered_map`，需要有序遍历用 `map`；能说出 `vector` 扩容会让迭代器、指针、引用全部失效，而 `unordered_map` 扩容只让迭代器失效，指向元素的指针和引用仍然有效。智能指针方面，默认用 `unique_ptr` 表达独占所有权，生命周期确实需要共享时才换 `shared_ptr`，用 `weak_ptr` 打破循环引用；能解释 `make_shared` 为什么只分配一次，以及它的代价：还有 `weak_ptr` 观察着控制块时，对象和控制块共用的那块内存不能归还。构建方面，能写出让一个可执行文件链接一个静态库的 `CMakeLists.txt`，并说清 `target_link_libraries` 三个关键字的差别：

| 关键字 | 对目标自身 | 对依赖它的目标 | 典型用途 |
| --- | --- | --- | --- |
| `PRIVATE` | 链接 | 不传递 | 只在实现里用到的库 |
| `PUBLIC` | 链接 | 传递 | 头文件里暴露了该库的类型 |
| `INTERFACE` | 不链接 | 传递 | 只有头文件的库，或只汇总使用要求的接口目标 |

这三个关键字也用于 `target_include_directories` 等命令，含义一致，描述的是“使用要求”是否向依赖者传递。调试与测试方面，能在自己的工程里打开 ASan 和 UBSan 并跑完测试，看到 `undefined reference` 时知道从符号名、链接库的顺序和 `extern "C"` 这几处查。

下面是一份最小的 CMake 配置，以 CMake 3.16 和 GCC 或 Clang 为例：

```cmake
cmake_minimum_required(VERSION 3.16)
project(demo CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# GCC / Clang：开启地址检查与未定义行为检查，MSVC 不支持这组参数
if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
    add_compile_options(-fsanitize=address,undefined -fno-omit-frame-pointer -g)
    add_link_options(-fsanitize=address,undefined)
endif()

add_library(file_lib STATIC file.cpp)
target_include_directories(file_lib PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/include)

add_executable(demo main.cpp)
target_link_libraries(demo PRIVATE file_lib)
```

`file_lib` 的头文件目录用了 `PUBLIC`，因为 `demo` 会包含它的头文件；`demo` 链接 `file_lib` 用 `PRIVATE`，因为没有别的目标再依赖 `demo`。检验方法是故意在 `main.cpp` 里越界访问一个 `vector` 元素，看 ASan 的报告能否指到出错的那一行；再删掉 `target_link_libraries` 那一行重新构建，`demo` 会因为拿不到随 `file_lib` 传递下来的头文件目录而编译失败，这正说明使用要求靠链接关系传播。想看链接器的报错，可以只给 `demo` 补一行 `target_include_directories(demo PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/include)` 再构建，这时报出的未定义符号名就能和漏掉的库对上。

这一层的资料：《C++ Primer》里顺序容器、泛型算法和动态内存这几章；《Effective Modern C++》的智能指针条款；CMake 官方教程；Clang 文档里 sanitizer 的几页；想弄清可执行文件怎样变成进程里的代码和数据，读《程序员的自我修养》。站内入口是[《shared_ptr 原理与线程安全陷阱》](/cpp/cpp-shared-ptr/)。

## 第三层：操作系统

平台层的 API 几乎都是系统调用的封装，这一层不牢，上面的行为就只能靠背。Qt 的事件循环为什么能睡着等事件，Binder 为什么只拷贝一次，BufferQueue 的 fence 为什么是一个文件描述符，答案都在这一层。主题有四个：进程线程、内存管理、文件与 I/O 多路复用、IPC，建议按这个顺序学，把 IPC 当作前三项的综合练习。

够的标准是能解释自己的程序里正在发生什么。进程线程方面，能说出线程之间共享地址空间和文件描述符表，各自拥有栈和线程局部存储；能解释多线程程序调用 `fork` 之后，子进程里只有调用 `fork` 的那个线程，所以在调用 `exec` 之前子进程只能调用异步信号安全的函数，否则可能卡在其他线程留下的锁上。内存方面，能画出 `malloc`、`mmap` 和页表之间的关系，能说清 `MAP_SHARED` 与 `MAP_PRIVATE` 的差别，能看懂 `/proc/<pid>/maps`。文件与 I/O 方面，能写出 epoll 的最小示例，解释阻塞与非阻塞、水平触发（LT）与边沿触发（ET）的差别。IPC 方面，能比较管道、Unix Socket、共享内存的拷贝次数，知道共享内存本身不带同步，要另外配信号量。

这一层最容易含糊的是 `epoll_wait` 的参数和返回值，以及 ET 模式下的读法。接口如下，头文件是 `<sys/epoll.h>`：

```cpp
int epoll_wait(int epfd, struct epoll_event *events,
               int maxevents, int timeout);
```

| 项目 | 含义 |
| --- | --- |
| `epfd` | `epoll_create1` 创建的 epoll 实例对应的文件描述符 |
| `events` | 输出数组，由内核填写就绪事件；注册时填入的 `data` 字段会原样返回，通常用来存放 fd 或对象指针 |
| `maxevents` | `events` 的长度，必须大于 0，内核最多返回这么多事件 |
| `timeout` | 毫秒。`-1` 一直阻塞，`0` 立即返回，正数表示最多等待的时长 |
| 返回值 | 就绪的 fd 个数；`0` 表示超时；`-1` 表示出错，错误码在 `errno` |
| 错误处理 | `EINTR` 表示被信号打断，重新调用即可；`EBADF`、`EINVAL`、`EFAULT` 是用法错误，要改代码 |

ET 模式只在状态变化时通知一次，所以要把 fd 设成非阻塞，并在一次通知里循环 `read`，直到返回 `-1` 且 `errno` 为 `EAGAIN`。只读一次就回到 `epoll_wait`，剩下的数据不会再次触发通知，要等新数据到达时才会被读到，表现为响应延迟。

检验分两步。第一步不看资料写一个 ET 模式的回显服务器，用 `strace -e trace=epoll_wait,read,write ./echo_server` 观察系统调用，确认一次 `epoll_wait` 返回后跟着多次 `read`，读到 `EAGAIN` 为止。第二步回答三个问题：epoll 的性能优势从哪里来，`MAP_PRIVATE` 的映射在写入之后发生什么，Binder 省掉的是哪一次拷贝。核对答案：红黑树只是内核管理被监听 fd 的结构，epoll 的性能差异主要来自接口，`select` 每次都要传入整个集合并线性扫描，epoll 把注册和等待分开，只返回就绪的 fd；`MAP_PRIVATE` 的写入不会影响其他进程和文件；Binder 省掉的是内核到接收方用户空间的那一次，因为接收方已经把内核里的接收缓冲区映射到了自己的地址空间。

资料分三类。建立整体认识，读《深入理解计算机系统》里虚拟内存、系统级 I/O、异常控制流和并发编程这几部分，或者用《操作系统导论》（OSTEP）按主题过一遍。写代码时查《Linux/UNIX 系统编程手册》和《Unix 环境高级编程》。最常翻的其实是手册页，比如 `man 7 epoll`、`man 2 mmap`。站内文章按主线读：[《进程、线程与 IPC》](/os/process-vs-thread/) 是 IPC 主线的起点，[《epoll 原理与事件循环》](/os/epoll-eventloop/) 对应事件循环主线，[《select、poll、epoll 对比与资料导读》](/os/repost-demo/) 和[《io_uring 与 epoll 对比导读》](/os/epoll-io-uring-guide/) 是转载的对比与导读。分类入口是 [操作系统专栏](/categories/os/)。

## 第四层：平台与领域

这一层资料最多、变化也最快，我的做法是只抓三件事：事件循环、线程模型、缓冲区。Qt 和 Android 各有一套实现，但三件事的结构高度相似，学透其中一个再对照另一个，比两边同时看要快。

### Qt

需要学到四块内容：`QCoreApplication::exec` 启动的事件循环；moc、信号槽和连接类型；`QThread`、`moveToThread` 和线程亲和性；`QPainter`、`paintEvent` 和 QML 的 Scene Graph。够的标准是能说清一次 `emit` 在同线程和跨线程下分别走哪条路径，以及槽函数最终在哪个线程执行。

槽函数在哪个线程执行，由 `QObject::connect` 的第五个参数决定，这是这部分最容易讲含糊的地方。下表以 Qt 6 的官方文档为准：

| 连接类型 | 槽函数在哪个线程执行 | 什么时候执行 | 注意 |
| --- | --- | --- | --- |
| `AutoConnection`（默认） | 发射信号时判断，收发双方在同一线程则同 `DirectConnection`，否则同 `QueuedConnection` | 发射时决定 | 最常用；跨线程时参数必须可拷贝，自定义类型需要注册为元类型 |
| `DirectConnection` | 发射信号的线程 | `emit` 处同步调用 | 相当于一次普通函数调用 |
| `QueuedConnection` | 接收者对象所属的线程 | 控制权回到接收者线程的事件循环之后 | 接收者线程必须运行事件循环 |
| `BlockingQueuedConnection` | 接收者对象所属的线程 | 同 `QueuedConnection`，但发射线程阻塞到槽函数返回 | 收发双方在同一线程时会死锁 |

跨线程的队列连接最能说明“主线贯穿各层”，下面的时序图以 Linux 上的 Qt 为例：

{% mermaid %}
sequenceDiagram
    participant W as 发射信号的工作线程
    participant Q as 接收者线程的事件队列
    participant K as 内核的事件通知（eventfd）
    participant L as 接收者线程的事件循环
    participant R as 接收者对象的槽函数
    W->>Q: emit，连接类型为 Queued，调用事件入队
    W->>K: wakeUp，向 eventfd 写入一个非零值
    K->>L: 多路复用调用返回，事件循环醒来
    L->>Q: 取出调用事件
    L->>R: 在接收者所属线程执行槽函数
{% endmermaid %}

图里每一步落在不同的层。入队时的加锁属于语言层的线程同步；唤醒和等待属于操作系统层的 I/O 多路复用，Qt 会向 `eventfd` 或管道写入，再由 `poll` 或 `epoll_wait` 这类调用感知，具体是哪个取决于 Qt 的版本和事件分发器；“在哪个线程执行”由平台层的连接类型和线程亲和性决定。

检验方法是写一个 `Worker` 类，把它的对象 `moveToThread` 到工作线程，在主线程 `emit` 一个连到它槽函数的信号，在槽函数里打印 `QThread::currentThread()` 和 `this->thread()`，确认两者相同，并且都不是主线程。再回答两个问题：为什么 QWidget 及其子类只能在主线程使用；`BlockingQueuedConnection` 在收发双方同线程时为什么会卡死。前一个问题在 Qt 文档 Threads and QObjects 里有说明，QWidget 及其子类不是可重入的；后一个问题的答案是，槽函数要等当前线程的事件循环来执行，而当前线程正阻塞着等它。

资料以 Qt 官方文档为主，重点读 Signals and Slots、Threads and QObjects、The Event System、Paint System 四篇。站内入口是[《Qt 信号槽原理》](/qt/qt-signal-slot/)和[《Qt 线程亲和性与 moveToThread》](/qt/qt-thread-affinity/)。分类入口是 [Qt 专栏](/categories/qt/)。

### Android framework 与图形栈

需要学到的内容有：Binder IPC；Handler、Looper 和 MessageQueue；Activity 与 View 的绘制流程；BufferQueue 与 SurfaceFlinger；HWC 与 VSync；ART 的内存管理。够的标准是能沿着一条调用链从 `invalidate()` 讲到屏幕刷新，中间说清每一步发生在哪个线程、哪块 buffer 上；能解释 Binder“一次拷贝”的原理；能解释 UI 线程为什么不能阻塞：主线程的 `Looper` 串行处理输入事件、绘制和生命周期消息，一旦阻塞，后面的消息全部排队，超过系统的超时阈值就会触发 ANR。

这一部分的难点是线程归属和缓冲区归属，各有一个可以动手的检验。线程方面，在没有调用 `Looper.prepare()` 的子线程里创建 `Handler` 会直接抛出 `RuntimeException`，异常信息是“Can't create handler inside thread ... that has not called Looper.prepare()”。原因是每个线程的 `Looper` 保存在 `ThreadLocal` 里，`Handler` 构造时必须绑定当前线程的 `Looper`。缓冲区方面，`BufferQueue` 的生产者接口 `IGraphicBufferProducer` 有三个主要方法，弄清它们和 fence 的传递方向，就接上了缓冲区主线：

| 方法 | 谁调用 | 做什么 | fence 怎么传 |
| --- | --- | --- | --- |
| `dequeueBuffer` | 生产者 | 从空闲队列取一块 buffer 来写入 | 返回给生产者，表示上一位使用者何时读完 |
| `queueBuffer` | 生产者 | 把写完的 buffer 交给消费者 | 生产者传给消费者，表示写入何时完成 |
| `cancelBuffer` | 生产者 | 归还不打算提交的 buffer | 生产者传给 BufferQueue，表示自己何时不再访问这块 buffer |

资料以 AOSP 源码和 Android 官方文档为主，读的时候按主线挑文件：事件循环主线读 `frameworks/base/core/java/android/os/` 下的 `Looper.java`、`MessageQueue.java` 和 `Handler.java`；IPC 主线读 `frameworks/native/libs/binder/`；像素上屏和缓冲区主线读 `frameworks/native/libs/gui/`（BufferQueue 与 `IGraphicBufferProducer.h`）和 `frameworks/native/services/surfaceflinger/`。站内入口按主线排列：[《Android Binder 一次拷贝原理》](/android/binder-one-copy/)、[《Handler 与 Looper 原理》](/android/handler-looper/)、[《Java 与 ART 的内存管理与 GC》](/android/java-memory-gc/)、[《Android 渲染上屏全链路》](/graphics/pixel-to-screen/)、[《Android BufferQueue 与 fence》](/graphics/bufferqueue-fence/)。分类入口是 [Android 专栏](/categories/android/) 和 [图形专栏](/categories/graphics/)。

### 音视频基础

音视频在这张地图上只占一小块，我把它挂在缓冲区主线上来学。顺序是先弄清像素格式，RGB 与 YUV、平面与交错存储的区别；再分清封装格式与编码格式，MP4 是容器，H.264 是视频编码；然后理解时间戳与音画同步；等这些清楚之后，回到 Android 的 `MediaCodec`，看它的输入、输出缓冲区怎样取放，以及输出配置成 `Surface` 时，解码结果怎样作为图形缓冲区直接交给消费者。学到能解释“一帧画面从哪里来、放在哪块 buffer、什么时候可以显示”就算够。资料看 Android 官方的 MediaCodec 文档。站内暂时没有这个主题的文章，这里不给链接。

## 第五层：通用能力

这一层没有书单，只能在读源码、定位问题和接受代码评审的过程中练。我把它单列一层，是因为下面四层学得再好，不能用它们读代码和找问题，知识就停在卡片上。包含三项：阅读源码、性能分析、写出可维护的代码。

阅读源码的入口是前面各层提到的那些文件。`Looper.java` 只有几百行，适合第一次完整读一个事件循环；`IGraphicBufferProducer.h` 是生产者接口的声明；`frameworks/native/libs/binder/` 适合带着“一次拷贝发生在哪一行”这个问题去读。我的方法是先读头文件和接口，弄清对象之间谁调用谁，再沿着一条最小的调用路径读实现。够的标准是每读完一个模块，能凭记忆画出它的主流程时序图。

性能分析的关键是知道每个工具回答什么问题。几类常用工具的适用边界大致如下：

| 工具 | 回答的问题 | 使用代价 | 典型场景 |
| --- | --- | --- | --- |
| ASan | 有没有越界访问、释放后使用 | 要重新编译，运行速度和内存开销明显 | C 和 C++ 工程的测试与 CI |
| Valgrind memcheck | 与 ASan 同类的问题 | 不需要重新编译，但程序慢很多 | 不能重新编译的二进制、偶发问题 |
| heaptrack | 哪条调用栈分配的堆内存没有释放 | 需要用 heaptrack 启动目标进程 | Linux 进程的堆内存持续增长 |
| perf、simpleperf | CPU 时间花在哪些函数上 | 采样，开销小 | 卡顿与 CPU 热点 |
| LeakCanary | 哪些 Java 对象在销毁后仍被引用 | 通常只在调试构建中开启 | Android 应用的开发阶段 |
| MAT | Java 堆里谁占内存、谁持有引用 | 需要先导出堆快照 | 泄漏与内存不足的事后分析 |

Windows 上对应的是 WPA 和 ETW。

写出可维护的代码，我的判断标准是：别人读你的接口时，不需要你在场解释，就能看出资源归谁、函数什么时候会失败。落到 C++ 上，用 `unique_ptr` 作为返回值表示所有权交给调用方；一个模块内部的错误处理方式保持一致，在模块边界上转换；析构函数、移动操作和 `swap` 标上 `noexcept`，理由见第一层的检验题。够的标准是代码评审时，所有权和失败路径这两类问题很少被人指出来。写法上的约定可以参考 Google C++ Style Guide。

## 怎么用这张地图

地图用来回答三个问题：我现在在哪一层，下一步学什么，怎样知道已经学会。我的做法分三个环节：自测、取舍、回头补基础。

### 自测：用状态而不是页数衡量进度

一个知识点有五种状态，状态比“看了多少页”更能说明它是不是你的。

{% mermaid %}
stateDiagram-v2
    state "听过：看过资料，有印象" as S1
    state "能复述：合上资料能讲出结论" as S2
    state "能讲清：追问三四层不断链" as S3
    state "能写代码：能做出最小验证" as S4
    state "能排查：在真实问题里用过" as S5
    [*] --> S1
    S1 --> S2: 合上资料口述
    S2 --> S3: 沿追问链补原理
    S3 --> S4: 写最小可运行示例
    S4 --> S5: 在项目问题里用一次
    S5 --> S2: 长期不用，记忆变模糊
    S2 --> S1: 复习时答不出来
{% endmermaid %}

图上每一步迁移都对应一个动作，做不到那个动作，知识点就停在原地。所以复习时我不反复“看”笔记，而是合上书口述答案，再对照资料检查漏了什么；每篇笔记写完后，尝试讲给一个完全不懂的人听，讲不清楚的地方就是没懂的地方。短问答做成间隔重复卡片，用 Anki 或 Obsidian 的 FSRS 插件，按 1、3、7、15、30 天的节奏复习。长期不用的知识点会从“能排查”退回“能复述”，这是正常现象。

### 取舍：以主线为单位决定学到哪一层

五层全部学到“能排查”既不现实，也没有必要。我的取舍单位是主线而不是层：项目近期用到的主线，把它经过的每一层都补到“能写代码”以上；暂时用不到的主线，在每一层只保留“听过、知道入口”的状态。比如手头的工作与界面卡顿有关，就先把事件循环和像素上屏两条主线经过的操作系统层与平台层补齐，音视频只留入口。

有四处入口例外，它们是几乎所有主线的必经之路，至少要做到“能讲清”：语言层的对象生命周期，工程基础层的构建与调试，操作系统层的线程和 I/O 多路复用，平台层的事件循环和线程模型。跳过它们，后面每条主线都会在同一个地方卡住。

### 回头补基础：把讲不清的问题放回地图

工作里遇到讲不清的现象，是回头补基础最好的时机。现象出现时，先把它写成一句可以验证的话，例如“槽函数在发射信号的线程里执行了”。然后在地图上找它所在的层和主线，判断是哪一层缺了，下面的表可以用来缩小范围。接着回到对应的资料或源码补一张卡，用一个最小实验验证，结论写进对应的笔记，而不是另存一条孤立的记录。

| 现象 | 先怀疑的层 | 验证手段 |
| --- | --- | --- |
| 崩溃堆栈停在析构函数里，或者对象销毁后仍有回调进来 | 语言层的生命周期 | 用 ASan 跑一遍，看是否报告释放后使用 |
| 槽函数读到的变量被别的线程改了 | 平台层的线程亲和性 | 在槽函数里打印 `QThread::currentThread()` 与 `this->thread()` |
| 非阻塞 `read` 偶尔返回 `-1` | 操作系统层的 I/O 模型 | 看 `errno` 是否为 `EAGAIN`，用 strace 对照 |
| 进程常驻内存持续增长 | 工程基础层的所有权，或平台层的引用持有 | C++ 用 heaptrack 看分配调用栈，Android 用 MAT 看引用链 |

输出是这一步里最有效的部分。我每周把一张卡片改写成博客文章，发到 CSDN、掘金、博客园，评论区的纠错和提问会反向修正我的理解。独立博客，也就是本站，负责沉淀体系；平台文章负责引流和反馈；两边共用一份 Markdown。

### 面试题在这张地图上的位置

面试题只是进入这张地图的入口之一。以题带学是效率最高的方式：先去牛客、力扣、掘金收集目标岗位的面经，列出高频问题；遇到不会的，再回到资料补洞，把答案写成一张“原子卡”，每张卡包含一句话结论、原理、代码或图示、追问链、易混对比、实战踩坑。面试的区分度不在“进程和线程的区别”这种第一问，而在第三、第四层追问：共享内存怎么同步，Binder 为什么一次拷贝，SurfaceFlinger 什么时候走 GPU 合成。这些问题恰好落在主线跨层的地方，所以准备面试和补基础做的是同一件事。卡片的结构和复习节奏写在[《用原子卡搭建面试复习流水线》](/notes/interview-review-system/)里，这里不展开。

## 下一步读什么与参考资料

我把这些内容整理成地图，是因为它们看起来分散，却要同时应付两件事：面试，以及真实工作里的问题。面试题与算法整理只是本站内容的一部分，这里更像一个“工程师杂货铺”：面试复习的问题卡片，项目踩坑、调试记录和学习方法，核实过的外部好文导读，以及以后需要补充的新语言和工具链。杂货铺不等于杂乱，所有内容都挂在“专栏加跨领域主线”的货架上，分类、标签和[《专栏总览》](/series/)负责导航。

顺着地图往下读，我建议从[《epoll 原理与事件循环》](/os/epoll-eventloop/)开始，它一头连着 Qt 的 `QEventLoop`，一头连着 Android 的 `Looper`。

参考资料：

- 《C++ Primer》（第 5 版）、《Effective C++》（第 3 版）、《Effective Modern C++》、《C++ Concurrency in Action》（第 2 版）
- 《深入理解计算机系统》、《操作系统导论》（OSTEP）、《Linux/UNIX 系统编程手册》、《Unix 环境高级编程》（第 3 版）、《程序员的自我修养》
- Qt 官方文档（Signals and Slots、Threads and QObjects）、Android 官方文档与 AOSP 源码（`frameworks/base`、`frameworks/native`）
- Linux 手册页（`man 7 epoll`、`man 2 mmap`）、CMake 官方教程、cppreference
