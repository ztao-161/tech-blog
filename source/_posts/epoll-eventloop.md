---
title: epoll 原理与事件循环
categories: 操作系统
cover: /img/covers/epoll-eventloop.svg
tags:
  - epoll
  - 事件循环
  - 面试
series: 操作系统与并发
interview: true
difficulty: 3
original: true
abbrlink: 46389
date: 2026-12-26 10:10:00
---

一个网络服务要同时照顾成百上千个连接，一个 GUI 程序要同时等 socket、定时器和用户输入，靠的都不是「每个来源开一个线程」，而是事件循环：用一次系统调用同时等待多个文件描述符（下文简称 fd），谁就绪就处理谁。在 Linux 上，这次系统调用通常就是 `epoll_wait`。这篇文章从三个系统调用和一份能编译运行的 echo 服务器出发，讲清 epoll 的内部结构、关键标志、水平触发与边缘触发的差别、多线程下的两个经典问题，再把这套「等待、分发、回调」的循环和 Qt 的 `QEventLoop` 对照起来。读完之后你应该能自己写出一个带定时器和线程唤醒的 epoll 事件循环，并能用 strace 和 /proc 排查常见的卡死与空转问题。

前置知识只有两样：会用 socket API 写 TCP 客户端和服务端；知道 `read`、`write` 返回值的含义。文中代码在 Linux 6.6 内核上用 `gcc -Wall -Wextra` 编译并做过收发验证，涉及版本差异的地方会单独注明，Qt 部分以 Qt 6 源码为例。

事件循环由三步组成：等待事件（线程挂在一次系统调用上，直到有 fd 就绪或者超时）、分发（根据返回的事件找到对应的处理者）、执行回调（`accept`、`read`、`write`，或者业务逻辑）。三步循环往复，线程没事做的时候就睡在等待调用里，不占 CPU。下面这张图是 epoll 参与时的全流程，后面各节按图中的顺序展开。

{% mermaid %}
flowchart LR
    A["epoll_create1 创建 epoll 实例"] --> B["epoll_ctl 注册 fd 与关注的事件"]
    B --> C["内核把 fd 插入红黑树<br/>并在该 fd 的等待队列上登记回调"]
    C --> D["应用调用 epoll_wait"]
    D --> E{"就绪链表为空？"}
    E -->|是| F["阻塞等待，或按 timeout 超时"]
    F --> G["fd 有数据到达<br/>内核执行回调，把该 fd 加入就绪链表"]
    G --> H["唤醒等待的线程"]
    E -->|否| H
    H --> I["把就绪事件拷贝到用户数组并返回"]
    I --> J["应用按 data 字段找到处理函数<br/>执行 accept / read / write"]
    J --> D
{% endmermaid %}

epoll 只负责图中的「等待」这一步，分发和回调是应用层自己的结构。把这三步固定成一个循环，就是各种网络库和 GUI 框架里的事件循环，第 7 节会把它和 Qt 对上。

## 1. 三个系统调用与最小 echo 服务器

epoll 的接口只有三个函数，原型如下：

```c
#include <sys/epoll.h>

int epoll_create1(int flags);
int epoll_ctl(int epfd, int op, int fd, struct epoll_event *event);
int epoll_wait(int epfd, struct epoll_event *events, int maxevents, int timeout);
```

事件用 `struct epoll_event` 描述，注册时由应用填写，返回时由内核填写：

```c
typedef union epoll_data {
    void    *ptr;     /* 最常用：指向自己的会话对象 */
    int      fd;      /* 直接存 fd 也可以 */
    uint32_t u32;
    uint64_t u64;
} epoll_data_t;

struct epoll_event {
    uint32_t     events;   /* 事件标志的按位或，如 EPOLLIN | EPOLLET */
    epoll_data_t data;     /* 内核不解释，上报时原样带回 */
};
```

`epoll_create1` 创建一个 epoll 实例，返回值是这个实例的 fd，之后两个函数都通过它操作。`flags` 只有两种取值：0，或者 `EPOLL_CLOEXEC`（exec 时自动关闭这个 fd，避免泄漏给子进程）。旧接口 `epoll_create(int size)` 的 size 参数自内核 2.6.8 起已被忽略（但仍须大于 0），新代码不要再写。

| errno | 含义 | 处理 |
| --- | --- | --- |
| `EINVAL` | flags 里有不认识的位 | 检查参数 |
| `EMFILE` / `ENFILE` | 进程或系统的 fd 数量达到上限 | 排查 fd 泄漏，见第 8 节 |
| `ENOMEM` | 内核内存不足 | 一般当作致命错误 |

`epoll_ctl` 用来增、改、删一个被监视的 fd。`op` 取 `EPOLL_CTL_ADD`、`EPOLL_CTL_MOD`、`EPOLL_CTL_DEL` 三者之一；`event` 在 ADD 和 MOD 时必须给出，DEL 时内核不读它，传 `NULL` 即可。成功返回 0，失败返回 -1 并设置 errno。

| errno | 何时出现 | 处理 |
| --- | --- | --- |
| `EBADF` | `epfd` 或 `fd` 不是有效的 fd | 检查生命周期 |
| `EEXIST` | ADD 一个已经注册过的 fd | 改用 MOD，或先 DEL |
| `ENOENT` | MOD 或 DEL 一个没注册过的 fd | 检查是否已经 DEL 过 |
| `EINVAL` | `epfd` 不是 epoll 实例，或 `op` 非法 | 检查参数 |
| `EPERM` | 目标 fd 不支持 epoll，例如普通文件 | 不要把普通文件交给 epoll，见第 6 节 |
| `ENOSPC` | 超过 `/proc/sys/fs/epoll/max_user_watches` | 检查是否有大量 fd 没清理 |
| `ELOOP` | epoll 实例互相嵌套形成环 | 检查嵌套结构 |
| `ENOMEM` | 内核内存不足 | 一般当作致命错误 |

