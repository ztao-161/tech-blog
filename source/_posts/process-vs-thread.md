---
title: 进程、线程与 IPC
categories: 操作系统
cover: /img/covers/process-vs-thread.svg
tags:
  - IPC
  - 面试
  - 并发
series: 操作系统与并发
interview: true
difficulty: 1
original: true
abbrlink: 16658
date: 2026-12-25 10:00:00
---

「进程是资源分配的单位，线程是调度的单位」这句话本身没错，但它掩盖了一个更有用的事实：在 Linux 里两者都是 `task_struct`，区别只在于创建时共享了哪些资源。这篇文章从这个事实出发，讲清进程与线程在内核里的关系、上下文切换的成本差在哪里，然后逐个分析管道、Unix 域套接字、共享内存、消息队列、eventfd、信号和 Binder 这几种 IPC 方式的拷贝次数、同步方式与生命周期，并给出两段可以编译的示例代码。读完后你可以根据数据量、是否需要传文件描述符、是否需要保留消息边界来选择 IPC 方式，并能用 `ps -T`、`ipcs`、`strace` 定位多进程程序中的常见问题。前置知识是 C 语言基础、`fork` 与文件描述符的概念；事件驱动的部分可以配合[《epoll 原理与事件循环》](/os/epoll-eventloop/)阅读。

## 内核里的进程与线程：都是 task

Linux 内核里没有单独的「线程」结构，进程和线程都是 `task_struct`，都由同一个系统调用 `clone` 创建，差别在于传给它的标志位。标志位决定新 task 与调用者共享哪些资源：什么都不共享，得到的是一个新进程；共享地址空间、文件描述符表和信号处理函数，并加入同一个线程组，得到的就是一个线程。下面这张图是全文的骨架。

{% mermaid %}
flowchart TD
    A["clone 系统调用"] -->|"不设置共享标志"| P["新进程：独立地址空间"]
    A -->|"CLONE_VM、CLONE_THREAD 等"| T["新线程：共享地址空间等资源"]
    P --> Q["进程间通信：需要内核提供的 IPC 机制"]
    T --> R["线程间通信：共享变量 + 互斥锁 / 条件变量"]
    Q --> S["管道 / 套接字 / 共享内存 / 消息队列 / eventfd / 信号 / Binder"]
{% endmermaid %}

glibc 的 `pthread_create` 内部就是一次 `clone` 调用，NPTL 实现里使用的标志位如下（见 glibc 源码 `sysdeps/unix/sysv/linux/createthread.c`）：

| 标志 | 含义 |
| --- | --- |
| `CLONE_VM` | 共享地址空间，新线程直接读写同一份全局变量和堆 |
| `CLONE_FS` | 共享根目录、工作目录与 umask |
| `CLONE_FILES` | 共享文件描述符表，一个线程打开的文件其他线程都能用 |
| `CLONE_SIGHAND` | 共享信号处理函数 |
| `CLONE_THREAD` | 加入同一个线程组，成为同一个进程的线程 |
| `CLONE_SYSVSEM` | 共享 System V 信号量的 undo 值 |
| `CLONE_SETTLS` | 为新线程设置线程局部存储 |
| `CLONE_PARENT_SETTID` / `CLONE_CHILD_CLEARTID` | 把新线程的 tid 写回父线程提供的地址；线程退出时把它清零并唤醒等待者，`pthread_join` 依赖这一点 |

没有共享的部分同样重要：每个线程有自己的栈、寄存器、`errno`、信号屏蔽字和线程局部存储。`fork` 则是只带 `SIGCHLD` 标志的 `clone`（或直接的 `fork` 系统调用），子进程得到的是父进程地址空间的写时复制副本，以及文件描述符表的副本。`vfork` 使用 `CLONE_VM | CLONE_VFORK`，父子共享地址空间且父进程等待子进程调用 `exec` 或退出。

正因为进程和线程都是 task，内核在调度时一视同仁，并不区分「调度进程」还是「调度线程」。用户态看到的两个编号对应两个不同的内核概念：`getpid()` 返回的是线程组编号（tgid），同一个进程的所有线程调用它得到相同的值；`gettid()` 返回的是这个线程自己的内核编号（主线程的 tid 与 pid 相同）。glibc 2.30 才提供 `gettid()` 的封装，更早的版本要写 `syscall(SYS_gettid)`。日志里如果要区分线程，应该打印 tid；Android 上的 `Process.myTid()` 返回的就是它，而 Java 的 `Thread.getId()` 只是 Java 层自己的编号。

