---
title: shared_ptr 原理与线程安全陷阱
categories: C++
cover: /img/covers/cpp-shared-ptr.svg
tags:
  - 内存管理
  - 并发
  - 面试
series: C++ 语言与内存模型
interview: true
difficulty: 2
original: true
abbrlink: 57284
date: 2026-12-25 17:00:00
---

`shared_ptr` 是 C++ 里最常用的共享所有权工具，也是误解最集中的地方：说它线程安全，和说它线程不安全，都能找到支持的理由。关键在于把它拆开看：控制块的计数怎么变，同一个 `shared_ptr` 实例怎么读写，以及被管理对象 `T` 自己怎么访问。这篇文章从内存布局和引用计数讲起，覆盖 `make_shared`、`weak_ptr`、`enable_shared_from_this` 和常用接口，结尾给出排查方法。读完你应该能判断一段多线程代码是否安全，并能用 ASan、Valgrind 和 GDB 定位重复释放、悬垂访问和计数异常。前置知识是 RAII、移动语义和基本的线程概念。

## 1. 先看全貌：所有权是怎么流转的

把 `shared_ptr` 理解成两根指针：一根指向对象，一根指向控制块。对象什么时候销毁由控制块里的强计数决定，而不是由某一个 `shared_ptr` 变量决定。

{% mermaid %}
flowchart TD
    A["创建所有权"] --> B["make_shared：一次分配"]
    A --> C["shared_ptr(new T)：两次分配"]
    B --> D["控制块"]
    C --> D
    D --> E["拷贝 / 析构：原子增减 strong"]
    E --> F["strong 归零时：调用删除器"]
    F --> G["weak 归零时：释放控制块"]
    D --> H["weak_ptr::lock：原子检查并增加 strong"]
    H --> E
    E --> I["线程安全三层：计数 / 实例 / T"]
{% endmermaid %}

这条链路里有几个关键动作。创建时，控制块的强计数从 1 开始；每拷贝一个 `shared_ptr`，强计数加 1；每析构或 `reset` 一个，强计数减 1。减到 0 时，控制块调用删除器销毁对象；随后弱计数减 1，弱计数也归零时才释放控制块本身。`weak_ptr` 不增加强计数，只增加弱计数，所以它能观察对象，但不能延长对象的生命周期。

三种智能指针的分工可以用一张表看清：

| 工具 | 是否拥有对象 | 对强计数的影响 | 典型用途 |
| --- | --- | --- | --- |
| `unique_ptr` | 独占 | 无计数 | 所有权唯一、零开销 |
| `shared_ptr` | 共享 | 拷贝加 1，析构减 1 | 多个所有者生命周期不一致 |
| `weak_ptr` | 不拥有 | 不增加，只增加弱计数 | 观察对象、打破循环引用 |

`shared_ptr` 同时提供所有权和访问权；`weak_ptr` 只提供观察权。后面讲线程安全时，这两件事会反复出现。

## 2. 内存布局：两个指针和一个控制块

常见实现里，`sizeof(std::shared_ptr<T>)` 是两个指针的大小，64 位下通常是 16 字节。标准没有规定具体字段布局，但两个角色是稳定的：对象指针，也就是 `get()` 返回的那个指针，和控制块指针。

{% mermaid %}
flowchart LR
    A["shared_ptr a"] -->|"对象指针"| O["堆对象 T"]
    A -->|"控制块指针"| CB["控制块"]
    B["shared_ptr b"] -->|"对象指针"| O
    B -->|"控制块指针"| CB
    CB --> S["strong 计数"]
    CB --> W["weak 计数"]
    CB --> D["deleter / allocator / type info"]
    CB -->|"strong 归零时调用删除器"| O
    WP["weak_ptr"] -->|"观察控制块"| CB
{% endmermaid %}

控制块里通常有这些内容：

| 字段 | 作用 |
| --- | --- |
| 强计数 `strong` | 当前有多少个 `shared_ptr` 共享这个控制块 |
| 弱计数 `weak` | 当前有多少个 `weak_ptr` 观察这个控制块；对象存活时通常还额外占 1 |
| 删除器 | 强计数归零时调用，默认是 `delete`，也可以是自定义可调用对象 |
| 分配器 | 用于分配和释放控制块；`make_shared`、`allocate_shared` 还用它分配对象 |
| 类型信息 | 让 `get_deleter` 能按删除器类型查找；具体形式随标准库实现不同 |

