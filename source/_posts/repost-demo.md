---
title: select、poll、epoll 怎么选：IO 多路复用经典资料导读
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

> **导读**：IO 多路复用是 Linux 高并发服务的基础面试题。本文不做全文搬运，而是把 `select`、`poll`、`epoll` 的数据结构、就绪检测方式和工程取舍整理成可复习的对比框架，并链接到官方手册供深入阅读。

## 1. 三类机制的定位

`select`、`poll`、`epoll` 都允许一个线程监视多个文件描述符，但它们的实现方式和适用规模不同。

| 机制 | 数据结构 | 监听上限 | 就绪检测 | 每次调用开销 |
| --- | --- | --- | --- | --- |
| `select` | 位图 `fd_set` | 默认 `FD_SETSIZE`（通常 1024） | 线性遍历 | 集合拷贝与遍历 |
| `poll` | `pollfd` 数组 | 受内存和系统配置限制 | 线性遍历 | 数组拷贝与遍历 |
| `epoll` | 内核兴趣表 + 就绪链表 | 无 `select` 式硬编码上限 | 回调驱动，只返回就绪 fd | 注册一次，就绪才返回 |

## 2. epoll 的三种关键操作

- `epoll_create`：创建 epoll 实例；
- `epoll_ctl`：注册、修改或删除关注的 fd；
- `epoll_wait`：等待并返回就绪事件。

`epoll` 支持水平触发 LT 和边缘触发 ET：

- **LT**：只要 fd 仍处于可读/可写状态，就持续通知，编程更简单；
- **ET**：只在状态变化时通知一次，通常要求非阻塞 IO，并循环读到 `EAGAIN`。

## 3. 与事件循环主线的关系

epoll 是 Redis、Netty、Qt `QEventLoop`、Android `Looper` 背后常见的事件等待机制之一，但它们处于不同层级：

- epoll 提供 fd 就绪通知；
- Qt 封装跨平台事件分发、定时器和队列事件；
- Android `Looper` 进一步管理 `Message`、Handler 和 UI 调度。

在 Windows 上，Qt 常见后端是 IOCP；macOS 上是 kqueue。理解平台差异后，就不会把 `epoll` 误认为所有 GUI 事件循环的唯一实现。

## 4. 面试高频追问

1. **为什么 epoll 适合高并发？** 注册与等待分离，内核维护就绪链表，避免每次全量扫描所有 fd。
2. **epoll 一定比 poll 快吗？** 连接数很少时，epoll 的额外结构不一定带来明显收益；高连接、低活跃比例时优势更明显。
3. **ET 模式为什么容易漏读？** 通知只触发一次，如果没有一次读到 `EAGAIN`，剩余数据可能直到下一次状态变化才被处理。
4. **如何处理惊群？** 可结合 `EPOLLEXCLUSIVE`、应用层负载均衡或多进程架构，减少多个线程同时被唤醒的开销。

## 5. 我的补充：选型与验证

- 学习通用网络编程时，先理解 `select/poll` 的统一模型，再学 `epoll` 的改进点；
- 阅读 Redis、Netty 等项目源码时，重点观察 Reactor 如何把就绪事件映射到读、写和业务回调；
- 性能结论应通过 `perf`、`strace`、压测数据验证，而不是只记住“epoll 更快”；
- 对 `io_uring` 等新接口，可以作为异步 IO 演进专题继续阅读，而不是替代基础模型。

## 6. 参考与出处

- [`epoll(7)` Linux man-pages](https://man7.org/linux/man-pages/man7/epoll.7.html)
- [`select(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/select.2.html)
- [`poll(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/poll.2.html)
- [Linux kernel epoll 文档](https://docs.kernel.org/filesystems/epoll.html)