## 上下文切换的成本来自哪里

线程切换比进程切换便宜，原因在于同进程的线程切换不换地址空间。一次切换要做的事情可以分为三部分。

第一部分是所有切换都一样的：把当前线程的寄存器（包括栈指针、程序计数器、浮点与 SIMD 寄存器）保存到内核栈上的结构里，再把下一个线程的寄存器恢复出来，并切换内核栈。这部分开销与进程还是线程无关。

第二部分是地址空间。切换到另一个进程时，内核要切换页表基址寄存器（x86 上是 CR3，ARM 上是 TTBR），旧地址空间的 TLB 表项随之失效，即使硬件支持按地址空间标识（PCID 或 ASID）打标签，新进程刚开始运行时 TLB 里也没有它需要的表项。新进程访问内存时先要经历一轮 TLB 缺失，再由页表遍历补上。切换到同进程的另一个线程时页表不变，TLB 表项继续有效。

第三部分是间接成本，往往比前两部分更大。数据缓存和指令缓存按物理地址寻址，切换时不会被清空，但另一个执行流的工作集通常不在缓存里，切换后要重新把它读进来。这部分成本取决于两个执行流的工作集相差多大，也是为什么切换到同进程的线程「通常」更便宜，却不是绝对的：两个访问完全不同数据的线程之间切换，缓存同样会变冷。另外线程切换同样要经过内核态、调度器，并不因为不换地址空间就省掉系统调用和调度的时间。

所以对切换成本的准确表述是：线程切换省掉了页表切换和随之而来的 TLB 失效，缓存是否受益取决于工作集，具体耗时与硬件、工作集大小和内核配置有关，这里不给数字。

## IPC 方式逐个看

进程之间地址空间隔离，通信必须借助内核提供的某种通道或共享区域。下面按使用频率逐个分析，每种方式关注四件事：数据要拷贝几次、靠什么同步、生命周期怎么结束、适合什么场景。

### 管道与命名管道

`pipe(int fds[2])` 创建一对文件描述符，`fds[1]` 写入、`fds[0]` 读出，数据经过内核缓冲区中转：`write` 把数据从用户态拷进内核，`read` 再从内核拷到用户态，共两次拷贝。管道是字节流，没有消息边界，一次 `write` 的内容可能被分多次 `read` 读到。Linux 上管道的容量默认是 64KB（可以用 `fcntl(F_GETPIPE_SZ)` 查看、`F_SETPIPE_SZ` 调整，上限见 `/proc/sys/fs/pipe-max-size`），写满后 `write` 阻塞，直到对端读走数据；单次写入不超过 `PIPE_BUF`（Linux 上为 4096 字节）时保证原子。匿名管道只能用于有亲缘关系的进程，因为描述符要靠 `fork` 继承。

命名管道（FIFO）用 `mkfifo` 在文件系统里创建一个路径，没有亲缘关系的进程也能 `open` 它，其余行为与匿名管道相同。使用时注意：路径不会自动消失，进程退出后仍然留在文件系统里，下次启动要先处理「文件已存在」的情况。阻塞模式下，`open` 会一直等到另一端也打开为止。管道适合父子进程之间的简单数据传递和 shell 管道。

### Unix 域套接字

`socket(AF_UNIX, SOCK_STREAM, 0)` 得到一个本机专用的套接字，不经过网络协议栈，但保留了连接、消息边界（`SOCK_DGRAM`）和可选的权限检查。它同样是两次拷贝：`send` 把数据拷进内核缓冲区，`recv` 再拷出来。相比管道，它有三个额外能力。其一，`socketpair` 一次创建一对已经连接好的套接字，天然支持双向通信，不需要管道那种两条管道拼凑的做法。其二，通过 `sendmsg` / `recvmsg` 的 `SCM_RIGHTS` 辅助数据可以传递文件描述符，这是后面代码例子的主题。其三，`getsockopt(SO_PEERCRED)` 能取得对端的 pid、uid 和 gid，适合做访问控制。

