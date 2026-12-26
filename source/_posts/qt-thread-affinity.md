---
title: Qt 线程亲和性与 moveToThread
categories: Qt
cover: /img/covers/qt-thread-affinity.svg
tags:
  - Qt
  - 信号槽
  - 多线程
  - 事件循环
  - 面试
series: Qt 机制与渲染
interview: true
difficulty: 3
original: true
abbrlink: 41550
date: 2026-12-26 11:00:00
---

把对象 `moveToThread` 到工作线程之后，在主线程直接调用它的函数，代码仍然在主线程执行；继承 `QThread` 并在子类里写的槽函数，也仍然在创建 `QThread` 对象的线程里执行。这两类问题来自同一个概念：线程亲和性。这篇文章讲清楚 `QObject` 的线程归属怎样决定槽函数的执行线程和事件的分发线程，给出 worker 对象的标准写法，并把跨线程调用、定时器、对象释放中的常见错误逐条对应到 Qt 实际输出的警告文本。读完之后，你可以根据 `connect` 的参数判断任意一个槽会在哪个线程执行，能在项目里正确使用 `moveToThread`，也能在程序卡死或随机崩溃时用打印和调试器定位到线程归属的错误。文中的 API 以 Qt 6.5 LTS 为例，版本之间有差别的地方会单独注明；阅读前需要了解 C++ 继承、信号槽的写法和事件循环的概念，不熟悉信号槽机制可以先读[《Qt 信号槽原理》](/qt/qt-signal-slot/)。

## 1. 线程亲和性决定什么

每个 `QObject` 都属于某一个线程，这个归属关系叫线程亲和性（thread affinity）。对象默认属于创建它的线程，之后可以用 `moveToThread()` 改变。有两个函数分别回答“对象属于谁”和“代码运行在哪”：

```cpp
#include <QDebug>
#include <QObject>
#include <QThread>

QObject object;                            // 在哪个线程创建，就属于哪个线程
qDebug() << object.thread();               // 对象属于哪个线程
qDebug() << QThread::currentThread();      // 正在执行这行代码的线程
```

`object.thread()` 是 `QObject` 的成员函数，返回对象所属的 `QThread` 指针；`QThread::currentThread()` 是静态函数，返回当前正在执行的线程对应的 `QThread` 指针。在主线程里执行这两行，输出相同，都是 `QThread(0x55a3f1dda690)` 这样的形式，括号里是 `QThread` 对象的地址。给线程对象设置过 `objectName` 之后，地址后面会多出一段 `, name = "..."`，第 3 节会利用它区分线程。

线程亲和性决定两件事。第一，排队连接的槽函数在接收者对象所属的线程里执行，排队连接指显式的 `Qt::QueuedConnection`，以及收发双方不在同一线程时的 `Qt::AutoConnection`。第二，通过 `QCoreApplication::postEvent()` 投递给对象的事件，由对象所属线程的事件循环取出并分发。定时器的 `timeout` 信号、`deleteLater()` 投递的删除事件、网络和子进程对象的通知，走的都是这条路。

它不约束直接调用。在任何线程里写 `worker->doWork()`，代码都在调用者所在的线程执行，`QObject` 既不检查也不报警。`Qt::DirectConnection` 的槽同理。很多教程把 `moveToThread` 解释成“把对象搬到另一个线程去执行”，这个说法会让人以为对象的所有代码都换了一个线程，实际项目里更常见的坑正是主线程直接调用了工作线程对象的方法。

下面这张图是全文的判定规则：一个槽函数在哪个线程执行，只取决于连接类型和接收者所属的线程，与信号从哪个线程发出无关。

{% mermaid %}
flowchart TD
    A["信号被发射"] --> B{"连接类型"}
    B -->|"Direct"| C["在发射信号的线程立即调用槽"]
    B -->|"Queued"| E["拷贝参数，事件进入接收者线程的队列"]
    B -->|"BlockingQueued"| F["投递事件，发射线程阻塞到槽返回"]
    B -->|"Auto（默认）"| D{"接收者所属线程是当前线程？"}
    D -->|"是"| C
    D -->|"否"| E
    E --> G{"接收者线程有事件循环在运行？"}
    F --> G
    G -->|"是"| H["事件循环取出事件，在接收者线程调用槽"]
    G -->|"否"| I["事件留在队列里，槽不会执行"]
{% endmermaid %}

