---
title: Android Binder 一次拷贝原理
categories: Android
cover: /img/covers/binder-one-copy.svg
tags:
  - IPC
  - 面试
series: Android 框架与图形
interview: true
difficulty: 3
original: true
abbrlink: 11563
date: 2026-12-25 14:00:00
---

Binder 是 Android 的进程间通信机制，应用与系统服务之间、应用与应用之间的大部分调用都经由它完成。这篇文章围绕「一次拷贝发生在哪里」把整条链路串起来：驱动怎样借助接收方的 mmap 省掉第二次拷贝，一次同步调用要经过哪些命令，ServiceManager、AIDL 与 libbinder 各自负责什么，以及事务大小、线程池、调用方身份这些在实际项目里最容易出问题的限制。读完后你可以独立写出 AIDL 双向通信的 demo，看懂 Native 服务的注册代码，并在调用变慢或抛出 `TransactionTooLargeException` 时知道从哪里查。前置知识是进程隔离、系统调用与 mmap 的基本概念，对进程与线程本身不熟悉的读者可以先看[《进程、线程与 IPC》](/os/process-vs-thread/)。

## Binder 要解决什么问题

Android 里一次很普通的操作，比如启动一个 Activity，就会触发应用进程与 system_server、system_server 与 zygote 之间的多次跨进程调用。这类调用有三个共同点：数据量不大，通常在几十字节到几 KB；要求像函数调用一样有去有回；服务端需要知道是谁在调用。拿这三个要求去对照传统的 IPC 方式，就能看出 Binder 为什么这样设计。

| 机制 | 数据拷贝次数 | 同步方式 | 能否得到调用方身份 | 使用成本 |
| --- | --- | --- | --- | --- |
| 管道 / 命名管道 | 2 次 | 阻塞读写隐式同步 | 不能 | 只能传字节流，匿名管道要求进程间有亲缘关系 |
| socket（含 Unix 域） | 2 次 | 连接与读写语义 | 不能，Unix 域 socket 可另用 `SO_PEERCRED` 取对端凭据 | 要自定义消息格式，处理连接管理 |
| 共享内存 | 0 次 | 自己实现，需要信号量或 futex | 不能 | 要处理同步、生命周期、创建与回收的归属 |
| Binder | 1 次 | 调用本身就是同步的，`oneway` 另有限制 | 驱动记录 uid / pid | 由系统提供，但事务大小受约 1MB 缓冲区限制 |

管道和 socket 的两次拷贝分别是：发送方调用 `write` 时数据从用户态拷进内核缓冲区，接收方调用 `read` 时再从内核缓冲区拷到自己的用户态缓冲区。共享内存把同一块物理页映射进两个进程，数据不需要拷贝，但「对方什么时候写完」要自己用信号量解决，谁负责创建、谁负责删除、进程退出后内存里的残留怎么处理，也都交给使用者；共享内存块本身也不携带发送方身份。

Binder 选了另一条路。数据仍然拷贝一次，但目的地是接收方已经映射好的内核缓冲区，接收方不需要第二次拷贝；调用的发起和返回由驱动串起来，客户端阻塞等待、服务端处理完再应答，同步是自带的；驱动在事务里填入调用方的 uid 和 pid，服务端直接读取。代价是缓冲区很小，大数据必须另走一路：通过 Binder 传一个文件描述符，再用共享内存承载真正的数据。图形缓冲区的传递就是这种分工，可以结合本站的 [Android BufferQueue 与 fence](/graphics/bufferqueue-fence/) 一起看。

## 全貌：一次 Binder 调用有哪些参与者

先看整体链路，后面各节都是对它的展开。

{% mermaid %}
flowchart TB
    subgraph Client["客户端进程"]
        P["Stub.Proxy"] -->|"transact 写入 Parcel"| BP["BinderProxy / BpBinder"]
    end
    subgraph Kernel["内核"]
        DRV["Binder 驱动：拷贝数据并挂到目标进程的队列"]
    end
    subgraph Server["服务端进程"]
        TP["Binder 线程池"] --> ST["Stub.onTransact"]
    end
    SM["ServiceManager：服务名到 Binder 的映射"]
    BP -->|"ioctl BINDER_WRITE_READ"| DRV
    DRV -->|"唤醒线程并返回 BR_TRANSACTION"| TP
    ST -->|"BC_REPLY"| DRV
    DRV -->|"BR_REPLY"| BP
    BP -->|"getService / addService"| SM
{% endmermaid %}

