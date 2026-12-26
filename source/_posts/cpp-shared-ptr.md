---
title: 智能指针与引用计数：shared_ptr 的线程安全边界
categories: C++
cover: /img/covers/cpp-shared-ptr.svg
tags:
  - 智能指针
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

> **一句话结论**：`shared_ptr` 用控制块中的引用计数管理对象生命周期，**计数的增减是原子操作（线程安全），但所指向对象的访问不是线程安全的**；多线程共享同一个 `shared_ptr` 实例本身也需要同步。

## 1. 三种智能指针的职责

- `unique_ptr`：独占所有权，零开销，不可拷贝只能移动；默认删除器为 `delete`，也支持自定义删除器。
- `shared_ptr`：共享所有权，引用计数 +1/-1，计数归零销毁对象与控制块；开销是一次控制块分配和原子计数操作。
- `weak_ptr`：弱引用，不增加计数，用于打破循环引用；使用前必须 `lock()` 提升为 `shared_ptr`。

## 2. 控制块结构

```text
shared_ptr ──▶ 控制块 [强计数 strong | 弱计数 weak | 删除器 | 分配器]
                  └──▶ 堆对象 T
```

- 强计数为 0 时销毁 `T`；
- 弱计数也为 0 时释放控制块；
- `make_shared` 把对象和控制块合并为一次分配，性能更好、缓存局部性更佳，但对象内存要等弱引用也释放后才回收。

## 3. 高频追问链

1. **`shared_ptr` 是线程安全的吗？** 分两层：
   - 控制块的引用计数操作是原子的，**不同 `shared_ptr` 实例**共享同一对象时，引用计数安全；
   - **同一个 `shared_ptr` 实例**被多线程同时读写（拷贝/赋值/reset）不是线程安全的，需要加锁或 `std::atomic_load/store`（C++11 起的自由函数，C++20 建议用 `std::atomic<std::shared_ptr>`）。
   - 指向的 `T` 对象本身的并发读写仍需自行同步。
2. **循环引用为什么会泄漏？** 两个对象各自持有对方的 `shared_ptr`，强计数永不归零。用 `weak_ptr` 打破：一方持有 `weak_ptr`，访问时 `lock()`。
3. **`enable_shared_from_this` 的作用？** 安全地在类内部获取指向自身的 `shared_ptr`（如异步回调）；若对象不是被 `shared_ptr` 管理，调用会抛 `bad_weak_ptr`。
4. **`make_shared` 的缺点？** 自定义删除器不便；对象与控制块合并分配，`weak_ptr` 存活会推迟整块内存释放；构造函数是 explicit/私有等场景可能无法使用。
5. **`unique_ptr` 如何作为函数返回值？** 移动语义保证所有权转移；`auto p = make_unique<T>()`。

## 4. 常见错误

| 错误 | 后果 | 正确做法 |
| --- | --- | --- |
| 用同一个裸指针构造多个 `shared_ptr` | 重复释放（两个独立控制块） | 用 `make_shared` 或从已有 `shared_ptr` 拷贝 |
| `shared_ptr` 跨线程裸读写 | 数据竞争/计数异常 | 加锁，或 `atomic<shared_ptr>`（C++20） |
| 循环持有 `shared_ptr` | 内存泄漏 | 一侧改 `weak_ptr` |
| 智能指针管理数组 | `delete` 与 `delete[]` 不匹配 | `shared_ptr<T[]>`（C++17）或自定义删除器 |

## 5. 代码示例：打破循环引用

```cpp
#include <memory>
#include <iostream>

struct Node {
    std::shared_ptr<Node> next;
    std::weak_ptr<Node> prev;   // 弱引用，不参与强计数
    ~Node() { std::cout << "Node destroyed\n"; }
};

auto a = std::make_shared<Node>();
auto b = std::make_shared<Node>();
a->next = b;
b->prev = a;                  // a 的强计数不因此增加
```

## 6. 实战踩坑

- 日志/回调场景中把 `this` 直接交给异步任务（`shared_ptr` 管理的类）：任务执行时对象可能已析构。应在回调里持有 `shared_ptr`（或用 `weak_ptr` + `lock()` 判活）。
- 自定义删除器捕获裸 `this`：对象先于删除器析构会悬垂；删除器只捕获需要的资源句柄。
- `make_shared` 配合大对象 + 长生命周期 `weak_ptr`：控制块与对象内存被一并滞留，内存占用高于 `new` + `shared_ptr` 分离分配，需权衡。

## 7. 参考资料

- C++ 标准与 cppreference：`shared_ptr`、`weak_ptr`、`enable_shared_from_this`
- 《Effective Modern C++》第 4 章：智能指针
- 下一篇：[《移动语义与右值引用：std::move 到底移动了什么》](/cpp/move-semantics/)
