---
title: io_uring 与 epoll 对比导读
categories: 转载精选
cover: /img/covers/epoll-io-uring.svg
tags:
  - IO多路复用
  - epoll
  - io_uring
  - 异步IO
  - 转载
series: 操作系统与并发
interview: true
difficulty: 3
original: false
copyright_author: Linux man-pages / Jens Axboe 等公开技术资料
copyright_author_href: 'https://man7.org/linux/man-pages/man7/epoll.7.html'
copyright_url: 'https://man7.org/linux/man-pages/man7/epoll.7.html'
copyright_info: 本文为公开技术资料的精选导读与本站补充，核心定义以官方 man-page 和内核文档为准；引用与链接版权归原作者所有。
abbrlink: 46262
date: 2026-12-26 15:00:00
---

{% repost Linux man-pages / Jens Axboe 等公开资料 https://man7.org/linux/man-pages/man7/epoll.7.html 官方手册与内核资料 转载精选·导读 %}

> **导读**：epoll 和 io_uring 经常被放在一起比较，其实两者的分工不同。epoll 告诉你哪些 fd 可以读写，读写动作仍由你的代码调用 read、write 完成；io_uring 让你把要做的事直接交给内核，再从共享队列里取回结果。这篇导读讲清这层差别，给出对比表和一张选型流程图，并说明几份公开资料各自讲什么、按什么顺序读。

这篇文章解决两个问题：epoll 已经能满足大多数网络服务，内核为什么还要做 io_uring；手头的几份公开资料，先读哪一份、重点读哪里。读完之后，你能对着内核版本和运行环境判断一个项目该用哪种接口，也能说清两者在一次 IO 中各自负责的部分。前置知识是会用 epoll 写出简单的事件循环，知道非阻塞 fd 和 EAGAIN 的含义。select、poll、epoll 之间的比较在站内的[《select、poll、epoll 对比与资料导读》](/os/repost-demo/)里已经讲过，epoll 的 LT/ET 与事件循环的写法见[《epoll 原理与事件循环》](/os/epoll-eventloop/)，这里不再重复。

## 一次 IO 的两条路径

epoll 解决的是“同时等待很多 fd”，io_uring 解决的是“提交 IO 和取回结果都要进出内核”。两者不是新旧替代关系，各自省掉的开销也不在同一处。先看同一个读请求在两种接口下分别经过哪些步骤。

{% mermaid %}
flowchart LR
    E1["epoll_ctl 注册 fd 与关注的事件"] --> E2["epoll_wait 取回就绪的 fd"]
    E2 --> E3["应用调用 read 或 write"]
    E3 -->|"下一轮"| E2
    U1["应用填写 SQE，放入提交队列"] --> U2["io_uring_enter 通知内核"]
    U2 --> U3["内核执行 IO"]
    U3 --> U4["结果作为 CQE 写入完成队列"]
    U4 --> U5["应用直接读取完成队列"]
{% endmermaid %}

上半条路径有三种系统调用：epoll_ctl、epoll_wait、read 或 write。epoll 把注册和等待拆开，每个 fd 只注册一次，等待只返回就绪的 fd，开销主要和就绪的数量相关，不随被监视的 fd 总数增长。但“就绪”只说明此刻可以读写，数据仍然要应用自己调用 read 或 write 去搬，这一步没有省掉。

下半条路径里，应用把请求写进共享内存中的提交队列（Submission Queue，简称 SQ），每个请求是一项 SQE（Submission Queue Entry）。io_uring_enter 通知内核来取请求，内核执行完把结果写进完成队列（Completion Queue，简称 CQ），每一项叫 CQE（Completion Queue Event）。应用读取 CQ 不需要系统调用，因为这块内存由双方共享。

## epoll 之后为什么还需要 io_uring

原因有三点：系统调用本身有成本；epoll 只覆盖“等”，不覆盖“做”；io_uring 提供了提交后即可返回的异步模型。下面分别说明。

### 每次系统调用都是一笔固定开销

一次系统调用要保存现场、切换到内核态再返回，单次开销通常在亚微秒到几微秒之间，具体和 CPU、内核配置有关，开启侧信道缓解后会更高。单次看并不大，问题在次数。epoll 模型下，每个就绪的 fd 至少对应一次 read 或 write，小包、高请求率的场景里，系统调用的次数与请求数成正比。Jens Axboe 在设计文档里给出的背景是：存储设备已经进入亚 10 微秒延迟、极高 IOPS 的范围，传统接口在这样的设备面前开始显得吃力。

select 和 poll 每次调用都要把整个 fd 集合拷进内核再线性扫描，epoll 去掉了这一部分，但没有去掉每个请求上的 read 和 write。

### epoll 只负责等，做 IO 的仍是应用

epoll_wait 返回的是一个就绪列表。接下来读多少、写多少、遇到 EAGAIN 怎么办，都要应用自己处理。这叫就绪通知：内核只报告状态，动作由应用发起。它带来两个限制。

一是就绪不等于一次读完。非阻塞 fd 上的 read 可能只返回部分数据，也可能返回 EAGAIN，应用要记录进度并重新等待。LT 与 ET 的差别、ET 模式下循环读写到 EAGAIN 的要求，都围绕这一点展开。

二是 epoll 只接受支持 poll 的 fd。socket、pipe、eventfd、timerfd 都可以，普通文件不行，epoll_ctl 会返回 EPERM。磁盘文件的读写因此缺少合适的异步接口：缓冲读写只能靠线程池模拟，Linux 原生 aio 又只对 O_DIRECT 生效。

### io_uring 把提交和完成都放进共享内存

io_uring 用两个环形队列通信，队列所在的内存在应用和内核之间共享。提交时应用是生产者，内核是消费者；完成时反过来。应用把请求填进 SQ 后调用 io_uring_enter，调用返回时请求未必已经完成，应用能继续做别的事，这是它被称作异步接口的原因。内核每完成一个请求，就往 CQ 里放一个 CQE。应用从 CQE 的 res 字段读取结果：读写类请求成功时是传输的字节数，失败时是负的 errno 值。异步接口不使用全局的 errno 变量，结果跟着每个请求走。

{% mermaid %}
sequenceDiagram
    participant App as 应用
    participant SQ as 提交队列 SQ
    participant K as 内核
    participant CQ as 完成队列 CQ
    App->>SQ: 填写 SQE，更新队列尾指针
    App->>K: io_uring_enter，告知有新请求
    K->>CQ: 执行完成，写入 CQE
    App->>CQ: 直接读取 CQE，检查 res 字段
{% endmermaid %}

两个细节容易读漏。io_uring_enter 可以在一次调用里既提交请求又等待完成，是否等待由 flags 里的 IORING_ENTER_GETEVENTS 决定；不等待的话，之后直接查看 CQ 就能拿到已完成的结果。请求默认不保证完成顺序，先提交的请求可能后完成，需要顺序时用 IOSQE_IO_LINK 或 IOSQE_IO_DRAIN 表达依赖。

最基本的入口是三个系统调用。下面的签名按手册页的 SYNOPSIS 原样抄录，后面附上 liburing 里最常用的两个函数：

```c
#include <liburing.h>

/* 创建实例：entries 是提交队列的深度，params 用来传入配置并带回队列信息 */
int io_uring_setup(u32 entries, struct io_uring_params *params);

/* 提交请求，可选地等待完成
 * fd           io_uring_setup 返回的文件描述符
 * to_submit    本次提交的 SQE 数量
 * min_complete 至少等待多少个完成事件
 * flags        控制本次调用的行为，IORING_ENTER_GETEVENTS 表示等待完成事件
 * sig          非空时在等待期间临时替换信号掩码，用法与 pselect 类似 */
int io_uring_enter(unsigned int fd, unsigned int to_submit,
                   unsigned int min_complete, unsigned int flags,
                   sigset_t *sig);

/* 注册文件、缓冲区等资源，减少每个请求重复的内核开销 */
int io_uring_register(unsigned int fd, unsigned int opcode,
                      void *arg, unsigned int nr_args);

/* liburing：创建实例并映射共享队列 */
int io_uring_queue_init(unsigned entries, struct io_uring *ring, unsigned flags);

/* liburing：提交已填好的 SQE，返回本次提交的数量，失败时返回负的 errno */
int io_uring_submit(struct io_uring *ring);
```

签名于 2026-12-26 核对。三个系统调用取自 man7.org 上的 io_uring_setup(2)、io_uring_enter(2)、io_uring_register(2)，这些页面由 liburing 官方仓库的手册页生成，页面标注的仓库快照日期是 2026-12-11。两个 liburing 函数取自该仓库 master 分支的 src/include/liburing.h 与 man/io_uring_queue_init.3、man/io_uring_submit.3，仓库的最新发布版本是 liburing-2.15。

## epoll 与 io_uring 的对比

两者的差别集中在六个方面，整理成下表。“是否需要系统调用”一行只统计 IO 路径上的调用，不含初始化。

| 对比项 | epoll | io_uring |
| --- | --- | --- |
| 提交方式 | 用 epoll_ctl 注册 fd 与关注的事件，之后只需等待 | 应用把请求填成 SQE 放进共享的 SQ，调用 io_uring_enter 通知内核；开启 SQPOLL 后由内核线程主动取请求 |
| 完成通知方式 | epoll_wait 返回就绪的 fd 列表，属于就绪通知 | 内核把带有结果码的 CQE 写进共享的 CQ，属于完成通知 |
| 是否需要系统调用 | 每次等待调用一次 epoll_wait，每个就绪 fd 的读写另需 read、write 等调用 | 提交时调用 io_uring_enter，一次可以提交一批；读取完成结果不需要；开启 SQPOLL 后提交通常也不需要 |
| 支持的 IO 类型 | 支持 poll 的 fd，例如 socket、pipe、eventfd、timerfd；不支持普通文件 | 文件读写与同步、打开关闭、socket 操作、poll、超时等，具体操作码随内核版本增加 |
| 编程复杂度 | 三个系统调用加非阻塞 fd 上的状态机，资料多，调试工具成熟 | 要管理环形队列、SQE 的生命周期和完成顺序，一般借助 liburing |
| 内核版本要求 | Linux 2.6 起可用，epoll_pwait、epoll_create1、epoll_pwait2 分别在 2.6.19、2.6.27、5.11 加入 | Linux 5.1 引入，网络等操作码在后续版本陆续加入 |

内核版本一行的数字需要说明来源。epoll 方面，man-pages 6.20 各页的 HISTORY 小节把 epoll(7) 记为 Linux 2.5.44，把 epoll_create、epoll_ctl、epoll_wait 记为 Linux 2.6。io_uring 方面，Linux 5.1 的 include/uapi/linux/io_uring.h 只定义了 8 个操作码，即 NOP、READV、WRITEV、FSYNC、READ_FIXED、WRITE_FIXED、POLL_ADD、POLL_REMOVE；到 5.6，头文件里的操作码增至 30 个，ACCEPT、CONNECT、SEND、RECV、OPENAT、CLOSE 都已出现。所以“内核 5.1 以上支持 io_uring”只说明接口存在，具体能用哪些操作，要看所用内核的头文件或 io_uring_enter(2) 手册页。

io_uring 也能承担“等”的角色：IORING_OP_POLL_ADD 对一个 fd 做一次性的 poll，设置 IORING_POLL_ADD_MULTI 后可以重复触发。只把它当多路复用器用，省下的是 epoll_wait 这一类调用，每个请求上的 read 和 write 仍然要自己做，收益有限。

## 什么场景该用哪个

判断的依据有三个：IO 类型、瓶颈位置、运行环境。下图把这三步画在一起。

{% mermaid %}
flowchart TD
    START["要处理的 IO 类型"] -->|"普通文件的读写"| NOEP["epoll 用不了"]
    NOEP --> ENV1{"内核 5.1 及以上，且可以引入新依赖"}
    ENV1 -->|"是"| USE1["io_uring，建议通过 liburing 使用"]
    ENV1 -->|"否"| POOL["同步读写加线程池"]
    START -->|"socket、pipe 等 fd"| NET{"系统调用开销是否已是瓶颈"}
    NET -->|"没测量过，或不是"| EP["epoll 加非阻塞 fd"]
    NET -->|"是"| ENV2{"运行环境允许使用 io_uring"}
    ENV2 -->|"是"| USE2["io_uring，批量提交并从 CQ 收割"]
    ENV2 -->|"否"| KEEP["留在 epoll，先减少每个请求的调用次数"]
{% endmermaid %}

第一个分叉最容易被忽略。读写普通文件的服务用不了 epoll，过去的做法是开线程池，把阻塞的 pread、pwrite 交给工作线程。io_uring 给出了另一条路：直接把文件读写提交给内核。Jens Axboe 的文档提到，缓冲读命中页缓存时，提交调用返回后完成事件已经在 CQ 里，省掉了线程之间的切换。

第二个分叉要靠测量。用 strace -c 统计一轮压测中的系统调用次数和耗时占比，如果 epoll_wait、read、write 合计占用的 CPU 很低，换接口不会有明显收益，瓶颈在别处。

第三个分叉取决于运行环境，下一节展开。

## 上线前先确认环境

io_uring 能不能用，不只取决于内核版本号，还有几件事要确认。

先看内核版本。有的长期支持版本仍基于 4.x 内核，其中没有 io_uring。基于 5.4 这类早期 5.x 的版本虽然有 io_uring，但缺少后续版本才加入的操作码。

还要确认运行环境有没有额外限制。较新的内核提供了 /proc/sys/kernel/io_uring_disabled 开关：值为 2 时所有进程都不能创建 io_uring 实例，值为 1 时只有持有 CAP_SYS_ADMIN 或属于 io_uring_group 的进程可以，这是 io_uring_setup(2) 手册页对 EPERM 的说明。容器环境可能另有系统调用过滤策略，不能只看宿主机的内核版本。创建实例失败时，ENOSYS 表示内核没有这个系统调用，EPERM 表示被权限或开关拦住。

剩下的工作是实测。至少对比每秒系统调用次数、CPU 占用和延迟分布。不要直接引用别人的性能数字，Jens Axboe 在文档里也注明，其中的数字主要用于观察相对差异。

SQPOLL 经常被当成自动加速的开关。它让一个内核线程持续检查提交队列，应用提交请求不再需要系统调用。代价是独占一个内核线程；线程空闲一段时间后会休眠，应用要带 IORING_ENTER_SQ_WAKEUP 调用 io_uring_enter 才能唤醒它；权限不足时 io_uring_setup 会返回 EPERM。手册页的建议是按具体场景评估是否开启。

## 几个容易混淆的地方

**说 epoll 是异步 IO，不准确。** epoll_wait 是同步调用，返回的是 fd 的就绪状态，随后的 read、write 也是同步调用。异步指发起后不必等待完成，epoll 模型里没有哪一步具备这个性质。

**epoll 不一定比 select 快。** 差别在于每次调用是否要拷贝并扫描整个集合。被监视的 fd 很多而同时就绪的很少时，epoll 的优势明显；fd 本来就很少时，两者差距不大。

**ET 模式要配合非阻塞 fd。** 一次通知后可能还有数据没读完，需要循环读到 EAGAIN。换成阻塞 fd，读到没有数据时线程会卡在那里。

**事件循环和 IO 多路复用不是一回事。** Qt 的事件循环、Android 的 Looper 做的是消息与回调的调度，epoll、io_uring 处理的是 fd 的就绪和 IO 的执行。前者建立在后者之上，常见的实现是事件循环内部用 epoll 等待 fd，再把结果转成回调。

**io_uring 不会让所有程序都变快。** 它减少的是系统调用次数和请求在内核与应用之间的拷贝。瓶颈在磁盘、网络或业务逻辑上时，换接口没有帮助。

## 导读清单：这几份资料怎么读

建议的顺序是：用 epoll(7) 补齐就绪通知的细节，读 Jens Axboe 的设计文档理解 io_uring 为什么设计成两个环，再用 io_uring(7) 和 io_uring_setup(2) 对照接口定义。io_uring_enter(2) 与 io_uring_register(2) 篇幅长，留到查具体操作码时再看。内核文档站的链接放在末尾，原因见该条的说明。

### epoll(7)：就绪通知的细节

[epoll(7)](https://man7.org/linux/man-pages/man7/epoll.7.html) 讲 epoll 的整体用法，包括水平触发与边缘触发的语义、/proc 下的调试接口、推荐用法的示例代码，以及问答和常见陷阱两部分。

它适合会用 epoll、但说不清 LT 与 ET 行为差异的读者。重点读 Level-triggered and edge-triggered 与 Possible pitfalls and ways to avoid them 两节，前者解释了 ET 模式为什么要配合非阻塞 fd，后者讨论了 ET 下的饥饿问题和使用事件缓存时的一致性问题。

### Efficient IO with io_uring：设计动机与队列模型

这是 io_uring 作者 Jens Axboe 写的[设计说明](https://kernel.dk/io_uring.pdf)，文末标注的版本是 0.4，日期 2019-10-15。内容从 Linux 原生 aio 的局限讲起，接着是新接口的设计目标、SQ 与 CQ 两个环形队列、SQE 与 CQE 的结构、请求之间的顺序控制、内存顺序、liburing 的用法，以及注册文件与缓冲区、IOPOLL、SQPOLL 等特性。

它适合想知道“为什么这样设计”、而不只想抄接口的读者。重点读第 1 章到第 4 章：第 1 章说明原生 aio 只对 O_DIRECT 异步、每次 IO 要拷贝 104 字节、至少需要两次系统调用；第 4 章解释为什么选用单生产者单消费者的环形缓冲区，以及应用与内核之间为什么需要内存屏障。

读的时候留意三点。文中的 struct io_uring_sqe 是早期的布局，当前内核头文件已经扩展过字段。全文以存储 IO 为背景，几乎没有涉及网络操作。文中的性能数字成文于 2019 年，作者自己也说明它们主要用于观察相对差异。

### io_uring(7) 与 io_uring_setup(2)：接口定义

[io_uring(7)](https://man7.org/linux/man-pages/man7/io_uring.7.html) 是总览页，分步骤描述编程模型：用 io_uring_setup 加 mmap 建立共享队列，把请求填成 SQE，调用 io_uring_enter 提交，内核把 CQE 写入 CQ，应用读取结果。它还说明了 CQE 的 res 字段约定，以及请求可能不按提交顺序完成。[io_uring_setup(2)](https://man7.org/linux/man-pages/man2/io_uring_setup.2.html) 讲创建实例时的各个标志位、返回值和错误码。

两份都适合准备动手写代码的读者。重点看 res 字段的约定，以及 SQPOLL 的说明和手册页对它的提醒。这两份页面都由 liburing 仓库的手册页生成，io_uring_setup(2) 的 SYNOPSIS 写的头文件是 liburing.h。直接调用系统调用时，struct io_uring_params 等定义在 linux/io_uring.h 中，io_uring(7) 的 SYNOPSIS 引用的也是这个头文件。

### io_uring_enter(2) 与 io_uring_register(2)：查阅用

[io_uring_enter(2)](https://man7.org/linux/man-pages/man2/io_uring_enter.2.html) 列出全部操作码以及每个操作码如何使用 SQE 的字段，部分选项还标注了引入它的内核版本。[io_uring_register(2)](https://man7.org/linux/man-pages/man2/io_uring_register.2.html) 讲注册文件、缓冲区、eventfd 等资源的方法。这两份不需要通读，写代码时对照即可。

### Linux Kernel Documentation：io_uring

原文入口是 [Linux Kernel Documentation：io_uring](https://docs.kernel.org/io_uring/index.html)，本站按原样保留了这个链接。写作时打开它返回 404，核对期间在内核文档站上也没有找到 io_uring 的入口页。如果仍然打不开，前面几份手册页已经覆盖了接口定义，liburing 仓库的 man 目录是这些手册页的源文件。

## 下一步读什么与参考资料

站内与这篇相邻的文章有两篇：[《epoll 原理与事件循环》](/os/epoll-eventloop/)讲 epoll 的内部结构和事件循环的写法，[《select、poll、epoll 对比与资料导读》](/os/repost-demo/)是 select、poll、epoll 的导读。读到 SQPOLL 独占一个内核线程时，如果不熟悉线程的开销，可以先看[《进程、线程与 IPC》](/os/process-vs-thread/)。

参考资料中前四条是原文列出的资料，后五条为本站补充：

- [`epoll(7)` Linux man-pages](https://man7.org/linux/man-pages/man7/epoll.7.html)
- [`io_uring_setup(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/io_uring_setup.2.html)
- [Jens Axboe：Efficient IO with io_uring](https://kernel.dk/io_uring.pdf)
- [Linux Kernel Documentation：io_uring](https://docs.kernel.org/io_uring/index.html)
- 本站补充：[`io_uring(7)` Linux man-pages](https://man7.org/linux/man-pages/man7/io_uring.7.html)
- 本站补充：[`io_uring_enter(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/io_uring_enter.2.html)
- 本站补充：[`io_uring_register(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/io_uring_register.2.html)
- 本站补充：[`epoll_ctl(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/epoll_ctl.2.html)
- 本站补充：[liburing，Jens Axboe 维护的 io_uring 辅助库，man 目录是手册页的源文件](https://github.com/axboe/liburing)