图中最下方的判断经常被忽略：接收者所属的线程必须运行事件循环，排队的调用才会执行。`QThread::start()` 启动的线程默认会进入事件循环；线程池里的线程、重写了 `run()` 却没有调用 `exec()` 的线程则不会，第 6 节会讲这两种情况。排队连接还要求参数能够被拷贝，自定义类型需要注册，这部分在[《Qt 信号槽原理》](/qt/qt-signal-slot/)里有说明。

## 2. moveToThread 的规则与限制

`QObject::moveToThread(QThread *targetThread)` 把对象及其所有子对象的线程亲和性改为 `targetThread`。Qt 6.7 之前它返回 `void`，失败时只有警告；Qt 6.7 起返回 `bool`，移动成功返回 `true`。它没有看上去那么自由，下面每条规则都对应固定的输出或现象。表中的警告文本在 Linux 的 Qt 6.4 上实测得到，并与 Qt 6.8 源码中的字符串核对过。

| 规则 | 违反时的输出或现象 |
| --- | --- |
| 对象不能有父对象 | `QObject::moveToThread: Cannot move objects with a parent`，对象不移动 |
| 窗口控件不能移动 | `QObject::moveToThread: Widgets cannot be moved to a new thread`，对象不移动 |
| 只能在对象当前所属的线程里调用 | `QObject::moveToThread: Current thread (0x7ffe5e6e0e10) is not the object's thread (0x557f549c3690).`，下一行是 `Cannot move to target thread (0x7ffe5e6e0e10)`，对象不移动 |
| 没有父对象的成员对象不会跟着移动 | 没有任何输出，成员的 `thread()` 仍指向原来的线程 |
| 移到没有事件循环的线程 | 没有任何输出，对象收不到事件：排队的槽不执行，定时器不触发 |

父子对象必须属于同一个线程，所以有父对象的对象不能单独移动，要移动就移动它最上层的祖先，子对象会随之一起移动。反过来的操作同样被拒绝：把一个主线程的对象设置为工作线程对象的子对象，输出 `QObject::setParent: Cannot set parent, new parent is in a different thread`；在 `run()` 里创建对象时把 `QThread` 对象自己（`this`）当作父对象，输出 `QObject: Cannot create children for a parent that is in a different thread.`，因为 `QThread` 对象属于创建它的线程，不属于 `run()` 所在的线程。这也解释了 worker 为什么不能有父对象，第 3 节会用 `finished` 信号连接 `deleteLater` 来管理它的生命周期。

窗口类对象不能移动。`QWidget` 及其子类只能在主线程使用，主线程指创建 `QCoreApplication` 的线程。把耗时计算放到工作线程、把界面更新留在主线程，这是唯一可行的结构。

`moveToThread` 只能在对象当前所属的线程里调用，可以理解为只能“推”、不能“拉”：主线程里的对象要由主线程的代码移动到工作线程，工作线程里的代码不能把一个主线程对象拉过来。唯一的例外是 `thread()` 返回 `nullptr` 的对象，它们不属于任何线程，可以被当前线程接管。实际项目中犯这个错误，通常是在工作线程的槽里对主线程对象调用了 `moveToThread`，这时对象不会移动，之后的排队调用仍然按原来的线程分发。

成员对象不会自动成为子对象。`QTimer timer;` 这样的值成员，或者用 `new QTimer` 创建却没有传父对象的指针成员，在宿主对象移动之后仍留在原来的线程。第 6 节用定时器演示这个问题和修复方法。

`moveToThread` 不检查目标线程有没有事件循环，所以“只能把对象移动到另一个有事件循环的线程”是使用上的约束，不是函数会替你拦截的条件。对象移到没有事件循环的线程之后仍然可以被直接调用，但所有排队调用和定时器都会失效，而且没有任何提示。

移动时还有三个行为值得知道。移动之前 Qt 会给对象发送 `QEvent::ThreadChange` 事件；已经投递给这个对象、尚未处理的事件会从原线程的队列转到目标线程的队列，之后由目标线程执行；对象上正在运行的定时器会先在原线程停止，再在目标线程用相同的间隔重新启动，所以反复移动对象会让定时器事件不断被推迟。如果传入 `nullptr`，对象及其子对象不再属于任何线程，此后不再处理任何事件。

### QThread 对象属于哪个线程

`QThread` 对象本身也是一个 `QObject`，它永远属于创建它的线程。`start()` 之后，新线程执行的是 `QThread::run()`，默认实现调用 `exec()` 进入事件循环。也就是说，构造函数在创建线程里执行，`run()` 在新线程里执行，`QThread` 对象自己的槽函数则属于创建线程。官方文档的表述是：`QThread` 实例住在实例化它的旧线程里，而不是调用 `run()` 的新线程里，它所有的排队槽函数和 `invokeMethod` 调用都会在旧线程里执行。

