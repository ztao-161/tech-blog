---
title: Qt 信号槽原理
categories: Qt
cover: /img/covers/qt-signal-slot.svg
tags:
  - 信号槽
  - 并发
  - 面试
series: Qt 机制与渲染
interview: true
difficulty: 2
original: true
abbrlink: 56837
date: 2026-12-25 11:00:00
---

Qt 的信号槽常被当成黑盒：`connect` 写下去，槽就执行了。真正需要回答的是另外几个问题：`Q_OBJECT` 和 moc 生成了什么，`connect` 的第五个参数怎样决定槽在哪个线程执行，跨线程时参数怎样到达接收者，以及卡死、随机崩溃时从哪里查。读完之后，你应该能看懂 `moc_*.cpp` 里的信号函数体，能根据接收者的线程亲和性判断连接类型，也能用 `QMetaObject::invokeMethod` 和排队连接把任务安全地送到另一个线程。下面的讨论以 Qt 6.5 为例，Qt 5 的基本机制相同；阅读前只需要熟悉 C++ 类、成员函数指针和事件循环的概念。

## 1. 先看全貌：一次 emit 经历了什么

一次 `emit` 不是魔法：它调用 moc 生成的信号函数，`QMetaObject::activate` 查连接表，再按连接类型决定立即调用槽，还是把调用打包成事件投递到接收者线程。`AutoConnection` 的最终判定发生在发射时，这一点决定了跨线程行为。

{% mermaid %}
flowchart TD
    A["emit valueChanged(v)"] --> B["moc 生成的信号函数"]
    B --> C["QMetaObject::activate"]
    C --> D{"连接类型"}
    D -->|"Direct 或 Auto 同线程"| E["在发射线程调用槽"]
    D -->|"Queued 或 Auto 跨线程"| F["拷贝参数，构造 QMetaCallEvent"]
    F --> G["postEvent 到接收者线程"]
    G --> H["接收者线程的事件循环"]
    H --> I["qt_static_metacall 调用槽"]
{% endmermaid %}

图中省略了连接表的锁和引用计数细节，但主线只有两条：直接调用在发射线程完成；排队调用先拷贝参数，再让接收者线程的事件循环执行槽。

## 2. moc 与元对象系统：Q_OBJECT 展开后有什么

`Q_OBJECT` 不是把 C++ 变成有反射的语言，它只是声明一组由 moc 实现的入口；真正的元数据表和信号函数体在 `moc_*.cpp` 里。

先看一个最小的类：

```cpp
#include <QObject>

class Counter : public QObject {
    Q_OBJECT
public:
    explicit Counter(QObject *parent = nullptr) : QObject(parent) {}

    int value() const { return m_value; }

public slots:
    void setValue(int value)
    {
        if (value == m_value)
            return;
        m_value = value;
        emit valueChanged(m_value);
    }

signals:
    void valueChanged(int value);

private:
    int m_value = 0;
};
```

`emit` 是空宏，`emit valueChanged(m_value)` 在编译后就是一次普通函数调用。信号只有声明，没有函数体，函数体由 moc 生成：

```cpp
// moc_counter.cpp（简化，省略元数据表）
void Counter::valueChanged(int value)
{
    void *argv[] = {
        nullptr,
        const_cast<void *>(static_cast<const void *>(&value))
    };
    QMetaObject::activate(this, &Counter::staticMetaObject, 0, argv);
}
```

`activate` 的第三个参数是信号在本类信号列表中的局部索引；`argv[0]` 留给返回值，`argv[1]` 开始是参数指针。连接表按信号索引组织，`activate` 遍历它，找到每个接收者和对应的槽。

`Q_OBJECT` 展开后主要提供这些成员：

