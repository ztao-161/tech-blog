---
title: select、poll、epoll 对比与资料导读
categories: 操作系统
cover: /img/covers/repost-demo.svg
tags:
  - IO多路复用
  - epoll
  - 转载
  - 面试
series: 操作系统与并发
interview: true
difficulty: 2
original: false
copyright_author: Linux man-pages / 社区公开技术资料
copyright_author_href: https://man7.org/linux/man-pages/man7/epoll.7.html
copyright_info: 本文为公开技术资料的精选导读与本站补充，核心定义以官方 man-page 为准；引用内容版权归原作者所有。
abbrlink: 14370
date: 2026-12-26 10:00:00
copyright_url: https://man7.org/linux/man-pages/man7/epoll.7.html
---

{% repost Linux man-pages / 社区公开资料 https://man7.org/linux/man-pages/man7/epoll.7.html Linux man-pages 与社区文档 精选导读 %}

`select`、`poll`、`epoll` 是面试里出现频率最高的一组系统调用，网上的讲解很多，但不少把它们写成「一代比一代快」的升级史，选型时就容易选错。这篇导读不重复讲 epoll 的原理和代码（那部分在站内的 [epoll 原理与事件循环](/os/epoll-eventloop/)），只做三件事：说清三种接口为什么会并存，用一张表和一张流程图回答「怎么选」，再把官方资料逐份说明讲什么、谁该读、重点看哪里。读完需要的前置知识只有一点：知道文件描述符和阻塞式 `read` 是怎么回事。

## 1. 为什么会有三种接口

三者解决的是同一个问题：一个线程要同时等待多个文件描述符，任何一个就绪就去处理，又不想为每个描述符开一个线程。差别在于这个「等待」是怎么实现的。

`select` 出现在 1983 年的 4.2BSD，是最早的通用方案。它用三个位图（`fd_set`）分别表示「关心可读、可写、异常」的描述符集合，调用时把集合整个交给内核，返回时内核把集合改成「哪些已经就绪」。位图的大小在编译时就固定为 `FD_SETSIZE`，glibc 里是 1024，这是它最著名的限制。

`poll` 来自 System V，后来和 `select` 一起进入了 POSIX。它把位图换成了 `struct pollfd` 数组，每个元素写明「哪个 fd、关心什么」，返回后在同一个元素里填上「发生了什么」。数组要多大就有多大，1024 的上限没有了，但每次调用仍然要把整个数组传给内核、内核仍然要把每个 fd 检查一遍。

`epoll` 是 Linux 在 2.5.44 开发版中引入、到 2.6 系列稳定下来的接口，针对的正是前两者「每次调用都遍历全部 fd」这一点。连接数上万而同一时刻活跃的只有少数时，`select` 和 `poll` 的大多数工作都是白费的。epoll 的做法是把「注册」和「等待」拆开：注册只在 `epoll_ctl` 时做一次，之后 `epoll_wait` 只返回已经就绪的描述符。代价是它只能用在 Linux 上，Windows、macOS 各有自己的方案（IOCP、kqueue），所以跨平台的网络库内部仍然要同时实现几套后端。

三种接口今天都在被使用：`select`、`poll` 靠可移植性活在每个平台的兼容层里，`epoll` 则是 Linux 上高并发服务器和网络库的默认选择。它们是互补关系，而不是新接口取代旧接口。

## 2. 三者对比表

| 对比维度 | `select` | `poll` | `epoll` |
| --- | --- | --- | --- |
| fd 数量限制 | `FD_SETSIZE`，glibc 默认 1024 | 没有硬上限，受内存限制 | 没有硬上限，受 `/proc/sys/fs/epoll/max_user_watches` 限制 |
| 每次调用是否要重复传入 | 是，三个 `fd_set` 每次都要重新填写 | 是，整个 `pollfd` 数组每次都传入 | 否，fd 只在 `epoll_ctl` 时注册一次，`epoll_wait` 只需传一个接收结果的数组 |
| 返回后如何知道哪些 fd 就绪 | 遍历 `fd_set`，用 `FD_ISSET` 逐个检查 | 遍历数组，检查每个元素的 `revents` | 结果数组里只有就绪的 fd，返回值就是条数 |
| 内核每次调用的工作量 | 与集合大小成正比 | 与数组大小成正比 | 与就绪 fd 数量成正比，与注册总数无关 |
| 超时精度 | 微秒（`struct timeval`） | 毫秒 | 毫秒；`epoll_pwait2` 为纳秒（Linux 5.11 起） |
| 是否支持边缘触发 | 否 | 否 | 是，`EPOLLET` |
| 可移植性 | POSIX，Windows Winsock 也提供 | POSIX，Windows 的 `WSAPoll` 用法相近 | 仅 Linux |

返回值的约定三者是一致的：正数表示就绪的 fd 个数（epoll 是写入结果数组的事件条数），0 表示超时，-1 表示出错并设置 errno。出错时要看的错误码也差不多：`EINTR` 表示被信号处理函数打断，重新调用即可，不是真正的错误；`EINVAL` 通常是参数不合法，例如 `select` 的 `nfds` 超过了进程允许打开的 fd 数；`EFAULT` 表示传入的数组不可写。真正影响程序结构的是「每次调用是否重复传入」这一行：用 `select` 或 `poll` 时，程序要自己维护一份完整的 fd 列表，每次等待前重新组装参数，连接的增删只改这份列表，不涉及系统调用；用 epoll 时这份列表在内核里，增删连接各多一次 `epoll_ctl`。连接频繁建立和断开的服务，要把这部分开销也算进去。

关于超时精度要补充一句：三者的精度都是「不早于指定时间」，实际何时返回还取决于内核定时器的粒度和系统负载，写程序时不要把超时当成精确的计时工具。

`epoll` 多出来的两个标志也值得在这里提一下。`EPOLLET` 让事件只在状态变化时上报一次，能减少重复通知，代价是必须配合非阻塞 fd 并一次把数据读到 `EAGAIN`，这一点在主文章里有代码演示。`EPOLLONESHOT` 让事件被取走后屏蔽该 fd，直到重新武装，是多线程共享一个 epoll 实例时的常用手段。

## 3. 怎么选：一张决策图

{% mermaid %}
flowchart TD
    A["需要同时等待多个 fd"] --> B{"程序要在 Linux 以外的平台运行？"}
    B -->|是| C{"fd 数量可能超过 1024？"}
    C -->|否| D["select 或 poll<br/>poll 没有 1024 上限，写起来也更省事"]
    C -->|是| E["poll，或者直接用跨平台库<br/>libevent / libuv / asio"]
    B -->|否，只在 Linux| F{"fd 很多而同时活跃的很少？<br/>例如上万条长连接"}
    F -->|是| G["epoll，默认水平触发"]
    F -->|否| H["poll 和 epoll 都可以<br/>按团队熟悉的写法选"]
    G --> I{"还需要磁盘文件的异步 I/O<br/>或想进一步减少系统调用？"}
    I -->|是| J["了解 io_uring"]
    I -->|否| K["epoll 就够了"]
    H --> K
    D --> K
    E --> K
    K --> L["无论选哪种<br/>都要把 fd 设为非阻塞并处理 EINTR"]
{% endmermaid %}

图里有两处判断容易被跳过。第一处是「fd 数量可能超过 1024」：很多程序在开发时只有几个连接，上线后连接数才涨上来，等到有 fd 超过 1024 时再改就晚了：`FD_SET` 不会检查上限，超出范围的 fd 会让它写到 `fd_set` 之外的内存，这类问题很难定位。第二处是「fd 很多而同时活跃的很少」：epoll 的优势来自只处理就绪的 fd，如果几十个 fd 个个都很活跃，`poll` 一次调用就够了，epoll 反而多出几次 `epoll_ctl`。

几个在面试和选型里反复出现的问题，答案都和这张图对应：

- epoll 一定比 poll 快吗？不一定。只有少量 fd 且大部分活跃时，两者差距很小；fd 多而活跃比例低时，epoll 的优势才明显。
- 边缘触发比水平触发好吗？边缘触发减少了重复上报，但要求非阻塞 fd 加循环读到 `EAGAIN`，写错就会漏数据。没有实测表明水平触发成为瓶颈之前，用默认的水平触发。
- io_uring 会取代 epoll 吗？两者的模型不同：epoll 只负责「通知就绪」，读写仍是同步调用；io_uring 把读写请求本身也异步化，还能覆盖普通文件。新项目可以评估 io_uring，但 epoll 在未来很长时间里仍然是理解 Linux 事件循环的基础，站内的 [io_uring 与 epoll 对比导读](/os/epoll-io-uring-guide/) 可以作为延伸阅读。

## 4. 导读清单

下面几份资料都来自 Linux man-pages 项目和内核文档，作者与出处信息以文末列表为准。建议的阅读顺序是 `poll(2)`、`epoll(7)`、`select(2)`：`poll(2)` 最短，能把「传入一组 fd、返回后看 revents」的模型建立起来；`epoll(7)` 是这几份里唯一讲内部结构的文档；`select(2)` 放在最后，因为它的接口最别扭，有了前两份的对照更容易看出它的限制。

**[`poll(2)`](https://man7.org/linux/man-pages/man2/poll.2.html)**：`struct pollfd` 的三个字段、`events` 里可以填的标志、`revents` 里可能出现的标志，以及 `ppoll` 如何在等待期间替换信号掩码。适合第一次接触多路复用的人，也适合读 libevent、libuv 这类跨平台库源码的人，它们在很多平台上就是用 `poll` 实现等待的。读的时候重点看两点：`POLLERR`、`POLLHUP` 这类标志只会出现在 `revents` 里，不需要也不应该在 `events` 中请求，这和 epoll 对 `EPOLLERR`、`EPOLLHUP` 的处理是一致的；`POLLRDHUP` 是 Linux 特有的扩展，用来在对端关闭写端时收到通知，需要定义 `_GNU_SOURCE`。

**[`epoll(7)`](https://man7.org/linux/man-pages/man7/epoll.7.html)**：三份手册里信息量最大的一份，讲 epoll 实例的内部结构（兴趣列表与就绪链表）、水平触发与边缘触发的语义差别，附一个边缘触发的示例程序，最后是一组问答。适合已经会调用三个系统调用、想弄清语义细节和边界情况的人。读的时候不要跳过最后的问答部分，其中「关闭 fd 后它何时从 epoll 中移除」「同一个 fd 能否被多个 epoll 实例监视」「epoll 实例本身能否被 poll」这几问，对应的都是线上事故的高发点。示例程序里对 `EAGAIN` 和 `EINTR` 的处理方式也值得逐行看一遍。

**[`select(2)`](https://man7.org/linux/man-pages/man2/select.2.html)**：`fd_set` 的四个操作宏、三个集合参数的含义、返回值，以及 `pselect` 与 `select` 的差别。适合维护老代码、或者需要写跨 Windows 兼容层的人。读的时候重点看手册末尾的注意事项：Linux 上 `select` 会把 `timeout` 改写成剩余时间，所以每次调用前都要重新填写；`pselect` 解决的是「检查信号标志之后、进入等待之前收到信号」的竞态，理解了这一点再看 `ppoll` 和 `epoll_pwait` 就很自然了。

**[`select_tut(2)`](https://man7.org/linux/man-pages/man2/select_tut.2.html)**：`select(2)` 的教程版，用一个完整的示例程序演示用法，末尾列了一份「常见错误」清单。适合刚写完第一个 `select` 程序、想核对写法的人。重点看那份清单：不要给 `select` 设固定的短超时然后空转、返回后要重新填充所有集合、`read`、`write` 和 `select` 都可能返回 `EINTR`、非阻塞 fd 要处理 `EAGAIN`。这几条对 `poll` 和 `epoll` 同样适用，是整个多路复用编程里出错最多的地方。

**[Linux kernel epoll 文档](https://docs.kernel.org/filesystems/epoll.html)**：原出处记录的内核文档链接。核对时这个地址返回 404，这里按原样保留作为出处，不作为阅读入口。想看内核侧的实现说明，直接读源码树中 `fs/eventpoll.c` 文件开头的注释，那里对兴趣列表、就绪链表和 `ep_poll_callback` 的描述比任何二手资料都准确。

读完这几份资料，再把站内主文章 [epoll 原理与事件循环](/os/epoll-eventloop/) 里的 echo 服务器自己写一遍，从 `poll` 版本改到 `epoll` 水平触发、再改到边缘触发，三种接口的差别就不再是表格里的文字，而是手上的记忆。

## 5. 参考与出处

- [`epoll(7)` Linux man-pages](https://man7.org/linux/man-pages/man7/epoll.7.html)
- [`select(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/select.2.html)
- [`select_tut(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/select_tut.2.html)
- [`poll(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/poll.2.html)
- [Linux kernel epoll 文档](https://docs.kernel.org/filesystems/epoll.html)