这条规则解释了一个高频错误：继承 `QThread`，在子类里添加槽函数，再用排队连接去调用，槽函数会在创建 `QThread` 对象的线程里执行，而不是在新线程里。想让代码在新线程里执行，要么把逻辑写进 `run()`，要么使用下一节的 worker 对象模式。

## 3. 标准写法：Worker 对象加 QThread

worker 对象模式把“线程”和“工作代码”分开：`QThread` 只负责提供线程和事件循环，工作代码写在一个普通的 `QObject` 子类里，再把这个对象移动到线程中。下面是完整的最小工程，两个类放在 `worker.h` 里，`main()` 负责组装。

```cpp
#pragma once
#include <QDebug>
#include <QObject>
#include <QThread>

class Worker : public QObject {
    Q_OBJECT
public slots:
    void doWork(int id)
    {
        qDebug() << "doWork" << id << QThread::currentThread();
        emit resultReady(id);
    }

signals:
    void resultReady(int id);
};

class Controller : public QObject {
    Q_OBJECT
public slots:
    void handleResult(int id)
    {
        qDebug() << "handleResult" << id << QThread::currentThread();
        emit allDone();
    }

signals:
    void request(int id);
    void allDone();
};
```

```cpp
#include <QCoreApplication>
#include <QDebug>
#include <QObject>
#include <QThread>
#include "worker.h"

int main(int argc, char *argv[])
{
    QCoreApplication app(argc, argv);
    QThread::currentThread()->setObjectName("main");    // 只为让调试输出易读

    Controller controller;
    QThread workerThread;
    workerThread.setObjectName("worker");               // 同上
    auto *worker = new Worker;                          // 不能有父对象
    worker->moveToThread(&workerThread);

    QObject::connect(&controller, &Controller::request, worker, &Worker::doWork);
    QObject::connect(worker, &Worker::resultReady, &controller, &Controller::handleResult);
    QObject::connect(&controller, &Controller::allDone, &app, &QCoreApplication::quit);
    QObject::connect(&workerThread, &QThread::finished, worker, &QObject::deleteLater);

    workerThread.start();
    emit controller.request(1);

    const int exitCode = app.exec();
    workerThread.quit();
    workerThread.wait();
    return exitCode;
}
```

运行输出如下，地址每次运行都不同：

```text
doWork 1 QThread(0x7fffb3218ba0, name = "worker")
handleResult 1 QThread(0x5572023ca690, name = "main")
```

`doWork` 在工作线程里执行，`handleResult` 回到主线程，两次线程切换都由排队连接完成。整段代码的时序如下图所示。

{% mermaid %}
sequenceDiagram
    participant M as 主线程
    participant W as 工作线程
    M->>W: new Worker，moveToThread，然后 start()
    M->>M: emit request(1)，事件被投递到工作线程
    W->>W: 事件循环取出事件，在工作线程执行 doWork(1)
    W->>M: emit resultReady(1)，事件被投递到主线程
    M->>M: 执行 handleResult(1)，emit allDone，主事件循环退出
    M->>W: quit() 请求工作线程的事件循环退出
    W->>W: run() 返回前发出 finished，Worker 被删除
    M->>W: wait() 返回，线程结束
{% endmermaid %}

每一步为什么必要：

| 代码 | 作用 |
| --- | --- |
| `auto *worker = new Worker;` | 在堆上创建，不传父对象。有父对象时 `moveToThread` 会失败；创建时 `worker` 属于主线程 |
| `worker->moveToThread(&workerThread);` | 把 `worker` 的线程亲和性改为 `workerThread` 管理的线程，此后 `worker->thread()` 返回 `&workerThread` |
| `connect(&controller, &Controller::request, worker, &Worker::doWork)` | 主线程到工作线程的通道。接收者是 `worker`，跨线程时 `AutoConnection` 自动变成排队连接，`doWork` 在工作线程执行 |
| `connect(worker, &Worker::resultReady, &controller, &Controller::handleResult)` | 工作线程到主线程的回传。接收者 `controller` 属于主线程，`handleResult` 排队到主线程执行 |
| `connect(&workerThread, &QThread::finished, worker, &QObject::deleteLater)` | 负责 `worker` 的释放。`worker` 没有父对象，不能依靠父对象来删除它 |
| `workerThread.start();` | 启动线程。新线程创建事件分发器、发出 `started` 信号，然后进入 `run()`，默认的事件循环从此开始处理 `worker` 的事件 |
| `emit controller.request(1);` | 发出任务。此时工作线程可能还没启动，但 `postEvent()` 是线程安全的，事件会进入目标线程的队列，等事件循环运行后执行 |
| `app.exec()` 返回后调用 `workerThread.quit()` | 通知工作线程的事件循环退出。`quit()` 是线程安全的，等价于 `exit(0)` |
| `workerThread.wait()` | 阻塞当前线程，直到工作线程从 `run()` 返回。不等待的话，栈上的 `workerThread` 析构时线程可能还在运行，程序会直接终止 |