| 成员 | 作用 |
| --- | --- |
| `staticMetaObject` | 本类的静态 `QMetaObject` 实例，是元数据表的入口 |
| `metaObject()` | 虚函数，返回当前对象的元对象，动态元对象可以覆盖它 |
| `qt_metacast()` | 按类名字符串做跨类转换，`qobject_cast` 依赖它 |
| `qt_metacall()` | 虚函数，按索引处理方法调用、属性读写等请求 |
| `qt_static_metacall()` | moc 生成的静态分派函数，按索引调用本类的信号或槽 |
| `tr()` 等 | 翻译辅助函数 |

moc 生成的 `qt_static_metacall` 大致长这样：

```cpp
void Counter::qt_static_metacall(QObject *object, QMetaObject::Call call,
                                 int id, void **argv)
{
    if (call != QMetaObject::InvokeMetaMethod)
        return;
    auto *self = static_cast<Counter *>(object);
    switch (id) {
    case 0:
        self->valueChanged(*static_cast<int *>(argv[1]));
        break;
    case 1:
        self->setValue(*static_cast<int *>(argv[1]));
        break;
    default:
        break;
    }
}
```

`qt_metacall` 是虚函数，负责把本类不认识的索引交给父类处理；`qt_static_metacall` 是静态函数，只处理本类的方法。成员函数形式的槽最终会经过 `qt_static_metacall`；lambda 连接保存的是可调用对象，事件直接调用它，不经过这条分派路径。

`staticMetaObject` 指向的元数据表不只记录类名和父类，还记录方法表、属性表、枚举表和构造函数信息。方法表把信号、槽和 `Q_INVOKABLE` 方法统一编号，信号排在前面；每个方法项包含方法名、参数类型和索引。`QMetaObject::indexOfSignal`、`indexOfSlot` 做的就是按名字和参数类型在这张表里查找，字符串 `connect` 的运行期检查最终也落在查表上。

构建时，moc 在编译器之前读取头文件，生成 `moc_counter.cpp` 并参与编译；qmake 和 CMake 的 `AUTOMOC` 都会处理这一步。`Q_OBJECT` 缺失时，函数指针写法的 `connect` 会在编译期报 `No Q_OBJECT in the class with the signal`；如果宏在但 moc 没有运行，则会在链接时找不到 `staticMetaObject` 的定义。

## 3. 两种 connect 写法与参数

两种写法最终都落到同一套连接表，差别在于错误在什么时候暴露：字符串写法把签名检查推迟到运行期，函数指针写法在编译期检查参数兼容性。

| 写法 | 例子 | 编译期检查 | 重载与 lambda | 运行期表现 |
| --- | --- | --- | --- | --- |
| 字符串 `SIGNAL` / `SLOT` | `connect(&a, SIGNAL(valueChanged(int)), &b, SLOT(setValue(int)))` | 没有，签名在运行期解析 | 参数只写类型，不写变量名；不能连接 lambda | 签名不匹配时返回无效连接并输出警告 |
| 函数指针 | `connect(&a, &Counter::valueChanged, &b, &Counter::setValue)` | 检查 `Q_OBJECT` 和参数兼容性 | 可用 `qOverload` 或 `static_cast` 消歧；支持 lambda | 多数错误在编译期暴露，空接收者等仍会返回无效连接 |

字符串写法的签名必须是规范化后的类型，不能带参数名。它也能把信号连接到另一个信号，因为信号本身也是元对象系统中的方法。函数指针写法同样支持信号连信号，而且槽不必声明为 `slots:`，普通成员函数也可以。

`connect` 还有一组接收 `QMetaMethod` 的重载，适合在运行期从元对象里取出方法再连接。它比手写签名字符串方便做动态连接，但检查时机仍然在运行期，日常代码优先用函数指针写法。

遇到重载时，函数指针需要显式消歧：

```cpp
QObject::connect(&a, qOverload<int>(&Counter::valueChanged),
                 &b, qOverload<int>(&Counter::setValue));
```

lambda 要指定上下文对象，上下文为 `AutoConnection` 提供线程归属，并在上下文析构时自动断开：