命名方式是在文件系统里 `bind` 一个路径，它和 FIFO 一样需要手动 `unlink`，否则下次 `bind` 会失败。Unix 域套接字适合本机服务之间的通信，比如桌面应用与守护进程、数据库客户端与服务端。

### 共享内存

共享内存把同一块物理页映射进多个进程的地址空间，读写不经过内核，数据拷贝次数为 0。Linux 上有三种常见做法：POSIX 共享内存（`shm_open` 创建一个位于 `/dev/shm` 下的对象，再用 `mmap` 映射）、`memfd_create`（Linux 3.17 起，创建一个匿名文件对象，通过文件描述符传递给其他进程）和 System V 共享内存（`shmget` / `shmat`）。三者的区别主要在对象如何命名和传递，映射后的行为相同。

共享内存只解决「看得见」，不解决「什么时候可以读」。发送方写入到一半时接收方来读，读到的是半截数据；两个进程同时写同一块区域，数据会互相覆盖。因此必须配合同步手段，常见的三种如下：

| 同步手段 | 用法 | 注意事项 |
| --- | --- | --- |
| POSIX 命名信号量 `sem_open` | 用名字打开同一个信号量，`sem_wait` 等待、`sem_post` 通知 | 名字在 `/dev/shm/sem.*` 下，必须 `sem_unlink` 才会删除 |
| 进程间互斥锁与条件变量 | 把 `pthread_mutex_t` 放在共享内存中，用 `pthread_mutexattr_setpshared(PTHREAD_PROCESS_SHARED)` 初始化 | 只能初始化一次，由创建共享内存的一方完成 |
| eventfd | 一方写完后 `write` 一个计数，另一方在 epoll 中等待 | 只能通知，不能做互斥 |

这些同步原语在 glibc 里都建立在 futex（fast userspace mutex）之上：无竞争时只在用户空间改一个整数就完成加锁和解锁，出现竞争时才调用 `futex(FUTEX_WAIT)` 进入内核睡眠，由释放方 `futex(FUTEX_WAKE)` 唤醒。共享内存的生命周期取决于创建方式：`memfd` 对象在全部引用关闭后释放；`/dev/shm` 下的对象和 System V 共享内存则会一直存在，直到 `shm_unlink`、`IPC_RMID` 或系统重启，忘记清理是常见问题。

### POSIX 消息队列

`mq_open` 创建或打开一个消息队列，`mq_send` 与 `mq_receive` 收发消息。它与管道的区别是保留了消息边界，并且每条消息带有优先级，`mq_receive` 总是先取优先级最高的消息。数据同样经过内核，两次拷贝。Linux 把队列实现为 `/dev/mqueue` 下的文件，队列的名字在进程退出后仍然存在，直到 `mq_unlink`，`ls /dev/mqueue` 可以看到当前所有队列。默认限制比较小：单条消息最大 8KB、每个队列最多 10 条消息，相关参数在 `/proc/sys/fs/mqueue/` 下。没有消息时可以用带超时的 `mq_timedreceive`，或者用 `mq_notify` 注册一个信号或线程来接收通知。消息队列适合进程之间传递带优先级的结构化命令。

### eventfd

`eventfd(unsigned int initval, int flags)` 返回一个文件描述符，内核为它维护一个 64 位计数器：`write` 把写入的值累加到计数器上，`read` 在计数器非零时返回当前值并清零，为零时阻塞（设置了 `EFD_NONBLOCK` 则返回 `EAGAIN`）。它不传输数据，只传递「有事发生」这个事实，所以没有拷贝。eventfd 可以被 epoll 监听，这正是它的主要用途：在另一个线程或进程里唤醒阻塞在 `epoll_wait` 上的事件循环。它的生命周期跟随文件描述符，要跨进程使用必须通过 `fork` 继承或 `SCM_RIGHTS` 传递。eventfd 常与共享内存搭配，一个负责数据，一个负责通知。

### 信号

