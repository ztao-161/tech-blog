---
title: 从 epoll 到 io_uring：Linux 异步 IO 接口演进导读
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

> **导读**：这篇文章把 `select/poll/epoll` 与较新的 `io_uring` 放在同一条“异步 IO 演进线”上理解。面试中不仅要回答 epoll 的红黑树和就绪链表，还要能说明它为什么仍然需要多次系统调用，以及 `io_uring` 通过共享环形队列解决了什么问题。

## 1. 从同步阻塞到多路复用

早期网络服务器通常采用“一个连接一个线程”或“一个连接一个进程”。连接数少时简单直接，但连接数达到十万、百万级后，线程栈、调度和内存成本会迅速上升。

`select` 和 `poll` 允许一个线程同时监视多个 fd：

- 调用时传入关注的 fd 集合；
- 内核返回就绪集合；
- 用户态遍历集合处理事件。

它们的主要瓶颈是每次调用都要把集合拷贝到内核，并在线性扫描中检查所有 fd。

## 2. epoll 的关键改进

`epoll` 把“注册关注”和“等待就绪”拆开：

```text
epoll_create
  → epoll_ctl 注册 fd
  → epoll_wait 只取就绪事件
```

内核在 fd 状态变化时把对应 epitem 放入就绪链表，因此 `epoll_wait` 不需要遍历全部连接。LT 与 ET 的区别、非阻塞 IO、惊群和 `epoll_wait` 唤醒机制是高频追问点。

## 3. epoll 还没有解决的问题

epoll 主要解决“哪些 fd 就绪”，但一次完整 IO 往往仍需要：

1. `epoll_wait` 返回；
2. 用户态调用 `read/write`；
3. 数据拷贝和业务处理；
4. 再次等待下一次事件。

对于磁盘 IO、网络收发包和高频小 IO，系统调用上下文切换、数据拷贝以及多次提交/等待仍可能成为瓶颈。

## 4. io_uring 的思路

`io_uring` 使用内核与用户态共享的提交队列和完成队列：

- SQ（Submission Queue）：用户态提交 IO 请求；
- CQ（Completion Queue）：内核发布完成事件；
- 用户可以批量提交请求，减少系统调用次数；
- 支持网络、文件、磁盘、超时、缓冲区注册等多种操作。

它不只是“新一代 epoll”，而是一套统一异步 IO 接口。但学习时应关注内核版本、文件系统支持、内存安全和实际 benchmark，不要把它理解成“任何场景都更快”。

## 5. 与 Qt / Android 事件循环的关系

虽然 `io_uring` 主要面向 Linux IO 引擎，应用框架的事件循环思想仍一致：

```text
等待事件 → 批量处理 → 完成回调 → 继续调度
```

Qt 的平台事件分发器和 Android `Looper` 关注的是“事件与消息调度”，epoll/io_uring 关注的是“fd/IO 完成通知与请求提交”。理解二者的层级差异，能避免把事件循环和 IO 多路复用混为一谈。

## 6. 面试追问链

1. **epoll 一定比 select 快吗？** 高连接、低活跃比例场景优势明显；少量 fd 时优势不一定显著。
2. **ET 模式为什么必须非阻塞？** 一次通知后可能还有数据，阻塞读可能让线程卡住，且无法判断是否读完。
3. **io_uring 如何减少系统调用？** 通过共享 ring 批量提交和收割完成事件，必要时可用 SQ polling。
4. **io_uring 能完全替代 epoll 吗？** 不能简单替代；事件通知、定时器、信号和传统 fd 模型仍有各自适用场景。
5. **如何验证性能结论？** 用 `perf`、`strace`、`bpftrace` 或压测工具对比 syscall 数、CPU、延迟和吞吐，而不是只记结论。

## 7. 我的补充：技术选型边界

- 学习和维护跨平台 GUI 程序时，优先理解 Qt 事件循环与平台后端抽象；
- 编写 Linux 高并发网络服务时，应深入 epoll 的 LT/ET、惊群、Reactor 和线程池模型；
- 评估 `io_uring` 时，需要结合内核版本、内核安全性、文件系统和业务 IO 模式做实测；
- 无论接口如何演进，“生产者—消费者队列 + 完成通知 + 回调调度”仍然是核心思想。

## 8. 参考资料与原文入口

- [`epoll(7)` Linux man-pages](https://man7.org/linux/man-pages/man7/epoll.7.html)
- [`io_uring_setup(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/io_uring_setup.2.html)
- [Jens Axboe：Efficient IO with io_uring](https://kernel.dk/io_uring.pdf)
- [Linux Kernel Documentation：io_uring](https://docs.kernel.org/io_uring/index.html)