```cpp
QObject::connect(&a, &Counter::valueChanged, &b, [b = &b](int value) {
    b->setValue(value);
});
```

不带上下文对象的 lambda 连接等价于以发送者为上下文的 `DirectConnection`：它总在发射线程执行，也不会随接收者析构自动断开。Qt 6.7 起可以定义 `QT_NO_CONTEXTLESS_CONNECT` 禁用这种重载，避免漏写上下文。

`connect` 返回 `QMetaObject::Connection`，可以转换成 `bool` 判断是否建立成功，也可以保存下来精确断开：

```cpp
const QMetaObject::Connection conn =
    QObject::connect(&a, &Counter::valueChanged, &b, &Counter::setValue);
if (!conn) {
    // 建立失败：字符串签名不匹配、接收者为空等
}
QObject::disconnect(conn);
```

第五个参数是 `Qt::ConnectionType type = Qt::AutoConnection`。Qt 6 的 `Qt::ConnectionType` 还有第六个枚举值 `Qt::SingleShotConnection`（`0x100`），它是组合标志，触发一次后自动断开；它和 `Qt::UniqueConnection` 一样通过第五个参数按位或传入，`connect` 本身没有第六个参数。

## 4. 五种连接类型与判定规则

`AutoConnection` 的判定不是在 `connect` 时固定成“同线程直连、跨线程排队”，而是在每次发射信号时比较接收者对象的线程亲和性和当前线程。

| 类型 | 值 | 执行方式 | 适用场景 |
| --- | --- | --- | --- |
| `Qt::AutoConnection` | `0` | 发射时接收者线程等于当前线程则直接调用，否则排队 | 默认选择，大多数同线程和跨线程连接 |
| `Qt::DirectConnection` | `1` | 在发射线程立即调用槽 | 同线程同步通知，或明确不依赖接收者线程资源 |
| `Qt::QueuedConnection` | `2` | 投递到接收者线程的事件队列，稍后执行 | 工作线程向主线程交付结果 |
| `Qt::BlockingQueuedConnection` | `3` | 与排队相同，但发射线程阻塞到槽返回 | 必须同步拿到结果的跨线程调用 |
| `Qt::UniqueConnection` | `0x80`，组合标志 | 重复连接同一对信号和槽时失败 | 防止重复初始化导致槽被调用多次 |

`UniqueConnection` 只对成员函数槽有效，对 lambda、非成员函数和 functor 无效。`SingleShotConnection` 是 Qt 6 新增的组合标志，和 `UniqueConnection` 一样不改变直接或排队的判定，只是多了一次触发后自动断开的行为。

重复连接的判定包含发送者、信号、接收者和槽。同一个槽再次连接到同一个信号时，`connect` 返回无效句柄，不会建立第二条连接。

{% mermaid %}
flowchart TD
    A["发射信号"] --> B{"显式类型是 Direct？"}
    B -->|"是"| C["在发射线程调用槽"]
    B -->|"否"| D{"显式类型是 Queued？"}
    D -->|"是"| E["拷贝参数并投递事件"]
    D -->|"否"| F{"显式类型是 BlockingQueued？"}
    F -->|"是"| G["投递后阻塞等待"]
    F -->|"否"| H{"Auto：接收者线程等于当前线程？"}
    H -->|"是"| C
    H -->|"否"| E
{% endmermaid %}

图中按连接方式分支，`UniqueConnection` 和 `SingleShotConnection` 这类组合位不改变直接或排队的判定。

`AutoConnection` 的规则可以写成 `receiver->thread() == QThread::currentThread()`，相等就直接调用，不等就排队。这里的 `receiver` 是连接中的接收者，不是发送者；判断也不看建立 `connect` 时在哪个线程。接收者在连接建立后 `moveToThread`，下一次发射就会按新的线程亲和性判定。