`epoll_wait` 是真正阻塞的地方。`events` 是调用者分配的数组，`maxevents` 是数组长度，必须大于 0；`timeout` 以毫秒计，-1 表示一直等到有事件，0 表示立即返回。返回值是写进数组的事件条数，0 表示超时，-1 表示出错。返回之后，数组里只有就绪的 fd，每一条的 `events` 字段是这次上报的标志，`data` 字段就是注册时填的值。

| errno | 含义 | 处理 |
| --- | --- | --- |
| `EINTR` | 等待期间被信号处理函数打断 | 不是错误，重新调用即可 |
| `EBADF` / `EINVAL` | `epfd` 不是 epoll 实例，或 `maxevents` 不合法 | 检查参数 |
| `EFAULT` | `events` 指针不可写 | 检查数组 |

还有一个经常被忽略的点：兴趣列表为空（没有注册任何 fd）而 `timeout` 又是 -1 时，`epoll_wait` 会永远睡下去。写事件循环时如果允许「暂时没有 fd」，要给一个有限超时。

`epoll_wait` 还有两个变体，差别都在参数上：

| 接口 | 引入版本 | 与 `epoll_wait` 的差别 | 用途 |
| --- | --- | --- | --- |
| `epoll_wait` | Linux 2.6 | 超时单位为毫秒，无法在等待期间临时替换信号掩码 | 一般场景 |
| `epoll_pwait` | Linux 2.6.19 | 多出 `sigmask` 参数：等待期间原子地替换线程的信号掩码，返回后恢复 | 需要「等到事件或某个信号」而不丢失信号 |
| `epoll_pwait2` | Linux 5.11 | 超时改为 `struct timespec *`，精度到纳秒（实际会向上取整到系统时钟粒度）；`timeout` 传 `NULL` 表示无限等待 | 需要亚毫秒超时的场合 |

`epoll_pwait` 解决的是一个经典竞态：程序先检查「信号处理函数是否设置过标志」，再进入等待。如果信号恰好落在检查之后、等待之前，等待就不会被打断，这个事件永久丢失。把「解除信号屏蔽」和「进入等待」合成一步，中间就不存在这个窗口。`pselect`、`ppoll` 解决的是同一个问题。

### 1.1 最小 echo 服务器（水平触发）

下面的程序监听一个端口，把每个客户端发来的数据原样写回。它分三段：基础函数、连接处理、主循环。

```c
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <unistd.h>

#define MAX_EVENTS 64
#define BUF_SIZE    4096

/* 把 fd 设为非阻塞：先读出已有标志，再加上 O_NONBLOCK 写回 */
static int set_nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

/* 创建监听 socket，绑定端口并开始监听 */
static int create_listener(int port) {
    int lfd = socket(AF_INET, SOCK_STREAM, 0);
    if (lfd < 0) { perror("socket"); return -1; }
    int one = 1;
    setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);   /* 方便重启 */
    struct sockaddr_in addr = {0};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons((uint16_t)port);
    if (bind(lfd, (struct sockaddr *)&addr, sizeof addr) < 0 ||
        listen(lfd, 1024) < 0) {
        perror("bind/listen"); close(lfd); return -1;
    }
    set_nonblock(lfd);
    return lfd;
}
```

```c
/* 关闭连接：先从 epoll 注销，再 close。注销不是必须的，但能让意图更清楚 */
static void close_conn(int epfd, int cfd) {
    epoll_ctl(epfd, EPOLL_CTL_DEL, cfd, NULL);
    close(cfd);
}

/* 把 len 字节全部写完；对端关闭或出错就放弃。示例不处理发送缓冲区满的情况 */
static void write_all(int fd, const char *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t w = send(fd, buf + off, len - off, MSG_NOSIGNAL);
        if (w < 0) {
            if (errno == EINTR) continue;
            return;
        }
        off += (size_t)w;
    }
}

/* 处理一个客户端连接的可读事件 */
static void handle_client(int epfd, int cfd, uint32_t revents) {
    if (revents & (EPOLLHUP | EPOLLERR)) { close_conn(epfd, cfd); return; }
    if (!(revents & EPOLLIN)) return;
    char buf[BUF_SIZE];
    for (;;) {
        ssize_t r = read(cfd, buf, sizeof buf);
        if (r > 0) { write_all(cfd, buf, (size_t)r); continue; }
        if (r == 0) { close_conn(epfd, cfd); return; }   /* 对端正常关闭 */
        if (errno == EAGAIN || errno == EWOULDBLOCK) return;   /* 内核缓冲区暂时没数据 */
        if (errno == EINTR) continue;
        close_conn(epfd, cfd); return;                     /* 其他错误直接断开 */
    }
}
```