四个参与者各管一段。Binder 驱动位于内核源码的 `drivers/android/binder.c` 和 `binder_alloc.c`，负责每个进程的接收缓冲区、把事务投递到目标进程、维护跨进程的引用计数，以及在事务里记录调用方身份。libbinder 位于 AOSP 的 `frameworks/native/libs/binder/`，它把 ioctl 包装成 `transact` 和 `onTransact`，Java 层的 `Binder`、`BinderProxy` 是对它的 JNI 封装。ServiceManager 是一个用户态守护进程，它自己也是一个 Binder 服务，句柄固定为 0，内部保存「服务名 → Binder 引用」的映射。客户端和服务端则是使用方：客户端拿到的是代理对象（Java 侧是 `BinderProxy`，Native 侧是 `BpBinder`），服务端实现 `onTransact` 来处理请求。

## 一次拷贝发生在哪里

结论：拷贝发生在客户端调用 `transact` 时，由驱动执行 `copy_from_user`，把数据从客户端的用户态地址拷进「服务端进程通过 mmap 映射的那段内核缓冲区」。服务端读取时不再经过驱动，直接读自己地址空间里的映射区。

第一步在进程初始化时完成。libbinder 的 `ProcessState::self()` 打开 `/dev/binder` 之后立即调用一次 `mmap`，大小是 1MB 减去两页（按 4KB 页计算约 1016KB），首尾两页作为保护页不存放数据。这块区域属于内核，但被映射进了本进程的地址空间，而且是只读映射，进程不能通过它往回写。驱动之后凡是收到发给本进程的数据，都写到这块区域里，对应的物理页按需分配。只接收应答的纯客户端也要做这一步，因为同步调用的返回数据走的是同一条路径。

第二步在每次调用时发生。客户端把参数序列化进 `Parcel`，通过 `ioctl(BINDER_WRITE_READ)` 把 `BC_TRANSACTION` 命令连同目标句柄、数据地址和长度交给驱动。驱动根据目标句柄找到服务端进程，在服务端那块 mmap 区域里分配一段 `binder_buffer`，用 `copy_from_user` 把客户端的数据拷进去，再把事务挂到服务端的待处理队列。服务端的 Binder 线程被唤醒后，拿到的 `binder_transaction_data` 结构体里有一个指针，它指向的正是映射区内这段数据在本进程用户态的地址，`onTransact` 里的 `Parcel` 直接引用这块内存，不再拷贝。

对比一下省掉的是哪一次：socket 的接收方必须调用 `read`，把数据从内核缓冲区拷到自己的缓冲区；Binder 的接收方不需要这一步，因为内核缓冲区就在它自己的地址空间里。所谓「一次拷贝」指的是单向传输一次，服务端返回结果时是反方向的另一次拷贝，机制完全相同。

## 通信流程：一次同步调用经过的命令

所有 Binder 通信都只用一个 ioctl，命令码是 `BINDER_WRITE_READ`。调用方在一次 ioctl 里同时提交要写入的命令和一块用来接收返回命令的缓冲区，驱动先处理写缓冲区里的命令，再往读缓冲区里填命令。下面的时序图对应一次同步调用。

{% mermaid %}
sequenceDiagram
    participant C as 客户端线程
    participant D as Binder 驱动
    participant S as 服务端 Binder 线程
    C->>D: ioctl(BINDER_WRITE_READ)，内含 BC_TRANSACTION
    Note over D: copy_from_user 把数据写入服务端进程的 mmap 区域
    D->>S: 事务入队，唤醒线程，返回 BR_TRANSACTION
    Note over C,D: 客户端线程阻塞在 ioctl 中等待 BR_REPLY
    S->>S: Stub.onTransact 读取映射区并执行
    S->>D: ioctl(BINDER_WRITE_READ)，内含 BC_REPLY
    Note over D: copy_from_user 把返回数据写入客户端的 mmap 区域
    D-->>C: 返回 BR_REPLY，ioctl 结束
{% endmermaid %}

命令名的前缀有规律：`BC_` 开头的是进程写给驱动的命令（binder command），`BR_` 开头的是驱动返回给进程的命令（binder return）。读懂下面这几个就够用了。