`finished` 连接 `deleteLater` 是官方文档推荐的 worker 释放方式，它依赖两个事实。`QThread::finished()` 在工作线程里发出，时机是 `run()` 已经返回、事件循环已经停止之后；信号发出后线程会处理队列里剩余的延迟删除事件，然后才真正结束。连接到 `deleteLater` 时，接收者 `worker` 属于工作线程，发射信号的也是工作线程，所以这是一次同线程的直接调用，`deleteLater()` 在工作线程里投递一个延迟删除事件，随后由线程结束前的清理步骤执行。结果是 `Worker` 的析构函数在工作线程里运行，与它生前的排队调用在同一个线程里先后执行，不会并发。主线程里直接 `delete worker` 则是跨线程删除，可能和工作线程正在执行的槽冲突。

`quit()` 只能让事件循环退出。如果 `doWork` 正在执行一个很长的计算，事件循环要等这个槽返回之后才有机会处理退出请求，`wait()` 也跟着阻塞。长任务应该拆成小步骤，每一步检查一次中断请求：

```cpp
void Worker::longTask(int stepCount)
{
    for (int i = 0; i < stepCount; ++i) {
        if (QThread::currentThread()->isInterruptionRequested())
            return;                       // 提前返回，事件循环才能继续处理 quit() 等请求
        processStep(i);
    }
    emit resultReady(stepCount);
}
```

上面的 `longTask` 假设 `Worker` 另有 `processStep(int)` 的声明和 `resultReady(int)` 信号。其他线程通过 `workerThread.requestInterruption()` 发出请求，这个函数是线程安全的；`isInterruptionRequested()` 只能在工作线程自己内部调用。同理，不要在 worker 的槽里做长时间的阻塞，例如等待网络、`sleep()` 或者 `waitForFinished()`，同一个 worker 线程上的其他排队调用和定时器都会被推迟。

## 4. 槽函数到底在哪个线程执行

把第 3 节的 `Worker::doWork` 改成同时打印两个值，就能看到“对象属于哪个线程”和“代码正在哪个线程执行”的区别：

```cpp
public slots:
    void doWork(int id)
    {
        qDebug() << "doWork" << id << "lives in" << thread()
                 << "running in" << QThread::currentThread();
    }
```

`thread()` 返回接收者对象的线程亲和性，`QThread::currentThread()` 返回正在执行代码的线程。下面的 `main()` 沿用第 3 节的创建和移动方式，用三种方式调用同一个槽：

```cpp
    QObject::connect(&controller, &Controller::request, worker, &Worker::doWork);
    QObject::connect(&controller, &Controller::request, worker, &Worker::doWork,
                     Qt::DirectConnection);          // 第二条连接，用来对照
    QObject::connect(&workerThread, &QThread::finished, worker, &QObject::deleteLater);

    workerThread.start();
    emit controller.request(1);                      // 两条连接各触发一次 doWork
    QThread::msleep(200);                            // 等工作线程处理完排队的事件
    worker->doWork(2);                               // 直接调用
    workerThread.quit();
    workerThread.wait();
```

输出如下：

```text
doWork 1 lives in QThread(0x7fff6f13eb50, name = "worker") running in QThread(0x55c828f53690, name = "main")
doWork 1 lives in QThread(0x7fff6f13eb50, name = "worker") running in QThread(0x7fff6f13eb50, name = "worker")
doWork 2 lives in QThread(0x7fff6f13eb50, name = "worker") running in QThread(0x55c828f53690, name = "main")
```

三行输出对应三种情况，其中前两行分别由主线程和工作线程打印，先后顺序取决于线程调度，可能互换：

| 调用方式 | 连接类型 | `running in` |
| --- | --- | --- |
| 主线程 `emit request(1)`，默认的 `AutoConnection` | 排队 | worker |
| 主线程 `emit request(1)`，显式指定的 `Qt::DirectConnection` | 直接 | main |
| 主线程直接调用 `worker->doWork(2)` | 不经过信号槽 | main |