```c
/* 监听 socket 可读：循环 accept，直到暂时没有新连接 */
static void handle_accept(int epfd, int lfd) {
    for (;;) {
        int cfd = accept4(lfd, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
        if (cfd < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) return;   /* 接完了 */
            if (errno == EINTR) continue;
            perror("accept4"); return;
        }
        /* data.fd 存的就是连接 fd，epoll_wait 返回后靠它区分连接 */
        struct epoll_event cev = { .events = EPOLLIN | EPOLLRDHUP, .data.fd = cfd };
        if (epoll_ctl(epfd, EPOLL_CTL_ADD, cfd, &cev) < 0) {
            perror("epoll_ctl ADD"); close(cfd);
        }
    }
}

int main(int argc, char **argv) {
    int port = argc > 1 ? atoi(argv[1]) : 9000;
    int lfd = create_listener(port);
    if (lfd < 0) return 1;

    int epfd = epoll_create1(EPOLL_CLOEXEC);          /* 创建 epoll 实例 */
    if (epfd < 0) { perror("epoll_create1"); return 1; }

    struct epoll_event ev = { .events = EPOLLIN, .data.fd = lfd };
    if (epoll_ctl(epfd, EPOLL_CTL_ADD, lfd, &ev) < 0) {
        perror("epoll_ctl ADD listener"); return 1;
    }

    struct epoll_event events[MAX_EVENTS];
    for (;;) {
        int n = epoll_wait(epfd, events, MAX_EVENTS, -1);   /* -1：一直等到有事件 */
        if (n < 0) {
            if (errno == EINTR) continue;                   /* 被信号打断，重新等待 */
            perror("epoll_wait"); break;
        }
        for (int i = 0; i < n; ++i) {
            if (events[i].data.fd == lfd) handle_accept(epfd, lfd);
            else handle_client(epfd, events[i].data.fd, events[i].events);
        }
    }
    close(epfd); close(lfd);
    return 0;
}
```

编译运行：`gcc -Wall -Wextra echo_lt.c -o echo_lt && ./echo_lt 9000`，另开终端执行 `nc 127.0.0.1 9000`，输入任意内容会原样返回。

代码里有几处是 epoll 程序的固定写法，值得单独说明。第一，所有交给 epoll 的 socket 都设成了非阻塞（`SOCK_NONBLOCK` 和 `set_nonblock`），原因见第 4 节。第二，`read` 返回 -1 时要看 errno：`EAGAIN` 表示数据已经读完，这是正常路径，不是错误；`EINTR` 表示被信号打断，重试即可；其他错误才断开连接。第三，`handle_client` 里先检查 `EPOLLHUP` 和 `EPOLLERR`，这两个标志不需要注册就会上报，漏掉它们会让一个已经出错的 fd 反复出现在 `epoll_wait` 的结果里，循环空转。第四，`epoll_wait` 返回 -1 时只对 `EINTR` 重试，其他错误退出循环，不要把 -1 当成 0 继续往下执行。

## 2. 内核如何实现：红黑树、就绪链表和回调

这一节回答两个问题：为什么 `epoll_wait` 只返回就绪的 fd，以及它到底比 `select`、`poll` 省掉了什么。以 Linux 6.x 内核的 `fs/eventpoll.c` 为例，一个 epoll 实例对应一个 `struct eventpoll`，里面有三个关键成员：`rbr` 是红黑树的根，保存所有注册项；`rdllist` 是就绪链表；`wq` 是等待队列，调用 `epoll_wait` 的线程睡在这里。每个被注册的 fd 对应一个 `struct epitem`，里面存着用户填写的 `struct epoll_event` 副本和一个挂在目标 fd 等待队列上的回调，叫 `ep_poll_callback`。

注册和返回的过程是这样的。`epoll_ctl(ADD)` 时，内核分配 `epitem`，把它插入红黑树（键是 fd 和它背后的打开文件），然后调用目标文件的 poll 方法，把 `ep_poll_callback` 登记到目标 fd 的等待队列上。对 socket 来说，这个等待队列就是网络栈在「收到数据」或「发送缓冲区腾出空间」时会唤醒的那一个。如果注册时 fd 已经就绪，内核会直接把 `epitem` 放进就绪链表，不会漏掉。

之后数据到达时，网络栈唤醒 socket 的等待队列，`ep_poll_callback` 被执行，它把对应的 `epitem` 追加到 `rdllist`（如果已经在里面就不重复加），再唤醒 `wq` 里的线程。`epoll_wait` 被唤醒后，从 `rdllist` 取出条目，逐个确认事件，把 `struct epoll_event` 拷贝到用户数组。所以等待这一步的工作量只和就绪的 fd 数量有关，和注册了多少 fd 无关。红黑树只服务于注册项的增删改查，与等待效率没有关系，网上「epoll 快是因为用了红黑树」的说法是错的。

`select` 和 `poll` 没有这份注册记录，每次调用都要把全部 fd 从头检查一遍，返回之后应用还得再遍历一次才能知道是谁就绪：

| 维度 | `select` | `poll` | `epoll` |
| --- | --- | --- | --- |
| 每次调用要传什么 | 三组 `fd_set` 位图，每次都要重新填写 | `struct pollfd` 数组，每次都要传入 | epoll 实例 fd 和一个接收结果的数组 |
| fd 数量限制 | `FD_SETSIZE`，glibc 默认 1024 | 没有硬上限，受内存限制 | 没有硬上限，受 `/proc/sys/fs/epoll/max_user_watches` 限制 |
| 内核的工作 | 每次把所有 fd 轮询一遍 | 同 `select`，遍历整个数组 | 只处理就绪链表，就绪由回调登记 |
| 返回后如何知道谁就绪 | 遍历 `fd_set` 逐位检查 | 遍历数组检查 `revents` | 结果数组里只有就绪项 |
| 超时精度 | 微秒 | 毫秒 | 毫秒，`epoll_pwait2` 为纳秒 |