| 命令 | 方向 | 含义 |
| --- | --- | --- |
| `BINDER_WRITE_READ` | 进程 → 驱动（ioctl 的参数） | 携带一个写缓冲区和一个读缓冲区，是全部通信的入口 |
| `BC_TRANSACTION` | 进程 → 驱动 | 发起一次调用，附带目标句柄、方法编号、数据地址与长度 |
| `BC_REPLY` | 进程 → 驱动 | 服务端对一个同步事务的应答 |
| `BR_TRANSACTION` | 驱动 → 进程 | 通知服务端线程处理一个事务，数据已在映射区 |
| `BR_REPLY` | 驱动 → 进程 | 通知客户端：应答数据已就绪 |
| `BR_TRANSACTION_COMPLETE` | 驱动 → 进程 | 本次事务已拷贝并入队，`oneway` 调用收到它就返回 |
| `BR_SPAWN_LOOPER` | 驱动 → 进程 | 目标进程没有空闲的 Binder 线程，要求再创建一个 |
| `BR_DEAD_REPLY` / `BR_FAILED_REPLY` | 驱动 → 进程 | 目标进程已死亡 / 接收方没有可用缓冲区，事务失败 |

服务端的 Binder 线程平时也阻塞在同一个 ioctl 里等待 `BR_` 命令，被唤醒后执行 `onTransact`，处理完再用 `BC_REPLY` 把结果写回去。客户端收到 `BR_REPLY` 后从应答 `Parcel` 中读出返回值，`transact` 才返回。

## ServiceManager 与 AIDL

ServiceManager 解决的是「客户端怎么拿到服务端的 Binder」这个问题。服务端启动时用 `addService` 登记一个名字，客户端用同一个名字查询，拿到的是指向服务端的 `BinderProxy`。ServiceManager 自己不需要被查找，因为它的句柄固定为 0，驱动遇到句柄 0 时直接返回 ServiceManager 对应的节点，libbinder 里的 `defaultServiceManager()` 做的就是这件事，再把结果包装成 `IServiceManager` 接口。下面是 Android 13 中 `IServiceManager` 常用的几个方法：

| 方法 | 作用 | 行为要点 |
| --- | --- | --- |
| `addService(name, binder, allowIsolated, dumpPriority)` | 注册服务 | 同名重复注册会被拒绝；普通应用进程会被 SELinux 策略拒绝 |
| `getService(name)` | 查询服务 | 服务未注册时会等待一小段时间，仍拿不到则返回 `nullptr` |
| `checkService(name)` | 查询服务 | 未注册时立即返回 `nullptr`，适合轮询 |
| `waitForService(name)` | 阻塞等待服务注册 | Android 11 起提供，适合依赖的服务启动顺序不确定的场景 |
| `listServices(dumpPriority)` | 列出已注册的名字 | `service list` 命令的来源 |

实际项目里更常见的情况是应用之间不经过 ServiceManager：服务端是一个 `Service`，客户端调用 `bindService`，系统（ActivityManager）把服务端 `onBind` 返回的 Binder 对象转交给客户端的 `onServiceConnected`。直接向 ServiceManager 注册的主要是 system_server 里的系统服务和 Native 守护进程，例如 SurfaceFlinger。

客户端和服务端之间约定方法编号与参数格式的方式是 AIDL。下面是一个接口定义，包含一个同步方法、一个 `oneway` 方法和一次反向调用：

```aidl
package com.example.calc;

// 客户端注册给服务端的回调接口，服务端用它反向调用客户端
oneway interface ICallback {
    void onResult(int value);
}

interface ICalc {
    // 同步方法：有返回值，客户端阻塞到服务端返回
    int add(int a, int b);
    // 传进来的 ICallback 在服务端是一个代理对象
    void registerListener(ICallback cb);
    // 异步方法：没有返回值，不能有 out / inout 参数
    oneway void log(String msg);
}
```

构建工具会据此生成 `ICalc.Stub` 和 `ICalc.Stub.Proxy`。下面是 Android 13 生成的 Java 代码去掉无关方法后的样子，先看服务端的 `Stub`：