这个判定对每个连接独立进行。同一个信号连接了多个接收者时，可能一部分直接调用，一部分排队；`activate` 逐个处理连接，不会因为第一个连接需要排队就让所有连接都排队。

`DirectConnection` 在发射线程立即调用，即使接收者属于另一个线程。它适合同线程同步通知，或者你明确知道槽不依赖接收者线程的资源。跨线程用 `DirectConnection` 调用界面对象，是随机崩溃的常见来源。

`QueuedConnection` 把调用投递到接收者线程的事件队列，槽在接收者线程执行，适合工作线程向主线程交付结果。前提是接收者线程有运行事件循环，否则事件会一直排队，槽不会执行。

`BlockingQueuedConnection` 与排队连接相同，但发射线程会阻塞到槽返回，适合必须拿到结果才能继续的跨线程调用。接收者和发射者在同一线程时会死锁；目标线程如果正在等待发射线程，也会死锁。

## 5. 跨线程排队：参数怎样到达接收者

排队连接的关键不是“把函数指针发过去”，而是把一次调用连同参数副本封装成 `QMetaCallEvent`，投递到接收者线程，由那个线程的事件循环在合适的时候执行。

{% mermaid %}
sequenceDiagram
    participant W as 工作线程
    participant Q as 主线程事件队列
    participant M as 主线程
    W->>W: emit progress(42)
    W->>W: activate 遍历连接
    W->>W: 拷贝参数
    W->>Q: postEvent(QMetaCallEvent)
    Note over W: emit 返回，工作线程继续
    M->>Q: 事件循环取出事件
    Q->>M: QMetaCallEvent
    M->>M: qt_static_metacall
    M->>M: 槽函数执行
{% endmermaid %}

发射信号时，moc 生成的信号函数调用 `QMetaObject::activate`。`activate` 根据信号索引找到连接表，逐个检查接收者和连接类型；`AutoConnection` 就是在这里比较线程。

确定排队后，`queued_activate` 取出参数的元类型，调用 `QMetaType::create` 拷贝每个参数，构造 `QMetaCallEvent`，再通过 `QCoreApplication::postEvent(receiver, event)` 投递。事件里保存发送者、信号索引、槽的调用方式和参数副本；`BlockingQueuedConnection` 还会带一个信号量。

接收者线程的事件循环取出事件后，`QObject::event` 处理 `QMetaCallEvent`。成员函数槽最终会走到 `qt_static_metacall`，字符串连接还可能先经过 `qt_metacall`；lambda 槽直接调用保存的可调用对象。槽返回后事件被销毁，参数副本析构；阻塞排队连接在此刻释放信号量，发射线程继续执行。

`QMetaCallEvent` 保留发送者指针，所以槽里调用 `QObject::sender()` 仍能拿到发送者。这个指针只在连接仍然有效时有意义，发送者可能在排队事件执行前析构，不要把它长期保存下来。

参数拷贝的语义需要单独说明：`const QString&` 在排队连接中会拷贝一份 `QString`；指针参数只拷贝指针值，指向的对象不会自动深拷贝。如果槽执行时对象可能已经释放，应该改用值语义或共享指针，而不是裸指针。

排队连接的参数副本会一直存活到事件执行，参数很大时拷贝有成本。`QString`、`QImage` 这类隐式共享类型拷贝的是引用计数，自定义大对象要考虑拷贝开销，必要时传 `std::shared_ptr` 或只传索引。

自定义类型要同时做两件事：

```cpp
#include <QDebug>
#include <QMetaType>
#include <QObject>
#include <QThread>

struct Measurement {
    int id = 0;
    double value = 0.0;
};
Q_DECLARE_METATYPE(Measurement)

class Producer : public QObject {
    Q_OBJECT
public slots:
    void start()
    {
        emit produced(Measurement{7, 3.14});
    }

signals:
    void produced(const Measurement &m);
};

class Consumer : public QObject {
    Q_OBJECT
public slots:
    void consume(const Measurement &m)
    {
        qDebug() << QThread::currentThread() << m.id << m.value;
        emit done();
    }

signals:
    void done();
};
```