关于 epoll 还有一个流传很广的误解：它用 mmap 让内核和用户共享内存。实际并非如此。内核是逐条用 `__put_user` 把 12 字节的 `struct epoll_event` 写进用户数组的，这就是一次普通的内核态到用户态拷贝。epoll 省掉的不是拷贝本身，而是 `select`、`poll` 每次调用都要把全部兴趣 fd 拷进内核再全部检查一遍的开销。

「epoll 一定比 poll 快」同样不成立。只有几个 fd 而且个个活跃时，`poll` 一次调用就够了，epoll 反而多出若干次 `epoll_ctl`。epoll 的优势出现在 fd 很多、同一时刻活跃比例很低的场景，这也是高并发服务器偏爱它的原因。

## 3. 事件标志与错误码

`struct epoll_event` 的 `events` 字段是位掩码，分两类：一类描述「关心什么」，注册时填写；另一类描述「发生了什么」，由内核上报。下面是最常用的一组：

| 标志 | 含义 | 备注 |
| --- | --- | --- |
| `EPOLLIN` | 可读：有数据可读，或者对端关闭后 `read` 返回 0 | 最常用 |
| `EPOLLOUT` | 可写：发送缓冲区有空间 | 空闲 socket 几乎总是可写，不要长期注册，见第 6 节 |
| `EPOLLRDHUP` | 对端关闭连接，或关闭了写端（半关闭） | 内核 2.6.17 起；适合区分「对端发完数据了」和「对端出错」 |
| `EPOLLET` | 边缘触发模式 | 见第 4 节 |
| `EPOLLONESHOT` | 一次性事件：上报一次后该 fd 被屏蔽，直到用 `EPOLL_CTL_MOD` 重新武装 | 见第 5 节 |
| `EPOLLEXCLUSIVE` | 独占唤醒：多个 epoll 实例监视同一个 fd 时，只让其中一部分收到事件 | 内核 4.5 起，见第 5 节 |
| `EPOLLERR` | fd 发生错误 | 不用注册也会上报 |
| `EPOLLHUP` | 挂断 | 不用注册也会上报 |

表中最后两行不需要注册。`epoll_wait` 对 `EPOLLERR` 和 `EPOLLHUP` 总是上报，注册时写不写都一样，所以处理函数里必须检查它们，否则一个已经出错的 fd 会反复出现在返回结果里。对 TCP socket 来说，对端关闭了它那一端时不会上报 `EPOLLHUP`，而是在注册了 `EPOLLRDHUP` 的情况下连同 `EPOLLIN` 一起上报 `EPOLLRDHUP`；此时接收缓冲区里可能还有没读完的数据，所以应先读数据，`read` 返回 0 才是真正的结束。`EPOLLHUP` 表示连接在两个方向上都已关闭，例如连接被对端复位，或者本端也执行过 `shutdown`。

`EPOLLRDHUP` 和「`EPOLLIN` 之后 `read` 返回 0」都能发现对端关闭，区别在时机：后者要等数据全部读完才出现，前者在对端调用 `close` 或 `shutdown` 的那一刻就上报，应用可以据此决定「读完剩余数据再关」还是「立刻关」。

## 4. 水平触发与边缘触发

结论：水平触发（LT）在上报之后，只要 fd 还处于就绪状态，下一次 `epoll_wait` 会继续上报它；边缘触发（ET）只在状态变化时上报一次，之后哪怕数据还在，也不会再有第二次通知。默认是 LT，注册时加上 `EPOLLET` 才是 ET。

两者在内核里的差别只有一处：`epoll_wait` 把一个条目交给用户之后，LT 会把它重新挂回就绪链表，下一次调用再确认一次是否仍然就绪；ET 不挂回去，只有新的数据到达、回调再次执行时，它才会重新进入就绪链表。这个差别决定了 ET 的编程规则：收到可读事件后必须一直 `read`，直到返回 `EAGAIN`，否则剩余数据会永远留在内核缓冲区里没人处理。

{% mermaid %}
flowchart TD
    A["epoll_wait 返回该 fd 可读<br/>边缘触发模式"] --> B["调用 read"]
    B --> C{"read 返回什么？"}
    C -->|大于 0| D["处理这段数据"]
    D --> B
    C -->|等于 0| E["对端已关闭<br/>关闭连接"]
    C -->|-1 且 EAGAIN| F["内核缓冲区已空<br/>返回，等待下一次状态变化"]
    C -->|-1 且 EINTR| B
    C -->|其他错误| G["关闭连接"]
{% endmermaid %}

ET 模式下的读取代码：

```c
/* 边缘触发：一次事件只通知一次，所以要把内核缓冲区读空才返回 */
static void handle_client_et(int epfd, int cfd) {
    char buf[BUF_SIZE];
    for (;;) {
        ssize_t r = read(cfd, buf, sizeof buf);
        if (r > 0) { write_all(cfd, buf, (size_t)r); continue; }
        if (r == 0) { close_conn(epfd, cfd); return; }      /* 对端关闭 */
        if (errno == EAGAIN || errno == EWOULDBLOCK) return; /* 读空了，结束本次处理 */
        if (errno == EINTR) continue;
        close_conn(epfd, cfd); return;
    }
}
```

为什么不能只读一次？设想客户端先发了 4 KB，服务端 `read` 了一次拿走 1 KB 就回去 `epoll_wait`。LT 下，这个 fd 仍然可读，下一次调用会再次上报，剩下的 3 KB 还能读到。ET 下，没有新的数据到达，回调就不会执行，这个 fd 不会再出现在返回结果里，这 3 KB 一直留到客户端再发数据，甚至客户端关闭后再也不来了。连接就在这里卡住。