```java
// ICalc.java（生成代码节选）
public abstract static class Stub extends android.os.Binder implements ICalc {
    private static final java.lang.String DESCRIPTOR = "com.example.calc.ICalc";
    static final int TRANSACTION_add = android.os.IBinder.FIRST_CALL_TRANSACTION;

    public static ICalc asInterface(android.os.IBinder obj) {
        if (obj == null) return null;
        // 同进程时拿到的就是 Stub 本身，调用不经过驱动
        android.os.IInterface iin = obj.queryLocalInterface(DESCRIPTOR);
        if (iin != null && iin instanceof ICalc) return (ICalc) iin;
        return new ICalc.Stub.Proxy(obj);
    }

    @Override
    public boolean onTransact(int code, android.os.Parcel data,
                              android.os.Parcel reply, int flags)
            throws android.os.RemoteException {
        java.lang.String descriptor = DESCRIPTOR;
        if (code >= android.os.IBinder.FIRST_CALL_TRANSACTION
                && code <= android.os.IBinder.LAST_CALL_TRANSACTION) {
            data.enforceInterface(descriptor);       // 与 Proxy 写入的描述符比对
        }
        switch (code) {
            case TRANSACTION_add: {
                int _arg0;
                _arg0 = data.readInt();
                int _arg1;
                _arg1 = data.readInt();
                int _result = this.add(_arg0, _arg1);     // 调到服务端的实现
                reply.writeNoException();
                reply.writeInt(_result);
                break;
            }
            default:
                return super.onTransact(code, data, reply, flags);
        }
        return true;
    }
}
```

再看客户端的 `Proxy`，`add` 方法里只做序列化和一次 `transact`：

```java
// ICalc.java（生成代码节选）
private static class Proxy implements ICalc {
    private android.os.IBinder mRemote;
    Proxy(android.os.IBinder remote) { mRemote = remote; }

    @Override
    public int add(int a, int b) throws android.os.RemoteException {
        android.os.Parcel _data = android.os.Parcel.obtain();
        android.os.Parcel _reply = android.os.Parcel.obtain();
        int _result;
        try {
            _data.writeInterfaceToken(DESCRIPTOR);
            _data.writeInt(a);
            _data.writeInt(b);
            // 第四个参数 0 表示同步事务；oneway 方法在这里传 FLAG_ONEWAY，且不传 reply
            boolean _status = mRemote.transact(Stub.TRANSACTION_add, _data, _reply, 0);
            _reply.readException();
            _result = _reply.readInt();
        } finally {
            _reply.recycle();
            _data.recycle();
        }
        return _result;
    }
}
```

两段代码是一一对应的，这种对应关系就是 AIDL 的全部内容：

| Proxy 里的动作 | Stub 里的对应位置 |
| --- | --- |
| `mRemote.transact(Stub.TRANSACTION_add, _data, _reply, 0)` | `onTransact` 进入 `case TRANSACTION_add` |
| `_data.writeInterfaceToken(DESCRIPTOR)` | `data.enforceInterface(descriptor)` 校验接口描述符一致 |
| 按顺序 `writeInt(a)`、`writeInt(b)` | 按相同顺序 `readInt()` |
| `_reply.readException()`、`readInt()` | `reply.writeNoException()`、`writeInt(_result)` |
| flags 传 `FLAG_ONEWAY` | 驱动按异步事务处理，`reply` 为 null |

方法编号从 `FIRST_CALL_TRANSACTION`（值为 1）起按 AIDL 中的声明顺序递增。接口发布之后再新增方法要加在末尾，插在中间会让新旧版本的编号错位。

## Native 侧：几个必须认识的类和函数

Java 层的 `transact` 最终都落到 libbinder，系统服务和 Native 守护进程更是直接使用它。下面的示例基于 Android 13 的源码，依赖 AOSP 内部的 libbinder（不是 NDK），接口定义沿用上一节的 `ICalc.aidl`，由 AIDL 编译器生成 C++ 的 `BnCalc` 和 `BpCalc`，放在与包名对应的命名空间 `com::example::calc` 中。