以 libstdc++ 为例，弱计数在对象存活期间还额外占 1，表示所有 `shared_ptr` 共同持有的那一票；强计数归零时先把这一票减掉。标准只规定对象销毁后控制块仍要活到所有 `weak_ptr` 销毁，具体计数怎么记由实现决定。

这里有个容易忽略的点：`shared_ptr` 存的对象指针和它拥有的对象可以不是同一个。别名构造函数 `template<class Y> shared_ptr(const shared_ptr<Y>& r, element_type* p) noexcept` 会让新的 `shared_ptr` 共享 `r` 的控制块，但存储 `p`。所以判断所有权要看控制块，不能只看 `get()`。

拷贝一个 `shared_ptr` 时，两个指针都会被复制，强计数加 1；赋值或 `reset` 时，两个指针都会被改写，同时调整新旧控制块的计数。两个指针的读写不是一个原子整体，这是后面第二层线程安全问题的根源。

## 3. 创建方式：make_shared、new 与 allocate_shared

创建 `shared_ptr` 有三种常见方式，选择取决于你是否需要自定义删除器、自定义分配器，以及能否接受弱引用延迟回收内存。

| 创建方式 | 分配次数 | 对象内存回收时机 | 适用场景 |
| --- | --- | --- | --- |
| `shared_ptr<T>(new T)` | 2 | 强计数归零时 `delete`，立即释放 | 需要自定义删除器，或 `make_shared` 不可用 |
| `make_shared<T>(...)` | 1 | 强计数归零时析构；内存等弱计数归零 | 默认分配器、无自定义删除器 |
| `allocate_shared<T>(alloc, ...)` | 1 | 同 `make_shared` | 需要自定义 allocator |

`make_shared` 的一次分配把控制块和对象放在同一块内存里。对象和控制块相邻，访问计数和对象时更容易命中同一缓存行或内存页；少一次分配也少一个可能抛 `bad_alloc` 的点。代价是对象内存和控制块内存绑在一起：强计数归零时对象的析构函数会执行，但对象占用的那块存储要等弱计数也归零、控制块释放时才能回收。

```cpp
#include <memory>
#include <vector>

struct Big {
    std::vector<char> data;
};

int main() {
    auto p = std::make_shared<Big>();
    std::weak_ptr<Big> w = p;
    p.reset();          // 强计数归零：Big 的析构函数已经执行
    // w 仍存活，整块内存要等 w 销毁后才释放
    return w.expired() ? 0 : 1;
}
```

这不是泄漏，而是延迟回收。如果对象很大，同时有长生命周期的 `weak_ptr` 观察，内存占用会比 `shared_ptr<T>(new T)` 高。

强计数和弱计数归零时，控制块的动作可以画成一张流程图：

{% mermaid %}
flowchart TD
    A["shared_ptr 析构"] --> B["strong.fetch_sub(1)"]
    B --> C{"旧值是否为 1？"}
    C -- 否 --> D["不处理"]
    C -- 是 --> E["调用删除器，析构 T"]
    E --> F["weak.fetch_sub(1)"]
    F --> G{"旧值是否为 1？"}
    G -- 否 --> H["保留控制块，供 weak_ptr 使用"]
    G -- 是 --> I["释放控制块"]
{% endmermaid %}

`make_shared` 的情况下，`E` 只执行析构函数；对象占用的存储要等到 `I` 才随控制块一起释放。`shared_ptr<T>(new T)` 的情况下，`E` 里的删除器会直接释放对象内存，控制块仍按 `F` 到 `I` 的流程处理。

异常安全方面，`make_shared` 把分配和构造封装在一个函数里。如果 `T` 的构造函数抛异常，已分配的整块内存会被释放。C++17 之前，`f(shared_ptr<T>(new T), may_throw())` 可能因为参数求值交错，在 `shared_ptr` 构造完成前抛异常，泄漏 `new` 出来的对象；C++17 起参数求值不再交错，这个具体写法不再有该问题。`shared_ptr<T>(new T)` 自身在控制块分配失败时会调用 `delete p`，`T` 构造失败时 `new` 表达式也会释放内存，所以不要把它说成一定泄漏。即便如此，`make_shared` 仍然更短、更不容易写错。