ET 模式必须配合非阻塞 fd，原因相同：`read` 空了之后还要再 `read` 一次来确认，如果 fd 是阻塞的，这一次 `read` 会直接把线程卡住。所以 ET 的两个规矩是一体的：`O_NONBLOCK` 加上「循环读到 `EAGAIN`」。

`accept` 也遵循同样的规则。第 1 节的 `handle_accept` 在 LT 模式下也循环到 `EAGAIN`，这样换成 ET 时不用改动。如果 ET 下只 `accept` 一个连接就回去等待，剩下的连接会等到下一个客户端连上来才会被处理。

ET 还有两个容易踩的坑。一是写事件：ET 下 `EPOLLOUT` 同样只通知一次，一次没写完的数据要靠循环 `write` 直到 `EAGAIN`，之后再把 `EPOLLOUT` 加回去；LT 下则可以直接把 `EPOLLOUT` 常驻。二是公平性：一个持续收到数据的 fd 在 ET 下会让你的循环一直读它，其他 fd 得不到处理。手册 `epoll(7)` 的例子专门为这种情况维护了一个就绪列表，轮流处理每个 fd。

## 5. 多线程下的两个问题

多个线程同时使用 epoll 时，有两个问题要分开看：惊群，以及同一个 fd 被多个线程重复处理。

惊群出现在这样的结构里：多个进程或线程各自 `epoll_create1` 创建了自己的 epoll 实例，再监视同一个监听 socket（常见的做法是主进程先 `listen`，再 `fork` 出多个 worker，worker 继承这个 fd）。新连接到来时，每个实例的回调都会把监听 fd 放进自己的就绪链表，所有 worker 同时从 `epoll_wait` 醒来，但只有一个能 `accept` 成功，其余的白醒一次。`EPOLLEXCLUSIVE`（Linux 4.5 起）就是为这个场景加的：注册时带上它，内核在同一个 fd 的事件到来时只唤醒登记在它等待队列上的一个等待者，不再全部唤醒。按 `epoll_ctl(2)` 手册的描述，设置了这个标志的 epoll 实例中会有一个或多个收到事件，没设置的实例仍然全部收到，所以要在每个实例注册这个 fd 时都加上。它只能用在 `EPOLL_CTL_ADD` 中，用 `EPOLL_CTL_MOD` 设置会报错，能和它组合的标志只有 `EPOLLIN`、`EPOLLOUT`、`EPOLLWAKEUP` 和 `EPOLLET`（`EPOLLHUP`、`EPOLLERR` 写不写都行，反正总会上报）。

`EPOLLEXCLUSIVE` 解决的是「多个 epoll 实例盯同一个 fd」时的多余唤醒。单个 epoll 实例被多个线程共享时，惊群不是主要矛盾，真正的问题是第二个：同一个 fd 的事件被两个线程先后取走。

原因在 LT 的「挂回就绪链表」上。线程 A 调用 `epoll_wait` 拿到连接 X 的可读事件，内核把 X 重新挂回就绪链表。在 A 执行 `read` 之前，线程 B 也调用了 `epoll_wait`，它看到 X 还在链表里，确认 X 仍然可读，于是 B 也拿到了 X。接下来两个线程同时读同一个 socket，各自读到一部分数据，拼不出完整的报文，会话对象里的状态也会被并发修改。

`EPOLLONESHOT` 用来堵这个口子。注册时带上它，一个事件被 `epoll_wait` 取走之后，内核就屏蔽这个 fd，其他线程再调用 `epoll_wait` 不会再拿到它；处理完成的线程用 `EPOLL_CTL_MOD` 重新武装，这个 fd 才会再次出现在结果里：

```c
/* 注册时带上 EPOLLONESHOT：事件只会被一个线程取走 */
struct epoll_event ev = { .events = EPOLLIN | EPOLLONESHOT, .data.fd = cfd };
epoll_ctl(epfd, EPOLL_CTL_ADD, cfd, &ev);

/* 某个线程处理完这个连接后重新武装，其他线程才可能再次取到它 */
epoll_ctl(epfd, EPOLL_CTL_MOD, cfd, &ev);
```

这样每个 fd 在同一时刻只归一个线程处理，代价是每个事件多一次 `epoll_ctl`。另外两种做法也能达到同样效果：每个线程一个 epoll 实例，连接按哈希固定分配给某个线程；或者由一个 I/O 线程统一 `epoll_wait` 并完成读写，只把解析好的数据交给工作线程，工作线程不碰 fd。nginx 的 worker 进程模型属于第二种，每个 worker 有自己的 epoll 实例，监听 fd 以 `EPOLLEXCLUSIVE` 登记；Redis 开启 I/O 线程后由主线程统一 `epoll_wait`，再把客户端连接分给 I/O 线程读写，接近第三种。

## 6. 工程要点

**唤醒正在等待的线程。** 事件循环睡在 `epoll_wait` 里时，其他线程想让它退出，或者想往它所在线程投递一个任务，就得先把它叫醒。做法是创建一个专门用于唤醒的 fd 并注册到 epoll 里，其他线程往这个 fd 写数据，`epoll_wait` 立刻返回。`eventfd` 比 pipe 更合适：只需要一个 fd，读写都是固定的 8 字节，不会像 pipe 那样写满。