```cpp
#include <binder/IPCThreadState.h>
#include <binder/ProcessState.h>
#include <binder/IServiceManager.h>
#include <com/example/calc/ICalc.h>    // AIDL 为 ICalc.aidl 生成的头文件

using namespace android;
using namespace com::example::calc;

// 服务端：继承 AIDL 生成的 BnCalc，它本身就是 BBinder 的子类
class CalcService : public BnCalc {
public:
    // 方法运行在 Binder 线程上，不要在里面做长时间阻塞操作
    binder::Status add(int32_t a, int32_t b, int32_t* result) override {
        *result = a + b;
        return binder::Status::ok();
    }

    // 接口里的其余方法也必须全部实现，否则类仍是抽象类，无法 new 出来
    binder::Status registerListener(const sp<ICallback>& cb) override {
        return binder::Status::ok();
    }

    binder::Status log(const String16& msg) override {
        return binder::Status::ok();
    }
};

int main() {
    // 1. 打开 /dev/binder 并 mmap 接收缓冲区，每个进程只执行一次
    sp<ProcessState> proc = ProcessState::self();
    // 线程池上限必须在 startThreadPool() 之前设置
    proc->setThreadPoolMaxThreadCount(4);
    // 2. 启动线程池，创建第一个 Binder 线程，之后由驱动按需要求扩容
    proc->startThreadPool();

    // 3. 注册到 ServiceManager，名字就是客户端查找时用的字符串
    sp<IServiceManager> sm = defaultServiceManager();
    status_t err = sm->addService(String16("calc"), new CalcService(),
                                  false /* allowIsolated */);
    if (err != NO_ERROR) return 1;

    // 4. 当前线程加入线程池，循环处理入站事务，正常情况下不会返回
    IPCThreadState::self()->joinThreadPool();
    return 0;
}
```

客户端只需要拿到服务并转换成接口：

```cpp
sp<IServiceManager> sm = defaultServiceManager();
// 没有注册时立即返回 nullptr，适合先判断再用
sp<IBinder> binder = sm->checkService(String16("calc"));
if (binder == nullptr) return 1;
// interface_cast 得到的是 BpCalc，方法内部调用 transact
sp<ICalc> svc = interface_cast<ICalc>(binder);
int32_t sum = 0;
binder::Status st = svc->add(1, 2, &sum);   // 同步调用，返回前服务端已执行完
```

这几个类和函数各自负责的事情如下：

| 名称 | 用途 | 使用要点 |
| --- | --- | --- |
| `sp<IBinder>` | 指向 `IBinder` 的强引用智能指针 | 指向远端代理时，引用计数的变化会同步到驱动，驱动据此决定何时释放服务端对象 |
| `ProcessState::self()` | 返回进程单例，首次调用时打开驱动设备并完成 mmap | 每个进程只打开一次；设备可以是 `/dev/binder`、`/dev/hwbinder` 或 `/dev/vndbinder` |
| `setThreadPoolMaxThreadCount(n)` | 设置线程池最多创建多少个 Binder 线程 | 必须在 `startThreadPool()` 之前调用，之后调用不生效 |
| `startThreadPool()` | 启动线程池并创建第一个线程 | 之后驱动会通过 `BR_SPAWN_LOOPER` 要求补充线程，直到达到上限 |
| `IPCThreadState::self()` | 返回当前线程的单例，保存着本线程的调用方身份和收发缓冲区 | `getCallingUid()`、`clearCallingIdentity()` 都在它上面 |
| `joinThreadPool()` | 让当前线程进入循环，处理入站事务 | 不在循环里时当前线程不处理 Binder 请求 |
| `defaultServiceManager()` | 返回 ServiceManager 的 `IServiceManager` 代理 | 实际是句柄 0 的 `BpBinder` 加一次 `interface_cast` |

## 关键参数与限制

Binder 的限制几乎都来自那块约 1MB 的接收缓冲区，理解了「它由整个进程共享」这一点，后面的限制都能推出来。下表以 Android 13 为准：

| 限制项 | 取值 | 说明 |
| --- | --- | --- |
| 接收缓冲区大小 | 1MB 减去两页，约 1016KB | 由 `ProcessState` 打开驱动时 mmap，进程内所有在途事务共用 |
| `oneway` 事务可用空间 | 接收缓冲区的一半 | 驱动为异步事务单独记录剩余空间，防止它们占满缓冲区 |
| 单个事务的大小 | 不超过接收缓冲区的剩余空间 | 没有独立的「单事务上限」，并发事务多时可用空间更小 |
| 线程池上限 | 默认 15（`ProcessState.cpp` 中的 `DEFAULT_MAX_BINDER_THREADS`） | 用 `setThreadPoolMaxThreadCount` 调整，调整须在 `startThreadPool()` 之前 |
| 传输的内容 | 值数据被拷贝，Binder 对象和文件描述符传的是引用 | 传文件描述符时接收方得到一个新的编号，指向同一个打开文件 |