`allocate_shared<T>(alloc, args...)` 用传入的分配器一次分配控制块和对象，适合内存池、共享内存或自定义分配策略。它和 `make_shared` 一样有弱引用延迟回收的问题，也不能配自定义删除器；需要删除器时用 `shared_ptr` 的构造函数。

`make_shared` 还有两个限制：`T` 的构造函数是 private 且没有把 `make_shared` 声明为友元时，它无法访问构造函数；需要自定义删除器时也不能用 `make_shared`。这两种情况退回 `shared_ptr<T>(p, deleter)`。

## 4. 引用计数为什么有开销

引用计数不是普通的 `long` 加减。每个 `shared_ptr` 的拷贝和析构都要对同一个控制块里的原子计数做读改写；多线程频繁拷贝时，热点不是对象，而是计数所在的缓存行。

```cpp
#include <atomic>
#include <functional>
#include <memory>
#include <utility>

class ControlBlock {
public:
    explicit ControlBlock(std::function<void()> deleter)
        : deleter_(std::move(deleter)) {}

    void add_ref() noexcept {
        strong_.fetch_add(1, std::memory_order_relaxed);
    }

    void release() noexcept {
        // 旧值为 1，说明这次减到了 0
        if (strong_.fetch_sub(1, std::memory_order_acq_rel) == 1) {
            deleter_();       // 调用删除器，析构被管理对象
            delete this;      // 教学版：真实实现还要等弱计数归零
        }
    }

private:
    std::atomic<long> strong_{1};
    std::function<void()> deleter_;
};
```

这段代码只画了强计数。真实控制块还有弱计数、删除器、分配器和类型信息；`release` 在强计数归零后还要处理弱计数。这里保留三个关键动作：`fetch_add` 增计数、`fetch_sub` 减计数、旧值为 1 时调用删除器。

`fetch_add` 和 `fetch_sub` 都是原子读改写。它们不是简单的内存写入，而是要拿到计数所在缓存行的独占权，并按内存序约束刷新。`acq_rel` 用在减计数上，是为了让执行析构的线程能看到其他线程通过 `shared_ptr` 做的写入；增计数通常用 `relaxed` 就够，因为引用已经存在。不同标准库会做进一步优化，但原子读改写的性质不变。

多个线程各自持有不同的 `shared_ptr` 实例，只要它们指向同一个控制块，增减的就是同一个 `strong_`。每次原子读改写都会让缓存行在核之间迁移，其他核上的副本失效。线程越多、拷贝越频繁，缓存行争用越明显。原子操作通常无锁，但无锁不等于廉价。

`make_shared` 把对象和控制块放在一起，小对象还可能和计数共享缓存行。如果对象本身也被频繁写，计数更新和对象写入会互相干扰，这是数据布局带来的伪共享，不是 `shared_ptr` 的线程安全问题。

## 5. 线程安全要分三层

`shared_ptr` 的线程安全不是一个 yes/no 问题。控制块计数、同一个 `shared_ptr` 实例、被管理对象 `T`，这三层要分别回答。

### 第一层：不同实例共享同一控制块是安全的

多个线程各自持有自己的 `shared_ptr` 实例，即使它们指向同一个对象，拷贝、析构、`reset` 自己的实例也只对控制块计数做原子操作，不会破坏计数。前提是没有任何线程同时读写同一个实例，且对 `T` 的访问符合 `T` 自己的线程安全要求。

先看错误写法：

```cpp
#include <memory>
#include <thread>

struct Config { int value = 0; };

std::shared_ptr<Config> g = std::make_shared<Config>();

void worker() {
    auto local = g;  // (1) 多个线程同时读同一个实例
    g.reset();       // (2) 同时写同一个实例，数据竞争
    (void)local;
}

int main() {
    std::thread a(worker), b(worker);
    a.join();
    b.join();
}
```

这段代码把第一层的结论用错了：`worker` 里的 `g` 是同一个全局实例，两个线程在 `auto local = g;` 同时读它的两个指针，又在 `g.reset();` 同时写它的两个指针。数据竞争发生在这两行，和计数是否原子无关。

正确写法是让每个线程拿到独立的 `shared_ptr` 实例：