```c
#include <sys/eventfd.h>

/* 初始化：EFD_NONBLOCK 很重要，事件循环里读它时不能被阻塞 */
int wake_fd = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
struct epoll_event wev = { .events = EPOLLIN, .data.fd = wake_fd };
epoll_ctl(epfd, EPOLL_CTL_ADD, wake_fd, &wev);

/* 其他线程：让事件循环立刻醒来。往 eventfd 写 8 字节即可 */
uint64_t one = 1;
write(wake_fd, &one, sizeof one);

/* 事件循环内：唤醒 fd 可读，把计数读掉，然后检查退出标志或任务队列 */
if (events[i].data.fd == wake_fd) {
    uint64_t v;
    while (read(wake_fd, &v, sizeof v) < 0 && errno == EINTR) {}
    if (quit) break;              /* 例如收到了退出请求 */
    run_pending_tasks();          /* 执行其他线程投递到队列里的任务 */
}
```

`eventfd` 的语义是一个 64 位计数器：`write` 把数值累加上去，`read` 一次读出全部并清零，计数为 0 时非阻塞 `read` 返回 `EAGAIN`。多次唤醒会合并成一次读，这正好符合「叫醒就行」的需求。下面是跨线程投递任务的时序：

{% mermaid %}
sequenceDiagram
    participant T as 工作线程
    participant Q as 任务队列
    participant L as 事件循环线程
    participant K as 内核
    T->>Q: 加锁，把任务放入队列
    T->>K: write(wake_fd, 1)
    K-->>L: epoll_wait 返回，wake_fd 可读
    L->>K: read(wake_fd) 读掉计数
    L->>Q: 加锁取出全部任务
    L->>L: 在循环线程里依次执行
{% endmermaid %}

注意这里唤醒的意义是让循环线程在「它自己的线程里」执行任务，这是 GUI 框架跨线程调用的基础，Qt 的 `QEventLoop::wakeUp()` 也是同一思路。

**fd 关闭后自动移出 epoll。** 关闭一个 fd 时，如果它是最后一个指向那个打开文件的描述符，内核会自动把它从所有 epoll 实例里移除，不需要先 `DEL`。但有两种情况例外：经过 `dup`、`dup2` 复制过的 fd，或者被 `fork` 后子进程继承的 fd，要等所有副本都关闭才会移除；移除之前，事件仍会继续上报。另外，fd 号在关闭后可能被立刻分配给别的文件，而 `data` 字段里存的还是旧值，处理函数就会操作到一个完全无关的 fd。稳妥的写法是 `close` 之前先 `EPOLL_CTL_DEL`，`data.ptr` 指向的会话对象在释放前也先注销。

还有一个常见误区：在别的线程里 `close` 一个正在被 `epoll_wait` 等待的 fd。`epoll_wait` 本身不会出错，但在它返回和你的处理函数执行之间，这个 fd 号可能已经被复用。关闭操作应当交给拥有这个 fd 的事件循环线程去做，方法就是上面的唤醒机制。

**普通文件不能交给 epoll。** 对一个普通文件执行 `epoll_ctl(ADD)` 会返回 `EPERM`。原因不在权限，而是普通文件没有实现 poll 方法：它们任何时候都可读也可写，「就绪」这个概念对它们没有意义，内核也就不允许注册。文件读写应该交给线程池，或者 Linux 上的异步 I/O 接口（见站内的 [io_uring 与 epoll 对比导读](/os/epoll-io-uring-guide/)）。

**不要长期注册 `EPOLLOUT`。** TCP socket 在发送缓冲区没写满时一直处于可写状态，LT 模式下长期注册 `EPOLLOUT` 会让 `epoll_wait` 不停地返回可写事件，循环空转。正确做法是默认只注册 `EPOLLIN`，有待发数据且 `write` 返回 `EAGAIN` 时，用 `EPOLL_CTL_MOD` 加上 `EPOLLOUT`，写完后再去掉。

**`EINTR` 要重试，但别把它当成唯一出路。** `epoll_wait` 被信号打断返回 -1 和 `EINTR`，重试即可。如果程序依赖信号来做超时或退出，更可靠的方式是用 `epoll_pwait` 的 `sigmask` 在等待期间解除对某个信号的屏蔽，或者干脆用唤醒 fd 代替信号。

## 7. 从 epoll 到事件循环：Reactor 与 QEventLoop

把前面的代码整理一下：用一个数组以 fd 为下标保存每个 fd 的回调，把最近的定时器到期时间换算成 `epoll_wait` 的超时，循环体就只剩「等待、分发、回调」三步。这种结构在《Pattern-Oriented Software Architecture》里叫 Reactor 模式：fd 是句柄，`epoll_wait` 是同步事件分离器，循环是发起器，回调是事件处理器。

```c
typedef void (*handler_t)(int fd, uint32_t events, void *arg);

struct fd_ctx {
    handler_t handler;   /* 这个 fd 就绪时调用 */
    void     *arg;       /* 回调参数，通常是会话对象 */
};

/* 事件循环：等待 -> 分发 -> 回调 */
static void event_loop(int epfd, struct fd_ctx ctx[], int quit_fd) {
    struct epoll_event events[MAX_EVENTS];
    for (;;) {
        int timeout = timers_next_deadline_ms();   /* 没有定时器时返回 -1 */
        int n = epoll_wait(epfd, events, MAX_EVENTS, timeout);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;                                 /* 其他错误退出循环 */
        }
        run_expired_timers();                      /* 超时返回或被唤醒后都检查一遍 */
        for (int i = 0; i < n; ++i) {
            int fd = events[i].data.fd;
            if (fd == quit_fd) return;             /* 唤醒 fd 可读且要求退出 */
            ctx[fd].handler(fd, events[i].events, ctx[fd].arg);
        }
    }
}
```