`oneway` 是最容易被简化讲述的参数。它的语义是异步、不等待返回，但有几个限制：方法必须没有返回值，参数只能是 `in` 方向；调用在驱动完成拷贝并入队后返回（也就是收到 `BR_TRANSACTION_COMPLETE` 时），并不代表服务端已经处理；发往同一个 Binder 对象的 `oneway` 事务会按发送顺序依次处理，驱动在前一个处理完之前不会派发下一个，所以对同一个服务不会乱序，但发往不同 Binder 对象的 `oneway` 事务可以并发；`oneway` 只能使用接收缓冲区的一半，服务端处理不过来时，这部分空间会被在途事务占满，后续事务直接失败而不是排队。

事务超限时的表现取决于大小。Java 层收到 `BR_FAILED_REPLY` 后，`Parcel` 大于 200KB 时抛出 `TransactionTooLargeException`；更小的事务失败时抛的却是 `DeadObjectException`，异常信息里会提示「remote process probably died, but this could also be caused by running out of (binder) buffer space」。实际项目里更常见的坑是后者：服务端活着，客户端却收到 `DeadObjectException`，原因是对端积压了太多未处理的 `oneway` 事务。

还有一条限制关于传输的内容。通过 `Parcel` 传一个 Binder 对象，接收方拿到的是一个代理，驱动在两边维护引用计数，传的从来不是原始内存。传文件描述符时，驱动会在接收方进程里复制一个新的描述符，它和发送方的描述符指向同一个打开文件，共享文件偏移量和状态标志。

## 身份校验与死亡通知

Binder 驱动在构造事务时，会把发送方的 uid 和 pid 写进 `binder_transaction_data` 的 `sender_euid` 和 `sender_pid` 字段，这两个值取自内核的 `current` 任务，发送方无法伪造。libbinder 收到 `BR_TRANSACTION` 后把它们保存到当前线程的 `IPCThreadState` 中，服务端通过下列接口读取和操作：

| 接口 | 作用 | 容易出错的地方 |
| --- | --- | --- |
| `Binder.getCallingUid()` / `getCallingPid()` | 返回当前事务发送方的 uid / pid | 只在处理该事务的线程上有效，把任务转发到其他线程后读到的不再是原调用方 |
| `Binder.clearCallingIdentity()` | 清除当前线程的调用方身份，返回用于恢复的 token | 忘记在 `finally` 里恢复，这个 Binder 线程之后的权限判断都会出错 |
| `Binder.restoreCallingIdentity(token)` | 恢复到 `clearCallingIdentity` 之前的身份 | token 要在同一个线程上使用 |
| `linkToDeath(recipient, flags)` | 注册死亡通知，返回 `false` 表示对方已经死亡 | 同一个 recipient 重复注册会抛 `NoSuchElementException` |
| `unlinkToDeath(recipient, flags)` | 取消死亡通知 | 不再需要时不取消，会让 recipient 对象一直无法回收 |

一个典型的正确用法：服务端收到调用后需要访问自己的资源，而内部接口会再次检查调用方权限，此时 `getCallingUid()` 返回的仍是外部调用方，检查会失败。做法是先清除身份，访问完再恢复：

```java
public int readConfig(String name) {
    // 身份保存在线程上，先把调用方记下来，后面写日志要用
    int callerUid = Binder.getCallingUid();
    long token = Binder.clearCallingIdentity();
    try {
        return loadFromDisk(name);   // 内部用本进程身份做权限检查
    } finally {
        Binder.restoreCallingIdentity(token);
    }
}
```

反过来，需要以调用方身份做权限判断时，必须在切换线程之前把 uid 取出来随任务一起传递，`onTransact` 是在 Binder 线程上执行的，等任务被投递到工作线程后，`getCallingUid()` 已经不是原来那个值。

`linkToDeath` 用来监听服务端进程死亡。参数是一个实现了 `DeathRecipient` 接口的对象，服务端进程被杀后驱动会通知客户端，`binderDied()` 在客户端的 Binder 线程上被调用，不在主线程，里面不能直接操作 UI，也不能做耗时操作。返回值为 `false` 说明注册时对方已经死亡，这种情况下应该直接走重连逻辑。客户端缓存了服务端的 Binder 时，应当同时注册死亡通知，在回调里清理缓存并重新 `getService`。

## 常见误解、排查手段与学习路径