接收者是 `worker` 时，排队连接下的槽函数在 `worker` 所属的线程执行，与信号从哪个线程发出无关。第 3 节的 `resultReady` 是在工作线程里发出的，接收者 `controller` 属于主线程，`handleResult` 照样在主线程执行，这是同一个规则的另一个方向。直接连接下，槽函数在发射信号的线程执行；直接调用则在调用者的线程执行。后两种情况下 `lives in` 和 `running in` 不一致，说明有代码在对象所属线程之外访问它。对于只通过排队连接访问的对象，这两个值永远一致，一旦不一致就要检查是不是有直接调用或者 `Qt::DirectConnection`。

## 5. 跨线程调用对象方法的四种方式

让一个属于工作线程的对象执行代码，有三种正确写法和一种错误写法。下面的代码都在主线程执行，沿用第 3 节的 `controller` 和 `worker`：

```cpp
// 1. 排队信号槽：接收者属于工作线程，跨线程时 AutoConnection 自动排队
QObject::connect(&controller, &Controller::request, worker, &Worker::doWork);
emit controller.request(1);

// 2. 排队调用：函数立即返回，doWork 稍后在工作线程执行
QMetaObject::invokeMethod(worker, [worker] { worker->doWork(2); }, Qt::QueuedConnection);

// 3. 阻塞排队调用：主线程停在这一行，直到 doWork 在工作线程执行完毕
QMetaObject::invokeMethod(worker, [worker] { worker->doWork(3); }, Qt::BlockingQueuedConnection);

// 4. 直接调用：doWork 在主线程执行，对属于其他线程的对象是错误用法
worker->doWork(4);
```

四种方式的差别：

| 方式 | 执行线程 | 调用方是否等待 | 前提与风险 |
| --- | --- | --- | --- |
| 排队信号槽 | 接收者所属线程 | 否 | 参数会被拷贝；接收者线程要运行事件循环 |
| `invokeMethod` 加 `Qt::QueuedConnection` | 第一个参数对象所属的线程 | 否 | 同上；返回 `true` 只表示调用已提交 |
| `invokeMethod` 加 `Qt::BlockingQueuedConnection` | 第一个参数对象所属的线程 | 是，直到函数返回 | 发起调用的线程不能同时是接收者线程；接收者线程要运行事件循环，并且不能反过来等待调用方 |
| 直接调用 | 调用方所在的线程 | 同步执行 | 对属于其他线程的对象不安全，没有任何警告 |

`QMetaObject::invokeMethod()` 是线程安全的静态函数，第一个参数决定执行线程，它通常是目标对象本身，也可以是任何属于目标线程的对象。以 Qt 6.5 为例，成员函数指针形式的 `invokeMethod(worker, &Worker::doWork, Qt::QueuedConnection)` 只接受没有参数的成员函数，需要传参数时用 lambda 捕获；Qt 6.7 起增加了可以给函数传参的重载。第一个参数决定执行线程这一点容易被误用：`invokeMethod(&workerThread, &QThread::quit, Qt::QueuedConnection)` 排队到的是 `workerThread` 这个对象所属的线程，通常是主线程，而不是它管理的线程。`quit()` 本身是线程安全的，直接调用即可。

阻塞排队连接不能在同一线程使用。在同一个线程里用 `Qt::BlockingQueuedConnection` 连接并发射信号，会输出：

```text
Qt: Dead lock detected while activating a BlockingQueuedConnection: Sender is Sender(0x7fffadb4c680), receiver is Receiver(0x7fffadb4c690)
```

随后程序卡死。原因是发起调用的线程停下来等待槽函数返回，而槽函数只能由接收者线程的事件循环执行；两个线程是同一个时，这个线程正在等待，事件循环得不到运行的机会，槽函数永远不会执行。Qt 检测到这种情况会打印上面的警告，但不会解除阻塞。另一种死锁是接收者线程正好在等待发起调用的线程，例如接收者线程调用了对方的 `QThread::wait()`，两个线程互相等待。

直接调用是合法的 C++ 调用，错在 `QObject` 及其子类都不是线程安全的，事件分发系统也不是。属于工作线程的对象，它的事件循环可能正在工作线程里执行它的槽、访问它的成员变量，主线程同时直接调用它的函数，两个线程就在没有同步的情况下访问同一份数据。只有当这个对象永远不会收到事件，并且它的数据有锁保护时，直接调用才是安全的，判断这一点比统一使用排队调用难得多。

## 6. 定时器、子对象与事件循环