```cpp
#include <QCoreApplication>

// 承接上一段的 Measurement、Producer、Consumer 定义
int main(int argc, char *argv[])
{
    QCoreApplication app(argc, argv);
    qRegisterMetaType<Measurement>("Measurement");

    auto *producer = new Producer;
    QThread producerThread;
    producer->moveToThread(&producerThread);

    Consumer consumer;
    QObject::connect(&producerThread, &QThread::started, producer, &Producer::start);
    QObject::connect(producer, &Producer::produced, &consumer, &Consumer::consume,
                     Qt::QueuedConnection);
    QObject::connect(&consumer, &Consumer::done, &app, &QCoreApplication::quit);
    QObject::connect(&producerThread, &QThread::finished, producer, &QObject::deleteLater);

    producerThread.start();
    const int result = app.exec();
    producerThread.quit();
    producerThread.wait();
    return result;
}
```

`Q_DECLARE_METATYPE(Measurement)` 让 `QMetaType` 和 `QVariant` 知道如何构造、拷贝和析构这个类型，它要求类型完整，并提供默认构造、拷贝构造和析构。`qRegisterMetaType<Measurement>("Measurement")` 把类型名和元类型关联起来，官方文档要求在第一次建立连接前调用。上面的例子使用函数指针写法，Qt 6 的排队连接拷贝参数时不需要类型名，所以即使去掉注册这一行也能正常工作；字符串写法配合显式 `Qt::QueuedConnection` 时，`connect` 按类型名查找元类型，未注册会输出 `QObject::connect: Cannot queue arguments of type 'Measurement'`，下一行是 `(Make sure 'Measurement' is registered using qRegisterMetaType().)`，连接返回无效句柄，槽不会被调用。

Qt 6.5 起，`QMetaObject::invokeMethod` 的异步调用会自动注册参数类型；信号槽的排队连接没有这一步，所以自定义类型仍按官方文档显式注册，让两种写法都能工作。

## 6. 线程亲和性：槽到底在哪个线程执行

槽在哪个线程执行，取决于连接类型和接收者的线程亲和性：直接连接看发射线程，排队连接看接收者所属线程。

每个 `QObject` 默认属于创建它的线程，`thread()` 返回这个 `QThread*`。`moveToThread` 改变对象及其子对象的线程亲和性；有父对象的对象不能单独移动，因为父子必须处于同一线程。

`QThread` 对象本身也是 `QObject`，它属于创建它的线程；`run()` 才在新线程里执行。因此给 `QThread` 子类加槽，槽默认在创建 `QThread` 的线程执行，而不是 `run()` 所在线程。这是把“线程对象”和“工作对象”混为一谈的典型错误。

更常用的结构是 worker 对象模式：在主线程创建没有 parent 的 `Worker`，`moveToThread` 到 `QThread`，再用排队连接把任务送去。`Worker` 的槽通过排队连接调用时，才在 worker 线程执行；如果直接调用 `worker->start()`，仍然在调用者线程。

```cpp
#include <QCoreApplication>
#include <QDebug>
#include <QObject>
#include <QThread>

class Worker : public QObject {
    Q_OBJECT
public slots:
    void start()
    {
        qDebug() << "worker" << QThread::currentThread();
        emit progress(42);
        emit done();
    }

signals:
    void progress(int value);
    void done();
};

int main(int argc, char *argv[])
{
    QCoreApplication app(argc, argv);
    auto *worker = new Worker;              // 不能有 parent
    QThread workerThread;
    worker->moveToThread(&workerThread);

    QObject::connect(&workerThread, &QThread::started, worker, &Worker::start);
    QObject::connect(worker, &Worker::progress, &app, [](int value) {
        qDebug() << "main" << QThread::currentThread() << value;
    });
    QObject::connect(worker, &Worker::done, &workerThread, &QThread::quit);
    QObject::connect(&workerThread, &QThread::finished, worker, &QObject::deleteLater);
    QObject::connect(&workerThread, &QThread::finished, &app, &QCoreApplication::quit);

    workerThread.start();
    const int result = app.exec();
    workerThread.wait();
    return result;
}

#include "main.moc"   // Worker 与 main 在同一个源文件，需要手动包含 moc 生成的代码
```