```cpp
#include <memory>
#include <thread>
#include <vector>

struct Config {
    int value = 42;
};

void worker(std::shared_ptr<Config> p) {
    std::shared_ptr<Config> local = p;  // 各自实例，强计数原子加 1
    int v = local->value;              // 并发只读同一对象
    (void)v;
    local.reset();                     // 原子减 1
}

int main() {
    auto shared = std::make_shared<Config>();
    std::vector<std::thread> threads;
    for (int i = 0; i < 4; ++i) {
        threads.emplace_back(worker, shared);  // 每个线程拿到独立实例
    }
    for (auto& t : threads) {
        t.join();
    }
}
```

`threads.emplace_back(worker, shared)` 会为每个线程准备一份独立的 `shared_ptr` 实例；`worker` 的参数 `p` 和局部变量 `local` 都属于本线程。它们共享控制块，但各自增减计数是原子的。

### 第二层：同一个实例被多线程读写是不安全的

`shared_ptr` 有两个指针。赋值要改写两个指针，拷贝要读取两个指针；这两步都不是一个原子整体。一个线程写、另一个线程读，可能读到“新对象指针加旧控制块指针”这样的混合状态。计数本身仍然是原子的，坏的是指针对。

先看错误写法：

```cpp
#include <memory>
#include <thread>

struct Config { int value = 1; };

std::shared_ptr<Config> g = std::make_shared<Config>();

void writer() {
    g = std::make_shared<Config>();  // (1) 写两个指针
}

void reader() {
    auto p = g;                     // (2) 读两个指针
    (void)p;
}

int main() {
    std::thread a(writer), b(reader);
    a.join();
    b.join();
}
```

竞争在 `g = ...` 和 `auto p = g;` 两行。即使 `shared_ptr` 内部把指针写成原子变量，两个指针之间仍然没有整体原子性。

第一种修法是互斥锁。读和写都要拿同一把锁；只给写加锁不够，因为读操作也要读取两个指针。

```cpp
#include <memory>
#include <mutex>
#include <thread>

struct Config { int value = 1; };

std::shared_ptr<Config> g = std::make_shared<Config>();
std::mutex g_mutex;

std::shared_ptr<Config> load() {
    std::lock_guard<std::mutex> lock(g_mutex);
    return g;
}

void writer() {
    std::lock_guard<std::mutex> lock(g_mutex);
    g = std::make_shared<Config>();
}

int main() {
    std::thread a(writer), b([] { auto p = load(); (void)p; });
    a.join();
    b.join();
}
```

C++20 起可以用 `std::atomic<std::shared_ptr<T>>`。`load()` 原子地取出一个独立的 `shared_ptr`，`store()` 原子地替换指针对。C++20 之前用 `std::atomic_load`、`std::atomic_store` 这组自由函数；它们要求所有访问都走原子接口，不能和普通读写混用。

```cpp
#include <atomic>
#include <memory>
#include <thread>

struct Config { int value = 1; };

std::atomic<std::shared_ptr<Config>> g{std::make_shared<Config>()};

void writer() {
    g.store(std::make_shared<Config>());
}

std::shared_ptr<Config> load() {
    return g.load();
}

int main() {
    std::thread a(writer), b([] { auto p = load(); (void)p; });
    a.join();
    b.join();
}
```

注意 `std::atomic<std::shared_ptr<T>>` 只保护 `shared_ptr` 实例本身，不保护 `T`。它也不保证无锁，具体看 `is_lock_free()`。

### 第三层：被管理对象 T 是否线程安全，取决于 T

这一层和 `shared_ptr` 无关。两个线程通过不同的 `shared_ptr` 实例访问同一个 `T` 对象，如果 `T` 的成员被并发读写，仍然需要 `T` 自己同步。

先看错误写法：

```cpp
#include <memory>
#include <thread>

struct Counter {
    int value = 0;
    void increment() { ++value; }  // (1) 非原子读改写
};

int main() {
    auto c = std::make_shared<Counter>();
    std::thread a([c] { c->increment(); });  // (2) 并发访问 T
    std::thread b([c] { c->increment(); });
    a.join();
    b.join();
    return c->value;  // 可能是 1
}
```

竞争发生在 `++value`。两个线程各持有自己的 `shared_ptr`，所以第一层是安全的；但它们调用同一个 `Counter` 对象的非原子成员函数，数据竞争落在 `value` 上。