`QTimer` 依赖事件循环：定时器到期时事件循环产生定时器事件，`QTimer` 收到事件后才发出 `timeout()` 信号。Qt 用定时器对象的线程亲和性决定由哪个线程的事件循环处理定时器事件，所以启动和停止定时器必须在该定时器所属的线程里进行。在其他线程调用 `start()` 或 `stop()`，输出分别是：

```text
QObject::startTimer: Timers cannot be started from another thread
QObject::killTimer: Timers cannot be stopped from another thread
```

定时器是 worker 的成员时很容易踩这个坑。值成员和没有父对象的指针成员不会随宿主对象移动：

```cpp
#include <QObject>
#include <QTimer>

class Worker : public QObject {
    Q_OBJECT
public:
    QTimer timer;                       // 错误：没有父对象，Worker 移动后它仍属于主线程

public slots:
    void startWork()
    {
        timer.start(100);               // 在工作线程里执行，定时器却属于主线程
    }
};
```

`startWork()` 通过排队连接在工作线程里执行时，输出 `QObject::startTimer: Timers cannot be started from another thread`，定时器没有启动。修复方法是让定时器成为 `Worker` 的子对象：

```cpp
#include <QObject>
#include <QTimer>

class Worker : public QObject {
    Q_OBJECT
public:
    Worker() : timer(new QTimer(this))      // 子对象随 Worker 一起 moveToThread
    {
        connect(timer, &QTimer::timeout, this, &Worker::tick);
    }

signals:
    void tick();                            // 把定时器事件转发给外部

public slots:
    void startWork() { timer->start(100); } // 定时器和工作槽属于同一个线程
    void stopWork() { timer->stop(); }

private:
    QTimer *timer;
};
```

修改之后在工作线程里调用 `startWork()`，定时器正常启动，`tick()` 在工作线程发出；把 `tick()` 连接到属于主线程的对象，对应的槽函数就在主线程执行。如果定时器需要在固定时间启动，可以在 `QThread::started` 信号连接的槽里调用 `startWork()`，这个槽会在工作线程里执行。

事件循环是这一切的前提。`QThread::start()` 启动的线程默认运行事件循环，因为默认的 `run()` 调用了 `exec()`。重写 `run()` 之后不再调用 `exec()`，线程里就没有事件循环在运行：

```cpp
#include <QDebug>
#include <QThread>
#include <QTimer>

class LooplessThread : public QThread {
    Q_OBJECT
protected:
    void run() override
    {
        QTimer timer;
        connect(&timer, &QTimer::timeout, [] { qDebug() << "tick"; });
        timer.start(100);
        msleep(300);                    // 只睡眠，没有调用 exec()
    }
};
```

启动这个线程后不会有任何输出：定时器启动成功，没有任何警告，但 300 毫秒里一次 `timeout` 都没有发出。同样，移到这个线程的对象收不到排队信号，对它们调用 `deleteLater()` 也不会删除，直到线程结束。官方文档的表述是：没有事件循环在运行，事件不会被投递给对象。

线程池是另一种没有事件循环的环境。`QThreadPool` 里的线程从队列中取出任务执行，执行完就等待下一个任务，中间不运行事件循环；`QtConcurrent::run()` 默认使用全局线程池 `QThreadPool::globalInstance()`，行为相同。把上面带定时器的代码放进线程池任务，结果和 `run()` 不调用 `exec()` 一样：`isActive()` 返回 `true`，但一次都不会触发，也没有任何警告。所以线程池适合放不依赖事件循环的纯计算任务，需要定时器或排队信号槽的对象应该放在带事件循环的 `QThread` 里。

在不是由 `QThread` 启动的线程里使用定时器会得到另一条提示。例如在 `std::thread` 的线程函数里创建并启动 `QTimer`，输出 `QObject::startTimer: Timers can only be used with threads started with QThread`，因为这样的线程没有事件分发器。

## 7. 常见错误与排查

线程亲和性引起的问题有几个固定的样子：槽函数在错误的线程执行、排队调用不执行、程序卡死、退出时崩溃。下表按现象、原因、验证与处理整理。