定时器不需要内核支持：把所有定时任务按到期时间排序，取出最近的一个，用「它的到期时间减去当前时间」作为 `epoll_wait` 的超时，返回后把到期的任务执行掉。这样定时器和 socket 事件就在同一个循环里被处理，不需要额外的线程。

Qt 的 `QEventLoop` 做的是同样的事，只是事件来源更多，结构更完整。这里要先纠正一个常见的错误说法：Qt 在 Linux 上并不是用 epoll 实现事件分发的。以 Qt 6 为例，自带的事件分发器是 `QEventDispatcherUNIX`（源码文件 `qtbase/src/corelib/kernel/qeventdispatcher_unix.cpp`），它等待 fd 就绪时调用的是 `poll()`，和 epoll 没有关系。这对 GUI 程序完全够用，因为一个桌面程序的 fd 通常只有几十个，`poll` 的线性扫描开销可以忽略，换来的是更简单的实现和更好的可移植性。

下面是 `QEventDispatcherUNIX::processEvents` 一轮的处理顺序：

{% mermaid %}
flowchart TD
    A["QEventLoop::exec 进入循环"] --> B["一轮开始：sendPostedEvents<br/>先派发队列里的 postEvent 事件"]
    B --> C["取最近一个定时器的剩余时间<br/>作为 poll 的超时参数"]
    C --> D["poll() 等待 socket fd 与唤醒 fd"]
    D --> E{"poll 为什么返回？"}
    E -->|fd 就绪| F["activateSocketNotifiers<br/>发出 QSocketNotifier::activated"]
    E -->|超时| G["activateTimers<br/>发出到期 QTimer 的 timeout"]
    E -->|唤醒 fd 可读| H["读掉唤醒数据"]
    F --> I{"退出标志已置位？"}
    G --> I
    H --> I
    I -->|否| B
    I -->|是| J["exec 返回"]
{% endmermaid %}

三种事件来源在图里各占一条路径。`QSocketNotifier` 对应一个 fd 加一种事件类型（读、写、异常），它把 fd 登记到分发器，fd 就绪时发出 `activated` 信号，这是 Qt 对「fd 活动」的封装。`QTimer` 的定时任务保存在每个线程自己的定时器列表里，由分发器计算出最早到期时间交给 `poll` 当超时，内核里并没有为每个 `QTimer` 建一个定时器。`QCoreApplication::postEvent` 把事件放进目标对象所在线程的队列，并由 `processEvents` 在每一轮开头派发；跨线程的信号槽连接（`Qt::QueuedConnection`）走的就是这条路，接收对象的槽函数在它自己的线程里执行，线程亲和性的规则见站内的 [Qt 线程亲和性与 moveToThread](/qt/qt-thread-affinity/)。三种来源都靠同一个 `poll()` 等待，并由内部的一个唤醒 fd 负责在有新投递事件时叫醒它，这与第 6 节用 `eventfd` 做的事完全一样。

关于 Qt 还要说明两点，避免和 epoll 混为一谈。第一，Qt 的事件分发器是可以替换的，`QAbstractEventDispatcher` 是抽象基类，Linux 上如果程序运行在 GLib 主循环之上，等待 fd 的可能是 GLib 自己的循环；但无论哪一种，Qt 自己的 Unix 分发器用的都是 `poll()`。第二，其他平台的 Qt 分发器同样不使用 epoll：macOS 上基于 kqueue，Windows 上基于消息队列的 `MsgWaitForMultipleObjectsEx`。select、poll 与 epoll 的对照可以参阅站内的 [select、poll、epoll 对比与资料导读](/os/repost-demo/)，跨线程信号槽的投递过程见 [Qt 信号槽原理](/qt/qt-signal-slot/)。Android 的 `Looper` 则是同一模型在另一个平台的实现，见 [Handler 与 Looper 原理](/android/handler-looper/)。

## 8. 学习路径、难点与排查

### 8.1 学习路径

按下面的顺序练手，每一步都只比上一步多一个概念，便于对照：

1. 用 `poll()` 写一个 echo 服务器，体会「传入一组 fd、返回、遍历 `revents`」这个模型，理解 epoll 要解决的问题。
2. 改成 epoll 水平触发，用 `strace -e trace=epoll_ctl,epoll_wait,poll ./echo_lt` 对比两者的系统调用序列。
3. 改成边缘触发：所有 fd 设为非阻塞，`read` 和 `accept` 都循环到 `EAGAIN`。
4. 加定时器：维护按到期时间排序的任务列表，把最近到期时间作为 `epoll_wait` 的超时。
5. 加线程唤醒：用 `eventfd` 和任务队列，让另一个线程能向循环线程投递任务并安全退出。
6. 把业务处理放进线程池，用 `EPOLLONESHOT` 或「每线程一个 epoll」的方式保证一个 fd 只被一个线程处理。

练手时需要用的工具：`nc` 当客户端，`strace` 看系统调用，`ss` 看 socket 状态，`perf` 看热点。

### 8.2 难点清单

真正难的地方不在 API，而在几处容易被讲错的语义：