几条经常被讲错的说法。其一，认为 mmap 是发送方做的，实际上映射的是接收方的地址空间，每个进程为「发给自己的数据」做一次映射。其二，把 Binder 与共享内存一样算作不发生拷贝，`copy_from_user` 确实执行了一次，只是省掉了接收方的那一次。其三，认为 ServiceManager 是独立于 Binder 之外的查找服务，它自己就是一个 Binder 服务，客户端查服务的过程同样是一次 `transact`。其四，认为 `oneway` 一定不会阻塞，调用方虽然不等服务端处理，但驱动在拷贝数据前要先拿到接收方的缓冲区，拿不到就直接失败。

排查 Binder 问题时，先分清是找不到服务、事务失败，还是调用阻塞，再选择对应的工具：

| 现象 | 可能原因 | 验证手段 |
| --- | --- | --- |
| `getService` 返回 null | 服务未注册或名字不一致；注册被 SELinux 拒绝 | `adb shell service list` 查看已注册的名字；在 logcat 中搜索 `avc: denied` |
| 抛出 `TransactionTooLargeException` | 单个 `Parcel` 超过接收方剩余缓冲区 | logcat 中有带 `Out of buffers` 与 `parcelSize` 的 E 级日志；拆小数据或改传文件描述符 |
| 小事务抛出 `DeadObjectException`，服务端却活着 | 接收方缓冲区被在途事务占满，常见于 `oneway` 积压 | 查看 `/dev/binderfs/binder_failed_transaction_log` |
| 调用长时间不返回，随后 ANR | 服务端 `onTransact` 耗时，或线程池已满导致事务排队 | 查看 `/dev/binderfs/binder_transactions`，可以看到每个在途事务的发送方和接收方线程 |
| Binder 线程数涨到上限后不再增加 | 服务端处理速度跟不上 | 查看 `/dev/binderfs/binder_proc/<pid>`，对照 `setThreadPoolMaxThreadCount` 的值 |

`/proc` 与 debugfs 下的节点随版本变化：Android 7 及更早在 `/proc/binder/`，Android 8 和 9 在 `/sys/kernel/debug/binder/`，Android 10 起改用 binderfs，默认挂载点是 `/dev/binderfs/`，需要 root 权限。分析跨进程调用链时用 Perfetto 或 systrace，打开 `binder_driver` 跟踪类别后，客户端的调用切片和服务端的处理切片会被关联起来，可以直接看到一次调用在两个进程里各花了多少时间。

学习路径建议分三步，每一步都有明确的产出：

1. 写一个 AIDL 双向通信的 demo：服务端在 `AndroidManifest.xml` 中声明 `android:process=":remote"`，客户端通过 `bindService` 调用 `add`，再注册 `ICallback` 让服务端反向调用客户端。在 `onTransact` 中打印当前线程是否为主线程，并在服务端人为 `sleep`，观察客户端的 ANR。
2. 读 libbinder：按 `IPCThreadState.cpp` 的 `transact`、`waitForResponse`、`executeCommand` 和 `ProcessState.cpp` 的 `self`、`startThreadPool` 的顺序读，重点是看懂 `Parcel` 与 `BC_TRANSACTION` 的对应关系。有 userdebug 设备时，用 `strace -e trace=ioctl` 观察第 1 步 demo 进程的 ioctl 参数。
3. 读驱动：`drivers/android/binder.c` 按 `binder_ioctl`、`binder_thread_write`、`binder_transaction`、`binder_thread_read` 的顺序，`binder_alloc.c` 看缓冲区分配和 `copy_from_user` 的位置。

面试里关于 Binder 的追问大多落在上面几节：拷贝发生在哪一步、ServiceManager 的作用、`oneway` 的语义、客户端怎样知道服务端死了。回答时带上命令名和源码位置，比只给结论更有说服力。

### 参考资料

- AOSP 源码：`frameworks/native/libs/binder/`（`IPCThreadState.cpp`、`ProcessState.cpp`、`IServiceManager.cpp`），`frameworks/base/core/jni/android_util_Binder.cpp`
- Linux 内核：`drivers/android/binder.c`、`drivers/android/binder_alloc.c`
- Android 官方文档：Bound services、Interface definition language (AIDL)、Overview of the Android Binder
- 延伸阅读：《Android 进阶之光》Binder 章节；本站[《Android 渲染上屏全链路》](/graphics/pixel-to-screen/)中 BufferQueue 与 Binder 的协作；切回主线程的处理方式见[《Handler 与 Looper 原理》](/android/handler-looper/)