| 现象 | 原因 | 验证与处理 |
| --- | --- | --- |
| 继承 `QThread` 写的槽函数没有在新线程执行，成员变量被两个线程同时访问 | `QThread` 对象属于创建它的线程，它的槽通过排队连接调用时在创建线程执行，只有 `run()` 在新线程 | 在槽里打印 `QThread::currentThread()`；改用 worker 对象模式，或者把逻辑写进 `run()` |
| 界面偶发崩溃，调用栈停在 `QWidget` 或绘图代码里，难以复现 | 工作线程直接调用了界面对象的方法，或者跨线程连接用了 `Qt::DirectConnection`；主线程的事件循环可能同时在访问同一个控件 | 在界面对象的成员函数开头加断言，见下文；工作线程只发信号，由主线程对象的排队连接更新界面 |
| 退出时输出 `QThread: Destroyed while thread is still running`，程序终止 | `QThread` 对象析构时线程仍在运行：没有调用 `quit()`，或者调用了 `quit()` 但没有 `wait()` 就离开了作用域 | 退出前依次调用 `quit()` 和 `wait()`；长任务用 `requestInterruption()` 请求中断 |
| 工作线程结束后访问 worker，崩溃或者读到无效数据 | `finished` 连接了 `deleteLater`，线程结束时 worker 已经析构，外部保存的裸指针成了悬垂指针 | 用 `QPointer` 保存指针，对象销毁后自动变成空指针；或者在 `wait()` 返回之后不再访问该对象 |
| 排队连接的槽一直不执行，没有任何警告 | 接收者线程没有运行事件循环：`run()` 没有调用 `exec()`，或者对象被放进了线程池任务 | 检查 `run()` 是否调用了 `exec()`；在目标线程里调用 `QThread::currentThread()->loopLevel()`，返回 0 表示没有事件循环在运行 |
| 日志出现 `Qt: Dead lock detected while activating a BlockingQueuedConnection` 之后卡死 | 在同一线程里使用了 `Qt::BlockingQueuedConnection`，或者目标线程正在等待发起调用的线程 | 改用 `Qt::QueuedConnection`；检查两个线程之间有没有互相等待 |
| 日志出现 `QObject::startTimer: Timers cannot be started from another thread` | 在定时器所属线程之外启动定时器，常见于没有父对象的 `QTimer` 成员 | 把定时器设为 worker 的子对象，并在 worker 所属线程里启动 |

第一行的错误可以用一个最小例子验证。下面的类继承 `QThread` 并添加了一个槽：

```cpp
class MyThread : public QThread {
    Q_OBJECT
public slots:
    void onTrigger()
    {
        qDebug() << "onTrigger lives in" << thread()
                 << "running in" << QThread::currentThread();
    }
};
```

即使触发 `onTrigger` 的信号来自工作线程，输出也是 `onTrigger lives in QThread(0x56514df53690, name = "main") running in QThread(0x56514df53690, name = "main")`，槽函数在 `MyThread` 对象所属的主线程里执行。

第二行的错误适合用断言尽早暴露。在界面对象的成员函数开头检查当前线程是不是对象所属的线程：

```cpp
void ListView::updateRows()
{
    // 界面对象只应在自己所属的线程里被访问
    Q_ASSERT(QThread::currentThread() == thread());
    // 后续是正常的界面更新代码
}
```

`Q_ASSERT` 在定义了 `QT_NO_DEBUG` 的构建（通常是发布构建）里整行被移除，表达式的求值也随之消失。

排查时有三类手段。先在关键位置打印 `thread()` 和 `QThread::currentThread()`，前者说明对象属于哪个线程，后者说明代码正在哪个线程执行。给线程对象设置 `objectName` 可以让输出带上线程名：工作线程用 `thread.setObjectName("worker")`，主线程用 `QThread::currentThread()->setObjectName("main")`。在线程启动之前设置的名字，在 Linux 上还会成为系统层面的线程名，可以用 `ps -L` 或者调试器看到。

接着让所有日志带上线程标识。设置环境变量 `QT_MESSAGE_PATTERN="%{threadid} %{message}"` 之后，`qDebug()` 和 `qWarning()` 的每条输出开头都会加上系统线程 ID，同一条逻辑线程的日志有相同的 ID。本文提到的警告都通过 `qWarning` 输出，默认开启。如果运行后什么提示都没有，先确认输出去向，例如 Windows 上没有控制台的 GUI 程序默认把日志发给调试器，设置 `QT_FORCE_STDERR_LOGGING=1` 可以强制写到 stderr。需要更详细的分类日志时，用 `QT_LOGGING_RULES` 打开指定的分类，例如 `QT_LOGGING_RULES="*.debug=true"` 会打开所有分类的调试输出。

在调试器里查看线程是第三类手段。在崩溃或者卡死的位置中断程序，切换到各个线程查看调用栈：工作线程的栈顶停在与界面有关的函数，说明界面代码被工作线程调用了；某个线程停在信号量的等待上，结合日志里的 `Dead lock detected` 就能确定是阻塞排队连接的死锁。调试时还可以设置 `QT_FATAL_WARNINGS=1`，程序会在第一条警告处终止，调用栈直接指向触发警告的代码。