信号是内核向进程发送的异步通知，`kill` 或 `raise` 发送，`sigaction` 注册处理函数。它不传递数据，`sigqueue` 可以附带一个整数或指针，但仅此而已。信号的处理函数会在任意一个没有屏蔽该信号的线程上打断正常执行流，因此处理函数里只能调用异步信号安全函数，典型做法是在处理函数里只设置一个标志或 `write` 一个 eventfd，把真正的处理放到主循环里。标准信号（编号 1 到 31）不排队，连续发送多次可能只处理一次；实时信号（`SIGRTMIN` 到 `SIGRTMAX`）会排队。信号适合进程生命周期控制（`SIGTERM` 停止、`SIGHUP` 重新加载配置、`SIGCHLD` 得知子进程退出），不适合承载数据。写管道和 socket 时对端已关闭会触发 `SIGPIPE`，默认行为是终止进程，服务程序通常用 `signal(SIGPIPE, SIG_IGN)` 忽略它，或者给 `send` 加 `MSG_NOSIGNAL`，让错误以 `EPIPE` 的形式返回。

### Binder

Binder 是 Android 专用的 IPC 方式，通过 `/dev/binder` 驱动实现。接收方进程预先把驱动的一段内核缓冲区映射到自己的地址空间，发送方调用 `transact` 时数据由驱动 `copy_from_user` 拷入这段缓冲区，接收方直接读取，所以只有一次拷贝。调用是同步的，驱动还会记录调用方的 uid 和 pid，Binder 对象和文件描述符在传递时保持引用语义。它的限制是缓冲区只有约 1MB，适合系统服务这类数据量小的 RPC。细节见[《Android Binder 一次拷贝原理》](/android/binder-one-copy/)。

## 对比与选择

把上面七种方式的要点汇总成一张表：

| 方式 | 数据拷贝次数 | 同步方式 | 生命周期 | 适用场景 |
| --- | --- | --- | --- | --- |
| 管道 / 命名管道 | 2 次 | 阻塞读写 | 描述符全部关闭后释放；FIFO 的路径需手动删除 | 父子进程、shell 管道 |
| Unix 域套接字 | 2 次 | 连接与阻塞读写 | 套接字文件需 `unlink` | 本机服务间通信、传递文件描述符 |
| 共享内存 | 0 次 | 需自行配合信号量、互斥锁或 eventfd | 全部映射解除后释放，命名对象需显式删除 | 大块、高频的数据交换 |
| POSIX 消息队列 | 2 次 | 阻塞收发、`mq_notify` | 内核持久，`mq_unlink` 后释放 | 带优先级的结构化消息 |
| eventfd | 不传输数据 | 计数器与阻塞读 | 随文件描述符关闭 | 唤醒另一线程或进程中的事件循环 |
| 信号 | 不传输数据 | 异步中断 | 瞬时 | 进程控制与异常通知 |
| Binder | 1 次 | 同步调用，另有 `oneway` | 由驱动管理引用 | Android 系统服务 RPC |

选型时先问自己四个问题，顺序如下面的流程图。

{% mermaid %}
flowchart TD
    A["需要进程间通信"] --> B{"只是通知对方有事发生？"}
    B -- 是 --> C["eventfd，配合 epoll 使用"]
    B -- 否 --> D{"数据量大或交换频繁？"}
    D -- 是 --> E["共享内存，配合信号量或互斥锁"]
    D -- 否 --> F{"需要传递文件描述符？"}
    F -- 是 --> G["Unix 域套接字 + SCM_RIGHTS"]
    F -- 否 --> H{"需要消息边界或优先级？"}
    H -- 是 --> I["POSIX 消息队列"]
    H -- 否 --> J{"有亲缘关系且只传字节流？"}
    J -- 是 --> K["管道"]
    J -- 否 --> L["Unix 域套接字"]
{% endmermaid %}

## 两个代码例子

### 用 socketpair 传递文件描述符

文件描述符只是进程内的一个编号，跨进程传递时内核把同一个「打开文件描述」的引用装进接收方的描述符表，接收方得到一个新的编号。这个动作通过 `sendmsg` 的 `SCM_RIGHTS` 辅助消息完成。下面的例子用 `gcc fd_pass.c -o fd_pass` 编译，父进程把一个文件的描述符传给子进程，子进程不需要再 `open` 就能读文件。先是发送函数：