修法是让 `T` 内部用原子变量或锁，或者在调用层加锁：

```cpp
#include <atomic>
#include <memory>
#include <thread>

struct Counter {
    std::atomic<int> value{0};
    void increment() { value.fetch_add(1, std::memory_order_relaxed); }
};

int main() {
    auto c = std::make_shared<Counter>();
    std::thread a([c] { c->increment(); });
    std::thread b([c] { c->increment(); });
    a.join();
    b.join();
    return c->value.load();
}
```

`std::atomic<std::shared_ptr<T>>` 不能替代这里的同步。三层结论可以压成一张表：

| 层次 | 是否安全 | 条件 |
| --- | --- | --- |
| 控制块计数 | 安全 | 原子增减；不同实例可并发拷贝/析构 |
| 同一个 `shared_ptr` 实例 | 不安全 | 两个指针不是原子整体；加锁或用 `std::atomic<std::shared_ptr<T>>` |
| 被管理对象 `T` | 取决于 `T` | 与 `shared_ptr` 无关；用 `T` 自己的同步 |

## 6. enable_shared_from_this 与 weak_ptr

`enable_shared_from_this` 和 `weak_ptr` 解决的是同一类问题：对象需要在不知道所有者是谁的情况下，安全地拿到或观察自己的所有权。

### enable_shared_from_this：为什么裸指针会重复释放

用裸指针分别构造两个 `shared_ptr` 会创建两个互不知道的控制块。每个控制块的强计数都是 1，析构时都会对同一个指针调用 `delete`。这不是引用计数出错，而是所有权被复制了两份。

```cpp
#include <memory>

int main() {
    int* raw = new int(1);
    std::shared_ptr<int> a(raw);  // 控制块 A，strong = 1
    std::shared_ptr<int> b(raw);  // 控制块 B，strong = 1
    return 0;                     // A、B 析构时都 delete raw
}
```

两个 `shared_ptr` 都认为自己是唯一所有者，`a` 和 `b` 离开作用域时重复释放 `raw`。

正确做法是让类继承 `enable_shared_from_this`：

```cpp
#include <memory>

struct Widget : std::enable_shared_from_this<Widget> {
    std::shared_ptr<Widget> self() {
        return shared_from_this();  // 与已有控制块共享所有权
    }
};

int main() {
    auto a = std::make_shared<Widget>();  // weak_this 绑定到控制块
    auto b = a->self();                   // strong 从 1 变为 2
    return b.use_count() == 2 ? 0 : 1;
}
```

`enable_shared_from_this<Widget>` 在 `Widget` 里保存一个说明性的 `weak_this` 字段。第一个 `shared_ptr` 从指向 `Widget` 的指针构造时，会检查这个基类，并把 `weak_this` 绑定到当前控制块。`shared_from_this()` 对 `weak_this` 做 `lock()`，返回的 `shared_ptr` 和已有所有者共享同一个控制块。

标准用 `weak_this` 这个说明性成员描述行为，具体字段名和实现方式随标准库不同。关键点是：`weak_this` 的绑定发生在 `shared_ptr` 构造过程中，也就是 `Widget` 的构造函数已经结束之后。

因此 `shared_from_this()` 不能在构造函数里调用。此时还没有任何 `shared_ptr` 拥有这个对象，`weak_this` 是空的，`shared_from_this()` 会抛 `std::bad_weak_ptr`。如果异步回调需要持有 `self`，应该在对象被 `shared_ptr` 接管之后调用，例如放在单独的 `init()` 里，或者由创建者在构造完成后调用。如果对象根本不是由 `shared_ptr` 管理，`shared_from_this()` 同样会抛 `bad_weak_ptr`。

### weak_ptr：lock() 的原子性与循环引用

`weak_ptr` 不增加强计数，只增加弱计数。它适合观察对象生命周期，例如缓存、回调注册表、父子关系中的反向引用。访问前必须 `lock()`。

`lock()` 的原子性很重要：它把“检查强计数是否为 0”和“不为 0 时把强计数加 1”合成一次原子操作。实现通常用 `compare_exchange` 循环：读到旧值，若为 0 返回空；否则尝试把旧值加 1，失败就重试。这样不会出现“检查时对象还活着，增加计数前对象已经被析构”的窗口。