- LT 和 ET 的差别在于上报之后是否把 fd 挂回就绪链表，由此推出「ET 必须读到 `EAGAIN`」和「ET 必须配非阻塞 fd」两条规则。
- `EPOLLERR`、`EPOLLHUP` 不注册也会上报，处理函数里必须检查，否则出错的 fd 会让循环空转。
- `EPOLLIN` 不等于「能读到数据」：对端关闭后 `read` 返回 0，socket 出错时 `read` 返回 -1，都要当作连接结束处理。
- fd 生命周期：自动移除只对最后一个指向打开文件的描述符生效，`dup` 和 `fork` 会带来例外；fd 号被复用后 `data` 里的旧值会指向错误的对象。
- `epoll_wait` 的超时与信号：`EINTR` 要重试；要同时等事件和信号时用 `epoll_pwait`。
- `EPOLLOUT` 几乎永远为真，LT 下常驻注册会导致空转。

### 8.3 排查手段

出问题时先判断属于哪一类，再找对应工具验证：

| 现象 | 常见原因 | 验证手段 |
| --- | --- | --- |
| 进程 CPU 占用接近 100%，吞吐却不高 | 某个 fd 一直就绪却没被处理：忽略了 `EPOLLERR`、`EPOLLHUP`，ET 下 `accept` 只接受一个连接，或长期注册了 `EPOLLOUT` | `strace -T -e trace=epoll_wait,read,accept4 -p PID`，看 `epoll_wait` 是否立即返回以及每次返回的 `data` |
| ET 模式下连接卡住，数据不再被处理 | 一次事件只读了一部分，没有读到 `EAGAIN` | `ss -nt` 看该连接的 `Recv-Q` 是否一直非零；`strace -e trace=read` 看 `read` 的次数与返回值 |
| 多 worker 时新连接延迟高、系统负载偏高 | 惊群：所有 worker 同时被唤醒，只有一个 `accept` 成功 | `strace -f -e trace=accept4,epoll_wait -p PID...` 看是否同时唤醒；`perf record -g` 看唤醒相关函数的占比 |
| `epoll_ctl` 返回 `ENOSPC` | 注册项超过 `/proc/sys/fs/epoll/max_user_watches`，通常伴随 fd 泄漏 | `ls /proc/PID/fd \| wc -l` 看 fd 数量；`cat /proc/PID/fdinfo/EPFD` 看注册了哪些 fd |
| 线程永远阻塞在 `epoll_wait` | 没有注册任何 fd 而 `timeout` 为 -1，或等待的事件从未注册 | `cat /proc/PID/fdinfo/EPFD` 查看兴趣列表；`strace -p PID` 看是否停在 `epoll_wait` |
| 处理函数操作了错误的连接 | fd 已关闭且号码被复用，`data` 中仍是旧值 | 在注销和关闭处加日志；`strace` 里对照 `close` 与后续 `epoll_wait` 返回的 `data` |

`/proc/PID/fdinfo/EPFD` 里每一行 `tfd:` 对应一个注册的 fd，后面的 `events:` 是注册的标志，`data:` 是注册时填的值，`pos:` 和 `ino:` 标识目标文件。排查时先看兴趣列表是否符合预期，再看 `epoll_wait` 的返回，两步基本能定位大多数问题。

`ss` 常用的几个参数：`ss -ltn` 看监听端口，`ss -nt` 看已建立连接的收发队列，`ss -tan state established` 只看已建立连接，`ss -s` 看总体统计。`perf` 用来确认 CPU 时间花在哪里：`perf top -p PID` 实时看热点，`perf record -g -p PID` 加 `perf report` 看调用栈；如果大部分时间在 `epoll_wait` 附近的内核函数上，多半是空转而不是繁忙。

### 8.4 面试常见追问

**epoll 为什么比 select 快？** 注册一次，之后只返回就绪的 fd，等待的开销和注册总数无关；`select` 每次都要拷贝并遍历全部 fd。补充一句「fd 很少且都很活跃时 epoll 不占优势」会更完整。

**LT 和 ET 怎么选？** 默认 LT，编程简单、不易漏事件；ET 能减少重复上报，但必须配非阻塞 fd 并循环处理到 `EAGAIN`，适合对唤醒次数敏感的高并发服务。

**epoll 是线程安全的吗？** 多个线程同时对一个 epoll 实例调用 `epoll_ctl` 和 `epoll_wait` 在内核层面是安全的；但同一个 fd 的读写、关闭和回调状态需要应用层自己保证只由一个线程处理。

## 9. 参考资料

- [`epoll(7)` Linux man-pages](https://man7.org/linux/man-pages/man7/epoll.7.html)：内部结构、LT/ET 的例子和一组问答，读完这篇再读它收获最大
- [`epoll_ctl(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/epoll_ctl.2.html)：标志定义和错误码
- [`epoll_wait(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/epoll_wait.2.html)：三个等待接口的差别
- [`eventfd(2)` Linux man-pages](https://man7.org/linux/man-pages/man2/eventfd.2.html)：唤醒 fd 的语义
- Linux 内核源码 `fs/eventpoll.c`：`eventpoll`、`epitem` 和 `ep_poll_callback` 的实现
- [Qt 文档：The Event System](https://doc.qt.io/qt-6/events.html)、[QEventLoop](https://doc.qt.io/qt-6/qeventloop.html)、[QSocketNotifier](https://doc.qt.io/qt-6/qsocketnotifier.html)
- Qt 源码 `qtbase/src/corelib/kernel/qeventdispatcher_unix.cpp`
- Douglas C. Schmidt 等，《Pattern-Oriented Software Architecture Volume 2》中的 Reactor 模式
- [Android `Looper` 官方文档](https://developer.android.com/reference/android/os/Looper)：同一模型在 Android 上的实现，站内解读见 [Handler 与 Looper 原理](/android/handler-looper/)