末尾的 `#include "main.moc"` 不能省略：`Q_OBJECT` 类和 `main()` 放在同一个源文件时，AUTOMOC 不会自动编译这个类的 moc 结果，缺少这一行会直接报错 `contains a "Q_OBJECT" macro, but does not include "main.moc"`；把 `Worker` 拆到头文件里则不需要这一行。

这个例子里，`progress` 的接收者是 `app`，属于主线程，所以 `AutoConnection` 在 worker 线程发射时选择排队；`done` 的接收者是 `workerThread`，这个 `QThread` 对象属于主线程，也排队到主线程执行 `quit`。`finished` 连接到 `deleteLater`，让 `Worker` 在自己的线程里清理。

默认的 `run()` 会调用 `exec()`。如果 `QThread` 子类重写 `run()` 且不调用 `exec()`，它管理的线程没有事件循环，排队连接和 `QTimer` 都不会工作。`QTimer` 必须在它所属的线程启动和停止；如果 `QTimer` 是 `Worker` 的成员且没有 parent，它不会随 `Worker` 的 `moveToThread` 自动移动。用 `new QTimer(this)` 让它成为子对象，或者单独调用 `QTimer::moveToThread`。

如果 `QTimer` 是在 worker 线程里创建的，它自然属于 worker 线程；从主线程启动时不要直接调用 `start()`，用排队连接或 `invokeMethod` 把启动动作送到定时器所属线程。

`moveToThread` 的父子限制、`QThread` 对象归属等细节，见 [Qt 线程亲和性与 moveToThread](/qt/qt-thread-affinity/)。界面对象只能在主线程访问；工作线程通过排队信号把数据交给主线程，不要直接操作 `QWidget`。

## 7. 关键函数与参数

下面这些函数覆盖了连接、跨线程调用、延迟删除和定时器的常见用法；其中 `invokeMethod` 的排队调用和 `QTimer` 的线程归属最容易出错。

| 函数 | 关键参数与返回值 | 用途与注意点 |
| --- | --- | --- |
| `QObject::connect` | `sender`、`signal`、`receiver` 或 `context`、`slot` 或 `functor`，第五个参数 `Qt::ConnectionType type = Qt::AutoConnection`；返回 `QMetaObject::Connection` | 连接句柄可用于 `disconnect`；字符串写法的签名错误在运行期才暴露 |
| `QObject::disconnect` | `bool disconnect(const QMetaObject::Connection &)` 等重载；返回 `bool` | 用句柄只断开一条连接；传空指针可以按发送者、信号或接收者批量断开 |
| `QMetaObject::invokeMethod` | `context`、成员函数或可调用对象、`Qt::ConnectionType`、参数；返回 `bool` | 指定 `Qt::QueuedConnection` 是跨线程调用最直接的写法；目标线程必须有事件循环 |
| `QObject::deleteLater` | 无参数，返回 `void` | 投递 `DeferredDelete` 事件，在对象所属线程的事件循环中删除 |
| `QTimer::start` / `stop` | `start(int msec)`，返回 `void` | 必须在定时器所属线程调用；作为成员且无 parent 的 `QTimer` 不会随 `Worker` 自动移动 |
| `QSignalBlocker` | 构造参数是 `QObject*`，RAII | 作用域内阻止该对象所有信号；析构时恢复原来的 `blockSignals` 状态 |