```c
// fd_pass.c（发送部分）
#include <sys/socket.h>
#include <string.h>

// 通过 sock_fd 发送文件描述符 fd。
// 数据部分固定发一个字节：只有控制消息而没有数据时 recvmsg 不会返回
static void send_fd(int sock_fd, int fd) {
    struct msghdr msg;
    struct iovec iov;
    char buf[1] = {'F'};
    char cmsg_buf[CMSG_SPACE(sizeof(int))];   // 控制消息按 int 对齐的缓冲区
    struct cmsghdr *cmsg;

    memset(&msg, 0, sizeof(msg));
    iov.iov_base = buf;
    iov.iov_len = sizeof(buf);
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = cmsg_buf;                // 辅助数据放在这里
    msg.msg_controllen = sizeof(cmsg_buf);

    cmsg = CMSG_FIRSTHDR(&msg);
    cmsg->cmsg_level = SOL_SOCKET;
    cmsg->cmsg_type = SCM_RIGHTS;              // 表示这条消息携带文件描述符
    cmsg->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(cmsg), &fd, sizeof(int)); // 写入要传递的描述符编号
    sendmsg(sock_fd, &msg, 0);
}
```

接收函数与主流程：

```c
// fd_pass.c（接收部分与 main）
#include <fcntl.h>
#include <stdio.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

// 从 sock_fd 接收一个文件描述符，返回它在当前进程中的新编号
static int recv_fd(int sock_fd) {
    char buf[1];
    char cmsg_buf[CMSG_SPACE(sizeof(int))];
    struct iovec iov = { buf, sizeof(buf) };
    struct msghdr msg = { .msg_iov = &iov, .msg_iovlen = 1,
                          .msg_control = cmsg_buf, .msg_controllen = sizeof(cmsg_buf) };
    if (recvmsg(sock_fd, &msg, 0) <= 0) return -1;
    struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
    int fd = -1;
    if (cmsg != NULL && cmsg->cmsg_type == SCM_RIGHTS) {
        memcpy(&fd, CMSG_DATA(cmsg), sizeof(int));   // 新编号与发送方的不同
    }
    return fd;
}

int main(void) {
    int sv[2];
    int file_fd = open("fd_pass.c", O_RDONLY);   // 要传递的文件
    socketpair(AF_UNIX, SOCK_STREAM, 0, sv);     // sv[0] 与 sv[1] 已互相连接

    if (fork() == 0) {                           // 子进程：接收并读文件
        close(sv[0]);
        int fd = recv_fd(sv[1]);
        char head[16] = {0};
        read(fd, head, sizeof(head) - 1);        // 直接读，无需再 open
        printf("child got fd=%d, head=%s\n", fd, head);
        fflush(stdout);                          // _exit 不会刷新 stdio 缓冲区
        close(fd);
        _exit(0);
    }
    close(sv[1]);                                // 父进程：发送
    send_fd(sv[0], file_fd);
    close(file_fd);
    close(sv[0]);
    wait(NULL);
    return 0;
}
```

把两个代码块按顺序拼在同一个文件里即可编译。运行后子进程打印的 fd 编号通常与父进程不同，但读出的内容相同。有两点需要留意：接收方拿到的描述符和发送方的指向同一个打开文件，共享文件偏移量，一方 `read` 之后另一方继续读会从新的位置开始；`sendmsg` 成功只表示描述符已进入内核队列，接收方必须调用 `recvmsg` 才能真正拿到它，若接收方在没有 `recvmsg` 的情况下关闭套接字，内核会自动关闭这个描述符。

### 用共享内存配合信号量交换数据

第二个例子用 POSIX 共享内存承载数据，用命名信号量保证子进程在父进程写完之后才读。信号量初值为 0，子进程 `sem_wait` 时阻塞，父进程写入后 `sem_post` 使计数变为 1，子进程被唤醒。glibc 2.34 之前的版本编译时需要追加 `-pthread -lrt`。