## 8. 学习路径与难点

学习这个主题，建议从可以观察的现象入手，再回到规则。先把第 3 节的例子跑起来，在 `doWork` 和 `handleResult` 里打印 `QThread::currentThread()`，确认两边打印的是不同的线程。然后做第 4 节的实验，比较默认连接、显式 `Qt::DirectConnection` 和直接调用这三种情况下 `lives in` 与 `running in` 的差别。再逐个触发第 2 节和第 6 节的警告：给 worker 设置父对象再移动、把定时器写成没有父对象的成员、在 `run()` 里启动定时器但不调用 `exec()`，记住每条警告对应的原因。收尾时练习退出流程，分别省略 `quit()` 和 `wait()`，观察 `QThread: Destroyed while thread is still running`；再写一个带 `isInterruptionRequested()` 检查的长任务，保证程序能在任务执行中途退出。练手项目可以是一个批量处理文件的命令行程序：主线程把文件路径通过信号发给 worker，worker 逐个处理并汇报进度，全部完成后主线程退出。

难点集中在四个地方。

`QThread` 对象和它管理的线程是两个东西。`QThread` 对象属于创建它的线程，它的槽函数和 `invokeMethod` 调用都在创建线程里执行，新线程里只运行 `run()`。分清这一点，才能理解 worker 对象模式为什么要单独创建一个没有父对象的对象。

线程亲和性不约束直接调用。`moveToThread` 只改变排队调用和事件的分发线程，直接调用和 `Qt::DirectConnection` 仍在调用方所在的线程执行，而且没有任何警告。排查时要同时看 `thread()` 和 `QThread::currentThread()`，只看其中一个发现不了问题。

排队调用依赖目标线程的事件循环。没有事件循环的线程不会处理事件，也不会报错，槽不执行、定时器不触发、`deleteLater()` 不生效，表现为功能不工作，而不是崩溃。

对象的释放时机由线程决定。worker 没有父对象，只能依靠 `finished` 连接 `deleteLater`，在线程结束时释放；线程结束后，外部保存的指针全部失效。

| 面试追问 | 回答要点 |
| --- | --- |
| 什么是线程亲和性？ | 每个 `QObject` 属于一个线程，默认是创建它的线程；它决定排队连接的槽在哪个线程执行，以及事件由哪个线程的事件循环分发 |
| `moveToThread` 之后，对象的代码都在新线程执行吗？ | 不是。排队连接的槽、`invokeMethod` 的排队调用和事件处理在新线程，直接调用仍在调用方所在的线程 |
| `QThread` 子类里的槽在哪个线程执行？ | 在创建 `QThread` 对象的线程里，因为 `QThread` 对象本身属于那个线程，只有 `run()` 在新线程里执行 |
| `moveToThread` 有哪些限制？ | 对象不能有父对象，窗口控件不能移动，只能在对象所属的线程里调用；子对象随同移动，没有父对象的成员不会移动 |
| worker 对象怎样释放？ | 把 `QThread::finished` 连接到 `QObject::deleteLater`，worker 在所属线程结束时于该线程中析构 |
| `Qt::BlockingQueuedConnection` 为什么不能在同一线程使用？ | 发起调用的线程阻塞等待槽返回，而槽只能由本线程的事件循环执行，事件循环没有机会运行，形成死锁 |

下一步可以读[《Qt 信号槽原理》](/qt/qt-signal-slot/)，其中讲了连接类型的判定细节、排队连接的参数拷贝和 `connect` 的各种写法。

参考资料：

- Qt 6 文档：[Threads and QObjects](https://doc.qt.io/qt-6/threads-qobject.html)、[QThread](https://doc.qt.io/qt-6/qthread.html)、[QObject](https://doc.qt.io/qt-6/qobject.html)、[QTimer](https://doc.qt.io/qt-6/qtimer.html)、[Signals & Slots](https://doc.qt.io/qt-6/signalsandslots.html)、[QMetaObject::invokeMethod](https://doc.qt.io/qt-6/qmetaobject.html#invokeMethod)
- Qt 6 源码（`qtbase` 仓库）：`src/corelib/kernel/qobject.cpp` 中的 `QObject::moveToThread()`、`QObjectPrivate::setThreadData_helper()` 和 `QObject::startTimer()`；`src/corelib/thread/qthread.cpp` 中的 `QThread::exec()`、`QThread::exit()` 和析构函数；`src/corelib/thread/qthread_unix.cpp` 与 `qthread_win.cpp` 中的 `QThreadPrivate::start()` 和 `QThreadPrivate::finish()`