断开连接时要注意写法匹配：用字符串 `connect` 建立的连接，要用字符串 `disconnect` 或保存的连接句柄；用函数指针建立的连接，要用函数指针 `disconnect` 或同一个句柄。混用两种写法可能断不开。

`invokeMethod` 的上下文对象决定目标线程。`Qt::QueuedConnection` 强制排队，即使当前线程就是上下文线程，也要等事件循环回到事件处理时才执行：

```cpp
QMetaObject::invokeMethod(worker, &Worker::start, Qt::QueuedConnection);
```

排队调用返回 `true` 只表示调用已提交，不表示槽已经执行。`deleteLater` 同样只是投递事件，如果对象所属线程没有运行事件循环，对象可能要等线程结束时才被清理。

`invokeMethod` 的成员指针重载可以直接传参数；参数同样会在排队时被拷贝，生命周期和拷贝语义与信号槽的排队连接相同。

`QSignalBlocker` 适合在程序化修改控件值时避免连锁信号：

```cpp
{
    QSignalBlocker blocker(ui->spinBox);
    ui->spinBox->setValue(42);
}
```

它阻止的是信号发射，不会撤回已经投递的排队事件；如果信号在进入作用域前已经发出，槽仍会执行。

## 8. 常见错误与排查

跨线程信号槽的故障通常不是“信号没发出去”，而是槽在错误的线程执行、参数生命周期已经结束，或者目标线程没有事件循环。

| 现象 | 常见原因 | 验证与处理 |
| --- | --- | --- |
| 界面偶发崩溃，栈停在 `QWidget` 或 `QPainter` | 工作线程直接操作界面对象，或跨线程用了 `DirectConnection` | 在槽里打印 `QThread::currentThread()`；界面槽统一排队到主线程 |
| 程序卡死，日志出现 `Dead lock detected while activating a BlockingQueuedConnection` | 同线程使用阻塞排队连接，或目标线程正在等待发送线程 | 比较 `receiver->thread()` 和当前线程；改用 `QueuedConnection` 或重新安排同步关系 |
| 排队槽不执行，信号看起来没有发出去 | 接收者线程没有事件循环；自定义类型未注册；连接建立失败 | 检查 `connect` 返回值和警告；启动事件循环；在连接前 `qRegisterMetaType` |
| 槽被调用多次 | 重复初始化时重复 `connect` | 使用 `Qt::UniqueConnection`，或先断开再连接 |
| lambda 中访问已释放对象 | 按引用捕获局部变量，或捕获 `this` 但没有上下文对象 | 按值捕获；给 lambda 指定上下文对象；必要时手动断开 |
| `Timers cannot be started from another thread` | 定时器线程亲和性与调用线程不一致 | 在定时器所属线程启动；让定时器成为 worker 的子对象或单独移动 |

临时把连接改成 `Qt::DirectConnection` 可以帮助定位时序问题：槽会在发射线程立即执行。如果界面相关崩溃稳定出现，说明槽依赖接收者线程；如果问题消失，说明与排队延迟或对象生命周期有关。这个改动只用于定位，不能作为修复，因为跨线程直接调用界面对象本身就不安全。

`QSignalSpy` 适合在单元测试里确认信号是否发出、参数是什么：

```cpp
QSignalSpy spy(worker, &Worker::progress);
QMetaObject::invokeMethod(worker, &Worker::start, Qt::QueuedConnection);
QVERIFY(spy.wait(1000));
QCOMPARE(spy.count(), 1);
```

`QSignalSpy` 属于 QtTest 模块，`wait` 会进入事件循环等待信号。它只能证明信号发出和参数内容，不能证明槽在哪个线程执行；线程要在槽里打印 `QThread::currentThread()` 和 `thread()` 来确认。