```c
// shm_sem.c：父进程写共享内存，子进程读完后再退出
#include <fcntl.h>
#include <semaphore.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>

typedef struct {
    char text[64];
} Shared;

int main(void) {
    /* 1. 创建共享内存对象并设置大小，/dev/shm/demo_shm 会随之出现 */
    int fd = shm_open("/demo_shm", O_CREAT | O_RDWR, 0600);
    ftruncate(fd, sizeof(Shared));
    Shared *shared = mmap(NULL, sizeof(Shared), PROT_READ | PROT_WRITE,
                          MAP_SHARED, fd, 0);
    close(fd);                                   /* 映射建立后描述符可以关闭 */

    /* 2. 创建信号量，初值 0。子进程通过 fork 继承同一个已打开的信号量 */
    sem_t *sema = sem_open("/demo_sem", O_CREAT, 0600, 0);

    if (fork() == 0) {                           /* 子进程：等数据就绪 */
        sem_wait(sema);                          /* 计数为 0，阻塞到 sem_post */
        printf("child read: %s\n", shared->text);
        fflush(stdout);                          /* _exit 不会刷新 stdio 缓冲区 */
        _exit(0);
    }

    strcpy(shared->text, "hello from parent");   /* 3. 父进程：先写数据 */
    sem_post(sema);                              /* 再通知，计数变为 1 */

    wait(NULL);
    sem_close(sema);
    sem_unlink("/demo_sem");                     /* 删除名字，否则残留在 /dev/shm */
    munmap(shared, sizeof(Shared));
    shm_unlink("/demo_shm");
    return 0;
}
```

没有亲缘关系的进程使用这段代码时，双方都用同一个名字调用 `sem_open` 与 `shm_open`，不经过 `fork`。这时要处理初始化竞争：创建共享内存的一方应使用 `O_CREAT | O_EXCL`，通过返回值是否为 `EEXIST` 判断自己是创建者还是后来者，只允许创建者执行 `ftruncate` 和初始化。把 `sem_wait` 那一行删掉，再让父进程在写入前先 `sleep(1)`，子进程就会读到空字符串，这就是「共享内存必须配合同步」的直接证据。不加这个延迟时，`fork` 之后通常是父进程先完成写入，子进程多半仍能读到完整数据，但这个顺序没有任何保证。

## 容易混淆的点

`fork` 之后父子进程哪些东西是共享的，取决于资源的类型。内存是写时复制的，`fork` 之后任意一方修改，自己拿到一份私有副本，另一方看不到；但 `MAP_SHARED` 映射的区域例外，它们始终指向同一块物理页，这也是共享内存的基础。文件描述符表被完整复制，但两份表里的每一项都指向同一个打开文件描述，所以文件偏移量、状态标志（`fcntl(F_SETFL)` 设置的 `O_NONBLOCK` 等）在父子之间共享，一方 `lseek` 会影响另一方。线程不会被复制：子进程只包含调用 `fork` 的那个线程。

由此引出多线程程序里 `fork` 的风险。假设线程 A 正持有 `malloc` 的锁时线程 B 调用了 `fork`，子进程里只有线程 B，线程 A 不存在，它持有的锁永远不会释放，子进程再调用 `malloc` 或 `printf` 就会死锁。POSIX 对此的规定是：多线程程序的子进程在调用 `exec` 之前只能调用异步信号安全函数。规避办法有三种：用 `pthread_atfork` 注册处理函数，在 `fork` 前由 `prepare` 处理函数加锁、`parent` 与 `child` 处理函数解锁；把 `fork` 安排在程序还没有创建其他线程的阶段；或者直接用 `posix_spawn` 代替 `fork` 加 `exec`。

文件描述符的引用关系也容易搞混。`fork` 复制的描述符与原描述符指向同一个打开文件；`SCM_RIGHTS` 传递过去的描述符同样指向那个打开文件，与 `fork` 的效果一样，区别只是接收方不要求亲缘关系。两种情况下，`close` 只减少打开文件描述的引用计数，计数归零时文件才真正关闭。`FD_CLOEXEC` 标志则是每个描述符各自的，不会因为共享打开文件而同步。Unix 域套接字传递描述符时可以用 `MSG_CMSG_CLOEXEC` 让接收到的描述符自动带上这个标志，避免再 `fork` 时泄漏给下一级子进程。

还有一个常见误解是把「共享内存」等同于「不需要同步」。共享内存省掉的是拷贝，并没有提供任何顺序保证；两个进程同时对同一块内存读写而没有同步，属于数据竞争，结果不可预测，这与多线程编程里的规则完全一样。