```cpp
#include <iostream>
#include <memory>

int main() {
    auto p = std::make_shared<int>(42);
    std::weak_ptr<int> w = p;
    p.reset();  // 对象销毁，weak_ptr 仍可观察控制块

    if (auto locked = w.lock()) {  // 原子检查并增加 strong
        std::cout << *locked << '\n';
    } else {
        std::cout << "对象已销毁\n";
    }
}
```

不要写成 `if (!w.expired()) { auto p = w.lock(); ... }`。`expired()` 和 `lock()` 之间对象可能被销毁，`lock()` 仍会返回空，但逻辑已经错了。直接用 `lock()` 的返回值判断。

循环引用是 `weak_ptr` 的另一个典型用途：

```cpp
#include <memory>

struct Node {
    std::shared_ptr<Node> next;
    std::weak_ptr<Node> prev;  // 打破循环
};

int main() {
    auto a = std::make_shared<Node>();
    auto b = std::make_shared<Node>();
    a->next = b;  // a 拥有 b
    b->prev = a;  // 弱引用，不增加 a 的强计数
    return 0;     // a、b 离开作用域后正常释放
}
```

如果 `prev` 也用 `shared_ptr`，`a` 和 `b` 互相持有，强计数永远不为 0，两个对象都泄漏。`weak_ptr` 不参与强计数，作用域结束时正常释放。

`use_count()` 只适合调试和诊断。多线程下它返回的值可能在你使用前就变了；即使在单线程，检查 `use_count() == 1` 之后到真正修改对象之间，也可能有另一个拷贝出现。需要“独占修改”时用锁或原子操作，不要靠 `use_count()`。

## 7. 实用接口与传参方式

这一节收几个代码评审里经常出现的接口和传参问题。

### 别名构造函数与 owner_before

别名构造函数的签名是 `template<class Y> shared_ptr(const shared_ptr<Y>& r, element_type* p) noexcept`。它共享 `r` 的控制块，但存储 `p`。

```cpp
#include <memory>
#include <string>

struct Packet {
    std::string source;
    std::string body;
};

int main() {
    auto packet = std::make_shared<Packet>();
    std::shared_ptr<std::string> body(packet, &packet->body);
    body->append("data");  // 修改 Packet 的成员
    bool same_owner = !packet.owner_before(body) && !body.owner_before(packet);
    return same_owner && packet->body == "data" ? 0 : 1;
}
```

`body` 的 `get()` 指向 `packet->body`，所有权却跟着 `packet` 的控制块走。只要 `body` 还活着，整个 `Packet` 就不会被释放。`packet.owner_before(body)` 和 `body.owner_before(packet)` 都为假，说明它们是同一个所有者；但两个 `shared_ptr` 的 `get()` 不同，按指针比较会把它们当成不同对象。

把 `shared_ptr` 放进 `std::set`、`std::map` 这类关联容器时，优先用 `std::owner_less`，它按 `owner_before` 排序，而不是按 `get()` 比较。这样别名构造出来的指针不会被当成不同的所有者。

### 自定义删除器、类型擦除与 get_deleter

`shared_ptr<T>` 的类型不包含删除器。自定义删除器被拷贝进控制块，类型被擦除；所以 `shared_ptr<FILE>` 的类型里不会出现 `fclose` 的函数指针类型，换一个删除器也不会变成另一个 `shared_ptr` 类型。

```cpp
#include <cstdio>
#include <memory>

int main() {
    auto closer = [](FILE* f) {
        if (f) std::fclose(f);
    };
    std::shared_ptr<FILE> file(std::fopen("data.txt", "r"), closer);
    auto* d = std::get_deleter<decltype(closer)>(file);
    return d ? 0 : 1;
}
```

`get_deleter<D>(p)` 按删除器类型查找控制块里的删除器，找到返回指针，找不到返回 `nullptr`。`make_shared` 没有自定义删除器，所以对它调用 `get_deleter` 得到空指针。

这条规则也解释了为什么不要用 `shared_ptr` 管理不是 `new` 出来的内存。默认删除器是 `delete`，用它管理 `malloc` 内存、栈对象或 `FILE*` 会调用错误的释放操作。上面的 `FILE*` 用 `fclose` 作为删除器，类型是安全的；`malloc` 内存则要配 `free`。

删除器不要捕获对象的裸 `this` 再回访它。删除器执行时对象可能已经或即将析构，捕获的指针会悬垂；只捕获必要的资源句柄。