调试时打开 Qt 的调试输出，例如设置 `QT_LOGGING_RULES="*.debug=true"`，重点看这些警告：`QObject::connect: Cannot queue arguments of type ...`、`Timers cannot be started from another thread`、`Dead lock detected while activating a BlockingQueuedConnection`。这些信息通常已经直接指向原因。

如果怀疑连接根本没有建立，先检查 `connect` 的返回值。字符串写法还会输出 `No such signal`、`No such slot` 之类的警告；连接建立成功但槽不执行，再检查目标线程的事件循环和参数类型。

## 9. 学习路径、难点与下一步

学习信号槽的顺序应该从可观察的线程行为倒推到 moc 生成代码：先会写、会判断槽在哪个线程执行，再看 `moc_*.cpp`，收尾时用调试工具验证。

先写一个 `Counter`，把两个对象连接起来，在槽里打印 `QThread::currentThread()` 和 `thread()`。接着把 `Worker` 移到 `QThread`，分别用同线程和跨线程连接观察输出。再打开构建目录里的 `moc_counter.cpp`，找到信号函数体、`qt_static_metacall` 和元数据表，和本文的简化代码对照。收尾时做一个故障练习：同线程使用 `BlockingQueuedConnection` 观察卡死，把连接改成字符串写法并去掉 `qRegisterMetaType` 观察警告，用 `QSignalSpy` 写一个跨线程信号测试。

练习时把每次输出的线程指针和预期值放在一起看，先确认直接连接，再确认排队连接。如果输出和预期不一致，先检查接收者是否真的被移动、目标线程是否有事件循环，不要先怀疑 moc。

难点集中在四个地方。`AutoConnection` 在发射时才判定，比较的是接收者线程，不是发送者；`QThread` 对象属于创建它的线程，`run()` 才在新线程；排队连接要求目标线程有事件循环，参数要能拷贝，自定义类型要注册；lambda 的上下文对象同时影响执行线程和自动断开，漏写上下文时连接会变成以发送者为上下文的直接连接。

| 面试追问 | 回答要点 |
| --- | --- |
| 信号和槽是同步还是异步？ | `DirectConnection` 同步；`QueuedConnection` 异步；`AutoConnection` 看发射时接收者是否在当前线程 |
| 槽在哪个线程执行？ | 直接连接在发射线程；排队连接在接收者所属线程 |
| 为什么 `QThread` 子类的槽不在新线程？ | `QThread` 对象属于创建它的线程，`run()` 才在新线程；应使用 worker 对象模式 |
| `UniqueConnection` 对 lambda 有效吗？ | 无效，只对成员函数槽有效；`SingleShotConnection` 是 Qt 6 的组合标志 |
| 排队连接的自定义参数为什么要注册？ | 排队时要在运行期拷贝参数，`qRegisterMetaType` 提供类型注册；应在第一次连接前调用 |

下一步可以读：

- [Qt 线程亲和性与 moveToThread](/qt/qt-thread-affinity/)
- 下一篇：[《epoll 原理与事件循环》](/os/epoll-eventloop/)
- [进程、线程与 IPC](/os/process-vs-thread/)

参考资料：

- Qt 6 文档：[QObject](https://doc.qt.io/qt-6/qobject.html)、[QMetaObject](https://doc.qt.io/qt-6/qmetaobject.html)、[Signals & Slots](https://doc.qt.io/qt-6/signalsandslots.html)、[Threads & QObjects](https://doc.qt.io/qt-6/threads-qobject.html)、[QMetaType](https://doc.qt.io/qt-6/qmetatype.html)
- Qt 6 源码：`src/corelib/kernel/qobject.cpp` 中的 `doActivate`、`queued_activate`；`qobjectdefs.h` 中的 `Q_OBJECT` 和 `QMetaObject`；`qobject_p.h` 中的 `Connection` 与 `QMetaCallEvent`
- Qt 文档中的 “Differences between String-Based and Functor-Based Connections” 一节