## 排查手段

多进程程序的问题通常表现为线程数异常、进程卡住、资源残留三类，对应的工具如下：

| 现象 | 可能原因 | 验证手段 |
| --- | --- | --- |
| 进程线程数持续增长 | 线程创建后没有 `join` 或分离，线程池泄漏 | `ps -T -p PID` 列出所有线程；`cat /proc/PID/status` 中的 `Threads` 字段 |
| 进程卡住不响应 | 某个线程阻塞在 `futex`、管道 `read` 或 `sem_wait` | `strace -f -p PID` 查看各线程阻塞在哪个系统调用；`cat /proc/PID/task/TID/stack` 查看内核栈（需要 root） |
| 共享内存或信号量残留 | 进程异常退出，没有执行 `shm_unlink` 或 `sem_unlink` | `ls /dev/shm` 查看 POSIX 对象；`ipcs -m`、`ipcs -s`、`ipcs -q` 查看 System V 对象，`ipcrm` 删除 |
| 子进程行为与预期不符 | 多线程程序里 `fork` 后调用了非异步信号安全函数 | `strace -f -e trace=clone,clone3,fork,vfork,execve,fcntl` 查看创建顺序，配合 gdb 附加到子进程看栈 |
| 传递的描述符读不到数据 | 读写偏移量被另一方移动，或接收方没有调用 `recvmsg` | `ls -l /proc/PID/fd` 对比两个进程中的描述符与指向的 inode；`cat /proc/PID/fdinfo/FD` 查看当前偏移量 |

几个命令的用法值得记住。`ps -T -p PID` 的输出里 `PID` 是线程组编号，`SPID` 是线程自己的 tid，与 `/proc/PID/task/` 下的目录名一一对应；`top -H -p PID` 可以按线程查看 CPU 占用。`strace` 加 `-f` 才会跟踪 `fork` 出来的子进程和 `clone` 出来的线程，输出中会直接显示 `clone(` 的标志位，这是验证 `pthread_create` 与 `clone` 对应关系最直接的方法。`ss -xap` 列出系统里的 Unix 域套接字及其所属进程，用来确认服务端是否已经 `bind` 成功。

面试中关于这个主题的追问，多数集中在三处：进程和线程的区别（从 `clone` 标志位回答）、上下文切换的成本（区分寄存器切换、页表切换与缓存影响）、IPC 方式的选择（按拷贝次数和是否需要同步来比较）。把上面的表和流程图讲清楚，比背「进程是资源分配的单位」更有说服力。

## 学习路径与参考资料

建议按下面的顺序练手，每一步都能在系统上观察到结果：

1. 写一个 `fork` 加管道的例子：父进程写、子进程读，用 `strace -f` 观察 `clone`、`write`、`read` 的顺序。
2. 把上文的文件描述符传递例子跑起来，用 `ls -l /proc/<子进程 PID>/fd` 看新编号，再修改程序让子进程先 `lseek` 后读，验证偏移量是共享的。
3. 跑共享内存与信号量的例子，删掉 `sem_wait` 观察效果，再用 `ls /dev/shm` 找到残留对象并手动删除。
4. 写一个多线程程序，用 `ps -T` 对比 tid，然后在子进程中调用 `printf` 复现死锁，用 gdb 附加查看阻塞位置。
5. 阅读 `man 7 pthreads` 与 `man 2 clone` 中关于标志位的说明，之后再看内核文档中与 futex 相关的部分。

参考资料：

- 《Operating Systems: Three Easy Pieces》中关于进程、线程与并发的章节
- 《Linux/UNIX 系统编程手册》（TLPI）中进程创建、管道、System V IPC 与内存映射相关章节
- 手册页：`man 7 pthreads`、`man 2 clone`、`man 7 pipe`、`man 7 unix`、`man 7 shm_overview`、`man 7 mq_overview`、`man 7 sem_overview`、`man 2 eventfd`、`man 7 signal`、`man 2 futex`
- 本系列延伸：[《Android Binder 一次拷贝原理》](/android/binder-one-copy/)、[《epoll 原理与事件循环》](/os/epoll-eventloop/)