### static_pointer_cast 与 dynamic_pointer_cast

`static_pointer_cast` 和 `dynamic_pointer_cast` 都返回新的 `shared_ptr`，并与原来的 `shared_ptr` 共享控制块。

```cpp
#include <memory>

struct Base {
    virtual ~Base() = default;
};

struct Derived : Base {
    int value = 1;
};

int main() {
    auto d = std::make_shared<Derived>();
    std::shared_ptr<Base> b = std::static_pointer_cast<Base>(d);
    auto back = std::dynamic_pointer_cast<Derived>(b);
    return back && back->value == 1 ? 0 : 1;
}
```

`static_pointer_cast` 没有运行时检查，适合已知类型关系的转换；`dynamic_pointer_cast` 使用 RTTI，转换失败返回空的 `shared_ptr`，不抛异常。C++17 还提供 `const_pointer_cast` 和 `reinterpret_pointer_cast`，用之前要明确自己在做什么。

### 函数参数怎么传

`shared_ptr` 作为函数参数时，按值还是按 `const` 引用，取决于函数是否要成为所有者。

| 场景 | 参数写法 | 说明 |
| --- | --- | --- |
| 只读取对象，不保留所有权 | `const std::shared_ptr<T>&` | 不增加强计数；调用期间由调用者保证对象存活 |
| 要把所有权存进成员、容器或回调 | `std::shared_ptr<T>` 按值 | 函数可能成为所有者；内部用 `std::move` 存入 |
| 调用者明确转移所有权 | `std::shared_ptr<T>` 按值 | 调用者传 `std::move(p)`，避免多余拷贝 |
| 可能保留，也可能不保留 | 先用 `const std::shared_ptr<T>&`，需要时再拷贝 | 避免不保留路径上的原子增减 |

按值传递会在调用处产生一次拷贝或移动；如果函数不保留所有权，这次强计数增减是浪费。按 `const` 引用传递不会增加强计数，但函数只能在调用期间使用对象，不能偷偷存一份引用。若函数要把对象存进成员、容器或异步回调，按值接收再用 `std::move` 存入，意图更清楚。

返回 `shared_ptr` 时按值返回，依赖移动或 RVO；不要返回局部 `shared_ptr` 的引用。

### 代码评审清单

| 写法 | 问题 | 正确做法 |
| --- | --- | --- |
| `shared_ptr<T> a(raw); shared_ptr<T> b(raw);` | 两个控制块，重复释放 | 从已有 `shared_ptr` 拷贝，或用 `enable_shared_from_this` |
| `shared_ptr<T> p(&stack_obj)` | 默认 `delete` 栈对象，未定义行为 | 不要用 `shared_ptr` 管理栈对象；直接用引用或裸指针 |
| `shared_ptr<T> p(malloc(...))` | 默认 `delete` 与 `malloc` 不匹配 | 提供 `free` 删除器，或用 `unique_ptr` 加删除器 |

## 8. 学习路径与难点

学习 `shared_ptr` 的顺序应该从所有权和生命周期开始，而不是从背线程安全结论开始。

| 阶段 | 要掌握 | 练手 |
| --- | --- | --- |
| 1 | RAII、`unique_ptr`、自定义删除器 | 写一个带删除器的 `unique_ptr`，观察释放顺序 |
| 2 | 控制块、强计数、弱计数、`get()` 与所有权 | 用 GDB 看一次 `shared_ptr` 的控制块字段 |
| 3 | 原子计数、`make_shared`、缓存行争用 | 手写简化 `ControlBlock`，两个线程拷贝/析构 |
| 4 | `weak_ptr`、`enable_shared_from_this`、循环引用 | 用 ASan 复现重复释放，画出所有权图 |
| 5 | 三层线程安全、参数传递、`owner_before` | 评审一段多线程缓存或回调代码 |

第一阶段先建立“谁拥有对象”的直觉。`unique_ptr` 没有引用计数，删除器写在类型里，适合先练 RAII 和移动。第二阶段再画控制块，弄清楚 `get()`、控制块、强计数和弱计数分别管什么。第三阶段手写一个简化版计数器，用两个线程拷贝和析构，观察原子操作和缓存行争用。第四阶段把 `make_shared`、`weak_ptr`、`enable_shared_from_this` 放在一起，用 ASan 复现重复释放和循环引用。第五阶段再把三层线程安全应用到代码评审和参数传递上。

几个常见误区可以对照检查：

| 容易混淆的说法 | 实际情况 |
| --- | --- |
| `shared_ptr` 是线程安全的 | 计数原子；同一实例读写不安全；`T` 看自身 |
| `make_shared` 一定更好 | 少一次分配、局部性好；`weak_ptr` 会延迟对象内存回收 |
| `use_count() == 1` 就能安全修改 | 结果可能立刻失效；要用锁或原子操作 |
| `shared_ptr` 存的指针就是它拥有的对象 | 别名构造函数可以让二者不同；所有权看控制块 |
| `expired()` 之后再 `lock()` 是安全的 | 两步之间对象可能销毁；直接用 `lock()` |

这些误区的共同来源是两个分离：`shared_ptr` 把所有权和访问权分开，又把对象生命周期和控制块生命周期分开。只背“线程安全/不安全”一句话，遇到别名构造、`make_shared` 加 `weak_ptr`、`enable_shared_from_this` 这些组合就会判断错。

## 9. 排查手段与延伸阅读

排查 `shared_ptr` 问题，先确定现象属于哪一类：重复释放、释放后使用、内存不降、循环引用泄漏，还是数据竞争。不同类别的验证工具不一样。

### 出问题怎么排查

| 现象 | 常见原因 | 验证手段 |
| --- | --- | --- |
| double free / heap-use-after-free | 同一裸指针构造多个 `shared_ptr`；`shared_from_this` 使用不当 | ASan：`-fsanitize=address` |
| 对象析构了但内存不降 | `make_shared` 加长生命周期 `weak_ptr` | 看弱计数和堆内存；确认 `weak_ptr` 生命周期 |
| 多线程偶发崩溃、计数不对 | 同一个 `shared_ptr` 实例被并发读写 | TSan：`-fsanitize=thread`；加锁后复测 |
| `weak_ptr::lock()` 总返回空 | 强计数已经归零 | 在析构函数打断点，打印生命周期日志 |
| 循环引用导致泄漏 | 双方都持有 `shared_ptr` | Valgrind：`--leak-check=full`；画所有权图 |

ASan 对重复释放和释放后使用最直接。编译时加 `-fsanitize=address`，运行时会在第一次出错的位置终止并打印调用栈。LeakSanitizer 通常随 ASan 一起启用，也能报告泄漏。

```bash
g++ -std=c++20 -g -fsanitize=address,undefined test.cpp -o test
./test
```

Valgrind 适合看 invalid free 和泄漏，运行速度慢，适合复现和离线分析。

```bash
valgrind --leak-check=full --show-leak-kinds=all ./test
```

ThreadSanitizer 用来抓数据竞争，尤其是同一个 `shared_ptr` 实例被并发读写、或者 `T` 的成员被并发修改。

```bash
g++ -std=c++20 -g -fsanitize=thread test.cpp -o test
./test
```

GDB 适合看引用计数。以 libstdc++ 为例，`shared_ptr` 内部有 `_M_ptr` 和 `_M_refcount._M_pi`；控制块的 `_M_use_count` 是强计数，`_M_weak_count` 是弱计数。libc++ 的字段名不同，以实际实现为准。

```text
(gdb) break main
(gdb) run
(gdb) p p._M_ptr
(gdb) p p._M_refcount._M_pi->_M_use_count
(gdb) p p._M_refcount._M_pi->_M_weak_count
```

如果编译器把内联函数优化掉，`p p.use_count()` 这种调用可能失败，直接看字段更稳。

### 下一步读什么

- [《移动语义与右值引用：std::move 到底移动了什么》](/cpp/move-semantics/)：理解按值传递和 `std::move` 的关系。
- [进程、线程与 IPC](/os/process-vs-thread/)：补齐线程并发的基础概念。
- [C++ 分类](/categories/cpp/)：查看本站其他 C++ 文章。

### 参考资料

- cppreference：`std::shared_ptr`、`std::make_shared`、`std::weak_ptr`、`std::enable_shared_from_this`、`std::atomic`。
- 《Effective Modern C++》第 4 章：智能指针。
- C++ Core Guidelines：资源管理规则 R.20 到 R.24。
