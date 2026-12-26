---
title: 'C++ 移动语义与 std::move'
categories: C++
cover: /img/covers/move-semantics.svg
tags:
  - C++
  - 移动语义
  - 内存管理
  - 面试
series: C++ 语言与内存模型
interview: true
difficulty: 2
original: true
abbrlink: 8493
date: 2026-12-26 09:20:00
---

拷贝一个持有大块内存的对象，要重新申请同样大小的内存、把内容完整复制一遍，复制期间两份数据同时占用内存。移动语义解决的就是这笔开销：让新对象直接接管旧对象的指针、文件句柄等资源，旧对象析构时不再释放它们。这篇文章从拷贝的浪费讲起，依次说明值类别与重载决议、移动构造和移动赋值的写法、`noexcept`、转发引用、五之法则，以及几种"看起来在移动、实际是拷贝"的场景，最后给出排查手段和学习路径。读完你应该能判断任意一行 `std::move` 实际触发了什么，并能为自己的资源类补上正确的移动操作。文中代码在 g++ 13.3 下用 `g++ -std=c++20 -Wall -Wextra -O0` 编译运行，输出均为实际运行结果；前置知识是构造函数、析构函数、RAII 和函数模板的基本用法。

## 1. 移动要解决什么问题

**拷贝的开销在于重新分配内存并复制全部内容，移动只复制几个指针和整数。** 两者的差别不在语法上，而在被调用的函数不同：拷贝调用拷贝构造函数，移动调用移动构造函数。

下面的 `Buffer` 类给构造、拷贝、移动和析构都加了日志，后文的示例都靠它的输出判断发生了什么。`rid_` 是每块堆内存的编号，用来在输出里跟踪资源去向。

```cpp
#include <cstdio>
#include <utility>

int g_seq = 0;  // 给每块堆内存编号，输出里用它跟踪资源去向

class Buffer {
public:
    explicit Buffer(std::size_t n) : data_(new int[n]{}), size_(n), rid_(++g_seq) {
        std::printf("构造     资源#%d size=%zu\n", rid_, size_);
    }
    Buffer(const Buffer& rhs) : data_(new int[rhs.size_]), size_(rhs.size_), rid_(++g_seq) {
        for (std::size_t i = 0; i < size_; ++i) data_[i] = rhs.data_[i];
        std::printf("拷贝构造 新分配资源#%d，复制 %zu 个元素，源对象仍持有资源#%d\n", rid_, size_, rhs.rid_);
    }
    Buffer(Buffer&& rhs) noexcept : data_(rhs.data_), size_(rhs.size_), rid_(rhs.rid_) {
        rhs.data_ = nullptr;  // 源对象不再持有这块内存
        rhs.size_ = 0;
        rhs.rid_ = 0;
        std::printf("移动构造 接管资源#%d，源对象被置空\n", rid_);
    }
    ~Buffer() {
        std::printf("析构     资源#%d%s\n", rid_, data_ ? "，释放内存" : "（已空，无需释放）");
        delete[] data_;  // 对空指针做 delete[] 是安全的
    }
private:
    int* data_;
    std::size_t size_;
    int rid_;
};

int main() {
    std::puts("--- 拷贝 ---");
    Buffer a(1000);
    Buffer b = a;             // 拷贝构造
    std::puts("--- 移动 ---");
    Buffer c = std::move(a);  // 移动构造
    std::puts("--- main 结束，按构造的逆序析构 ---");
}
```

输出：

```text
--- 拷贝 ---
构造     资源#1 size=1000
拷贝构造 新分配资源#2，复制 1000 个元素，源对象仍持有资源#1
--- 移动 ---
移动构造 接管资源#1，源对象被置空
--- main 结束，按构造的逆序析构 ---
析构     资源#1，释放内存
析构     资源#2，释放内存
析构     资源#0（已空，无需释放）
```

`Buffer b = a;` 调用拷贝构造：新分配资源#2 并复制 1000 个 `int`，`a` 仍然持有资源#1，此时堆上有两份相同的数据。`Buffer c = std::move(a);` 调用移动构造：`c` 直接拿到资源#1 的指针，`a` 的指针被改成 `nullptr`。析构时 `a` 打印"已空，无需释放"，资源#1 只被 `c` 释放一次。

拷贝一个持有大量内存的对象，浪费发生在三处：一次新的堆分配，一次完整的数据复制，以及两份数据同时存活带来的内存峰值。移动把这三项都省掉了。文件句柄的转交是同一个道理：拷贝一个持有 `int fd` 的对象需要 `dup` 出新的描述符，移动只是把 `fd` 的值交给新对象，再把源对象里的 `fd` 改成 -1，让它的析构函数不再调用 `close`。

把 `Buffer c = std::move(a);` 的完整过程画出来：

{% mermaid %}
flowchart TD
    A["调用者：Buffer c = std::move(a)"] --> B["std::move 只做类型转换"]
    B --> C["表达式成为将亡值，类型是 Buffer&&"]
    C --> D["重载决议：右值实参匹配 Buffer(Buffer&&)"]
    D --> E["移动构造：复制指针、长度、编号"]
    E --> F["把源对象的指针置空"]
    F --> G["析构时各自释放，不会重复 free"]
{% endmermaid %}

`std::move` 只负责第二步的类型转换，不碰任何资源；真正搬运资源的是移动构造函数，也就是图中的第 4、5 步。后面两节分别展开这两件事。

## 2. std::move 只是一次类型转换

**`std::move(x)` 不移动、不拷贝，也不修改 `x`。** 它只是一个函数，把表达式 `x` 变成将亡值，重载决议时会优先匹配 `T&&` 版本的重载。它的典型实现如下：

```cpp
// 典型实现：函数体里只有一次 static_cast
template<class T>
constexpr std::remove_reference_t<T>&& move(T&& t) noexcept {
    return static_cast<std::remove_reference_t<T>&&>(t);
}
```

函数体里只有一次 `static_cast`。展开来看，`std::move(a)` 与 `static_cast<Buffer&&>(a)` 等价。下面的代码接在第 1 节的 `Buffer` 类后面，从三个角度验证这一点：

```cpp
#include <type_traits>

int main() {
    Buffer a(10), b(10);
    static_assert(std::is_same_v<decltype(std::move(a)), Buffer&&>);  // 结果类型是右值引用
    std::puts("1. 单独一行 std::move(a)");
    std::move(a);
    std::puts("2. static_cast<Buffer&&>(a)");
    Buffer x = static_cast<Buffer&&>(a);
    std::puts("3. std::move(b)");
    Buffer y = std::move(b);
}
```

输出：

```text
构造     资源#1 size=10
构造     资源#2 size=10
1. 单独一行 std::move(a)
2. static_cast<Buffer&&>(a)
移动构造 接管资源#1，源对象被置空
3. std::move(b)
移动构造 接管资源#2，源对象被置空
析构     资源#2，释放内存
析构     资源#1，释放内存
析构     资源#0（已空，无需释放）
析构     资源#0（已空，无需释放）
```

第 1 步单独一行 `std::move(a);`，返回值被丢弃，前后没有任何构造或析构日志，资源#1 仍然属于 `a`。g++ 会对这一行给出 `-Wunused-result` 警告，提示 `std::move` 的返回值被忽略，这正好说明它只是一个有返回值的普通函数。第 2 步手写 `static_cast<Buffer&&>`，`x` 调用的是移动构造；第 3 步换成 `std::move`，输出完全一样。`static_assert` 则确认了表达式 `std::move(a)` 的类型就是 `Buffer&&`。

真正的移动发生在移动构造函数或移动赋值运算符被选中之后。如果类型没有提供这两个函数，`std::move` 得到的右值只能绑定到 `const T&`，结果仍然是拷贝，第 7 节会看到几个这样的例子。

## 3. 值类别与重载决议

### 三个值类别

**每个表达式恰好属于左值、纯右值、将亡值之一，值类别决定了它能绑定到哪种引用。** 三者按两种性质划分，与重载决议相关的部分如下图所示：

{% mermaid %}
flowchart TD
    E["表达式"] --> G["泛左值 glvalue：有身份"]
    E --> R["右值 rvalue：可以移动"]
    G --> L["左值 lvalue"]
    G --> X["将亡值 xvalue"]
    R --> X
    R --> P["纯右值 prvalue"]
    L --> L1["变量名、返回引用的函数调用"]
    X --> X1["std::move(x)、转成右值引用的表达式"]
    P --> P1["字面量、临时对象、按值返回的函数调用"]
{% endmermaid %}

两族的含义是：泛左值"有身份"，能指明一个对象；右值"可以移动"，允许调用方接管它的资源。左值只有身份，例如变量名、返回引用的函数调用；纯右值只满足"可以移动"，例如字面量、临时对象、按值返回的函数调用；将亡值两者兼有，表示一个仍然存在的对象，但调用方明确表示可以拿走它的资源，`std::move(x)` 和 `static_cast<T&&>(x)` 的结果都属于这一类。

判断一个表达式的值类别，有一个可以直接写进代码的办法：`decltype((e))` 对左值得到 `T&`，对将亡值得到 `T&&`，对纯右值得到 `T`。

```cpp
#include <cstdio>
#include <type_traits>
#include <utility>

struct Widget {};

// decltype((e)) 对左值得到 T&，对将亡值得到 T&&，对纯右值得到 T
template<class T>
constexpr const char* category() {
    if constexpr (std::is_lvalue_reference_v<T>) return "左值";
    else if constexpr (std::is_rvalue_reference_v<T>) return "将亡值";
    else return "纯右值";
}
#define SHOW(e) std::printf("%-26s -> %s\n", #e, category<decltype((e))>())

Widget make() { return Widget{}; }
Widget& identity(Widget& w) { return w; }

void inspect(Widget&& r) {
    SHOW(r);  // r 的声明类型是右值引用，但表达式 r 本身是左值
}

int main() {
    Widget w;
    SHOW(w);
    SHOW(identity(w));
    SHOW(std::move(w));
    SHOW(static_cast<Widget&&>(w));
    SHOW(make());
    SHOW(Widget{});
    SHOW(1 + 2);
    std::puts("进入 inspect(Widget&&) 之后：");
    inspect(Widget{});
}
```

输出：

```text
w                          -> 左值
identity(w)                -> 左值
std::move(w)               -> 将亡值
static_cast<Widget&&>(w)   -> 将亡值
make()                     -> 纯右值
Widget{}                   -> 纯右值
1 + 2                      -> 纯右值
进入 inspect(Widget&&) 之后：
r                          -> 左值
```

最后两行需要单独记住。`inspect` 的参数 `r` 声明为右值引用，但表达式 `r` 本身是左值：具名变量无论声明类型是什么，作为表达式时都是左值。这就是为什么在移动构造函数里，参数 `rhs` 已经是右值引用，初始化成员时仍然要写 `std::move(rhs.member_)`；直接写 `rhs.member_` 会调用成员的拷贝构造。

### 重载决议怎么选

**同时存在 `f(const T&)` 和 `f(T&&)` 时，右值实参匹配 `f(T&&)`，左值实参匹配 `f(const T&)`。** 判定顺序如下：

{% mermaid %}
flowchart TD
    A["调用 f(e)，f 有 const T& 和 T&& 两个重载"] --> B{"e 是右值？"}
    B -- "否，左值" --> C["选 f(const T&)"]
    B -- "是" --> D{"e 的类型带 const？"}
    D -- "是，const T&&" --> C
    D -- "否" --> E["选 f(T&&)"]
    C --> F["函数内只能读取，不能接管资源"]
    E --> G["函数内可以接管资源"]
{% endmermaid %}

用一组调用验证：

```cpp
#include <cstdio>
#include <utility>

struct Widget {};

void take(const Widget&) { std::puts("take(const Widget&)"); }
void take(Widget&&) { std::puts("take(Widget&&)"); }

int main() {
    Widget w;
    const Widget cw;
    take(w);                 // 左值
    take(std::move(w));      // std::move 之后的左值：将亡值
    take(Widget{});          // 纯右值
    take(cw);                // const 左值
    take(std::move(cw));     // const 右值
}
```

输出：

```text
take(const Widget&)
take(Widget&&)
take(Widget&&)
take(const Widget&)
take(const Widget&)
```

对照代码和输出：

| 实参 | 值类别与类型 | 选中的重载 |
| --- | --- | --- |
| `w` | 左值，`Widget` | `take(const Widget&)` |
| `std::move(w)` | 将亡值，`Widget&&` | `take(Widget&&)` |
| `Widget{}` | 纯右值，`Widget` | `take(Widget&&)` |
| `cw` | 左值，`const Widget` | `take(const Widget&)` |
| `std::move(cw)` | 将亡值，`const Widget&&` | `take(const Widget&)` |

最后一行是常见的坑：对 `const` 对象调用 `std::move`，得到的是 `const Widget&&`，它不能绑定到 `Widget&&`，只能落到 `const Widget&` 上，于是调用的是拷贝构造。g++ 不会为此报警，第 8 节的 clang-tidy 检查可以把它找出来。

## 4. 编写移动构造与移动赋值

### 接管资源，然后把源对象置空

**移动操作只做两件事：把源对象的资源句柄复制给自己，再把源对象改成不持有资源的状态。** 第 1 节的 `Buffer` 已经展示了移动构造函数，下面补上两个赋值运算符，加进 `Buffer` 的 `public` 部分即可：

```cpp
    Buffer& operator=(const Buffer& rhs) {   // 拷贝赋值
        if (this == &rhs) return *this;
        int* fresh = new int[rhs.size_];     // 先分配并复制，全部成功后才动旧资源
        for (std::size_t i = 0; i < rhs.size_; ++i) fresh[i] = rhs.data_[i];
        delete[] data_;
        data_ = fresh; size_ = rhs.size_; rid_ = ++g_seq;
        std::printf("拷贝赋值 新分配资源#%d，复制 %zu 个元素\n", rid_, size_);
        return *this;
    }
    Buffer& operator=(Buffer&& rhs) noexcept {  // 移动赋值
        if (this == &rhs) return *this;         // 防止 b = std::move(b)
        delete[] data_;                         // 先释放自己原来的资源
        data_ = std::exchange(rhs.data_, nullptr);  // 接管资源，并把源对象置空
        size_ = std::exchange(rhs.size_, 0);
        rid_ = std::exchange(rhs.rid_, 0);
        std::printf("移动赋值 接管资源#%d，源对象被置空\n", rid_);
        return *this;
    }
```

调用它们的代码和输出如下：

```cpp
int main() {
    Buffer a(10);
    Buffer b(20);
    b = a;             // 拷贝赋值
    b = std::move(a);  // 移动赋值
}
```

```text
构造     资源#1 size=10
构造     资源#2 size=20
拷贝赋值 新分配资源#3，复制 10 个元素
移动赋值 接管资源#1，源对象被置空
析构     资源#1，释放内存
析构     资源#0（已空，无需释放）
```

三个细节：

- 移动赋值开头要先 `delete[] data_`，释放自己原来的资源，否则资源#3 就泄漏了；移动构造不需要这一步，因为新对象还没有任何资源。
- 移动赋值必须检查自赋值。执行 `b = std::move(b)` 时 `this == &rhs`，不检查的话会先释放 `data_`，再把同一个已经释放的指针赋给自己，析构时就会重复释放。g++ 13 会对这种写法给出 `-Wself-move` 警告。
- `std::exchange(v, new_val)` 返回 `v` 的旧值并把 `v` 改成 `new_val`，一行完成"接管并置空"。拷贝赋值则采用"先分配和复制，全部成功后再释放旧资源"的顺序，`new` 抛出异常时对象保持原状。

被移动过的 `Buffer` 处于"指针为空"的状态，它可以析构，也可以重新赋值后继续使用：

{% mermaid %}
stateDiagram-v2
    state "持有资源" as Owned
    state "已被移走，指针为空" as Moved
    [*] --> Owned : 构造并分配堆内存
    Owned --> Owned : 被拷贝，新对象另外分配
    Owned --> Moved : 移动构造或移动赋值接管资源
    Moved --> Owned : 重新赋值
    Owned --> [*] : 析构并释放内存
    Moved --> [*] : 析构时不释放
{% endmermaid %}

### noexcept 决定 vector 扩容时用移动还是拷贝

**移动构造函数上的 `noexcept` 会影响 `std::vector` 扩容时的选择：移动构造不是 `noexcept` 且类型可以拷贝时，`vector` 改用拷贝来搬走旧元素。**

原因在异常安全。扩容时 `vector` 要把旧内存里的元素逐个搬到新内存，如果搬到一半某个元素的移动构造抛出异常，已经搬走的元素无法还原，`vector` 就做不到"失败后保持原样"。拷贝构造没有这个问题，因为旧元素从未被修改。为了保证扩容失败时 `vector` 保持原状，标准要求这种情况下使用拷贝构造。libstdc++ 的实现采用与 `std::move_if_noexcept` 相同的判断：移动构造是 `noexcept`，或者类型没有拷贝构造，才调用移动构造。

下面的程序把三种类型分别放进 `vector` 并触发一次扩容：

```cpp
#include <cstdio>
#include <type_traits>
#include <vector>

template<bool NoExcept>
struct Tracked {
    Tracked() = default;
    Tracked(const Tracked&) { std::printf("  拷贝构造\n"); }
    Tracked(Tracked&&) noexcept(NoExcept) { std::printf("  移动构造\n"); }
};

struct MoveOnly {  // 没有拷贝构造，移动构造可能抛异常
    MoveOnly() = default;
    MoveOnly(const MoveOnly&) = delete;
    MoveOnly(MoveOnly&&) { std::printf("  移动构造\n"); }
};

template<class T>
void grow(const char* title) {
    std::printf("%s\n", title);
    std::vector<T> v;
    v.reserve(1);
    v.emplace_back();  // 用掉唯一的容量
    v.emplace_back();  // 容量不足，扩容时要把旧元素搬到新内存
}

int main() {
    grow<Tracked<true>>("移动构造带 noexcept：");
    grow<Tracked<false>>("移动构造可能抛异常，且有拷贝构造：");
    grow<MoveOnly>("移动构造可能抛异常，但没有拷贝构造：");
}
```

输出：

```text
移动构造带 noexcept：
  移动构造
移动构造可能抛异常，且有拷贝构造：
  拷贝构造
移动构造可能抛异常，但没有拷贝构造：
  移动构造
```

第一组的移动构造带 `noexcept`，扩容时打印"移动构造"。第二组只是去掉了 `noexcept`，同样的代码就变成"拷贝构造"。第三组没有拷贝构造，即使移动构造可能抛异常，`vector` 也没有别的选择。

想知道自己的类型属于哪一组，可以检查 `std::is_nothrow_move_constructible_v<T>` 的值，或者在移动构造函数里加一行日志，用 `push_back` 触发扩容后观察输出。

### 被移动后的对象是什么状态

**被移动后的对象仍然有效，可以析构、可以重新赋值，但它的值由类型自己决定，使用前要查文档。**

标准库的大部分类型（例如 `std::string`）只要求移动后处于"有效但值未指定"的状态。以 libstdc++ 13 为例，实测移动后 `empty()` 为 `true`，换一个标准库实现未必如此，所以代码不能依赖这个结果。另一部分标准库类型给出了明确保证：`unique_ptr` 和 `shared_ptr` 移动后 `get() == nullptr`，`std::thread` 移动后 `joinable() == false`。

```cpp
#include <cstdio>
#include <memory>
#include <string>
#include <utility>
#include <vector>

int main() {
    std::string s = "a string long enough to stay on the heap";
    std::vector<int> v{1, 2, 3};
    auto p = std::make_unique<int>(42);
    std::string s2 = std::move(s);
    std::vector<int> v2 = std::move(v);
    auto p2 = std::move(p);
    std::printf("s.empty()=%d  v.empty()=%d  p==nullptr:%d\n",
                static_cast<int>(s.empty()), static_cast<int>(v.empty()), p == nullptr);
    s = "assign again";  // 被移动过的对象仍然可以重新赋值、继续使用
    v.push_back(1);
    std::printf("s=\"%s\"  v.size()=%zu\n", s.c_str(), v.size());
    return s2.size() + v2.size() + *p2;
}
```

输出：

```text
s.empty()=1  v.empty()=1  p==nullptr:1
s="assign again"  v.size()=1
```

自己的类可以也应该把移动后的状态定义清楚，`Buffer` 的做法是"指针为空、长度为 0"。另外，`std::move` 不检查对象是否已经被移动过：对同一个对象移动两次可以编译通过，第二次得到的是一个空对象。评审时要求"移动之后不要再读它，或者立即重新赋值"，就是为了避开这类问题。

## 5. 转发引用与 std::forward

### 模板里的 T&& 不一定是右值引用

**函数模板中，参数写成 `T&&` 且 `T` 由该函数自己推导时，它是转发引用：传入左值时 `T` 被推导为左值引用，传入右值时 `T` 被推导为普通类型。** 这条规则是 `std::forward` 能工作的前提。

下面的 `relay` 和 `relay_wrong` 都接收 `T&&`，区别只在把参数传给 `take` 时用的是 `std::move` 还是 `std::forward`：

```cpp
#include <cstdio>
#include <type_traits>
#include <utility>

struct Widget {};
void take(const Widget&) { std::puts("take(const Widget&)"); }
void take(Widget&&) { std::puts("take(Widget&&)"); }

template<class T>
void deduce(T&&) {
    std::printf("T 被推导为 %s\n", std::is_lvalue_reference_v<T> ? "Widget&" : "Widget");
}

template<class T>
void relay_wrong(T&& x) { take(std::move(x)); }     // 无条件转成右值

template<class T>
void relay(T&& x) { take(std::forward<T>(x)); }     // 保持调用者给出的值类别

int main() {
    Widget w;
    deduce(w);
    deduce(Widget{});
    std::puts("relay_wrong(w):");
    relay_wrong(w);
    std::puts("relay(w):");
    relay(w);
    std::puts("relay(std::move(w)):");
    relay(std::move(w));
    std::puts("relay(Widget{}):");
    relay(Widget{});
}
```

输出：

```text
T 被推导为 Widget&
T 被推导为 Widget
relay_wrong(w):
take(Widget&&)
relay(w):
take(const Widget&)
relay(std::move(w)):
take(Widget&&)
relay(Widget{}):
take(Widget&&)
```

逐项看输出。`deduce(w)` 中 `T` 被推导为 `Widget&`，参数类型 `T&&` 经引用折叠变成 `Widget&`，是左值引用；`deduce(Widget{})` 中 `T` 是 `Widget`，参数类型是 `Widget&&`。

`relay_wrong(w)` 选中了 `take(Widget&&)`。调用者传入的是左值 `w`，却被当成右值处理；如果 `take` 真的接管了资源，`w` 就在调用者不知情的情况下被掏空。这就是模板里不能一律写 `std::move` 的原因：模板的作者不知道调用者传的是左值还是右值，只有调用者才有权决定资源是否转交。

`relay` 使用 `std::forward<T>(x)`，`T = Widget&` 时它返回左值引用，`T = Widget` 时返回右值引用，调用者给出的值类别被原样保留。`std::forward` 的实现同样只有一次 `static_cast`：

```cpp
// std::forward 的主体（省略了处理右值的另一个重载）
template<class T>
constexpr T&& my_forward(std::remove_reference_t<T>& t) noexcept {
    return static_cast<T&&>(t);
}
```

下面两行输出来自对返回类型的检查，`x` 是一个 `int` 左值：

```text
my_forward<int&>(x) 是左值引用：1
my_forward<int>(x) 是左值引用：0
```

`T = int&` 时，`T&&` 经引用折叠变成 `int&`，所以第一行输出 1；`T = int` 时 `T&&` 就是 `int&&`，第二行输出 0。使用时必须显式写出模板参数，`std::forward(x)` 这样的写法无法编译。

转发引用只存在于"`T&&` 且 `T` 是本函数推导出的模板参数"这一种形式。下面几种写法都不是转发引用：

| 写法 | 原因 |
| --- | --- |
| `const T&&` | 多了 `const`，左值传不进去 |
| `std::vector<T>&&` | 参数类型不只是 `T&&` |
| 类模板的成员函数 `void f(T&& x)`，`T` 由类模板确定 | `T` 没有在这次调用中重新推导 |

第一行可以直接验证，下面的代码编译不通过：

```cpp
#include <utility>

template<class T>
void deduce_const(const T&& x) {}

int main() {
    int a = 1;
    deduce_const(a);
}
```

```text
error: cannot bind rvalue reference of type ‘const int&&’ to lvalue of type ‘int’
```

把参数改成 `T&&`，同一个调用就是合法的。

### 完美转发的例子

需要同时接收左值和右值、并把它们原样传给另一个函数时，用转发引用加 `std::forward`。下面的 `Pair` 用一个模板构造函数代替四个重载，代码同样接在 `Buffer` 类后面：

```cpp
class Pair {  // 一个模板构造函数代替四个重载
public:
    template<class A, class B>
    Pair(A&& a, B&& b) : first_(std::forward<A>(a)), second_(std::forward<B>(b)) {}
    Buffer first_, second_;
};

int main() {
    Buffer a(1);
    Buffer b(2);
    std::puts("Pair p(a, std::move(b));");
    Pair p(a, std::move(b));
}
```

输出：

```text
构造     资源#1 size=1
构造     资源#2 size=2
Pair p(a, std::move(b));
拷贝构造 新分配资源#3，源对象仍持有资源#1
移动构造 接管资源#2，源对象被置空
析构     资源#2，释放内存
析构     资源#3，释放内存
析构     资源#0（已空，无需释放）
析构     资源#1，释放内存
```

`Pair` 的构造函数用两个转发引用接收参数，再分别转发给成员。`a` 是左值，`first_` 走拷贝构造；`std::move(b)` 是右值，`second_` 走移动构造并接管资源#2。如果只提供 `Pair(const Buffer&, const Buffer&)` 和 `Pair(Buffer&&, Buffer&&)` 两个重载，`Pair p(a, std::move(b));` 会落到全拷贝的版本上，`b` 被拷贝而不是移动。标准库的 `emplace_back`、`std::make_tuple` 和 `std::thread` 的构造函数都是用转发引用接收参数的。

## 6. 五之法则与零之法则

**析构、拷贝构造、拷贝赋值、移动构造、移动赋值这五个特殊成员函数，要么一个都不写，要么把五个放在一起考虑。** 声明了移动操作之后，编译器会删除默认的拷贝操作；声明了拷贝操作或析构函数之后，编译器不再生成移动操作。

具体的规则有两条。第一，声明了移动构造或移动赋值，拷贝构造和拷贝赋值会被隐式定义为删除。第二，声明了拷贝构造、拷贝赋值或析构函数中的任意一个，移动构造和移动赋值就不再隐式生成，这时对对象使用 `std::move` 会退化为拷贝。

下面的程序用一个带日志的 `Member` 成员观察外层对象实际调用了什么：

```cpp
#include <cstdio>
#include <type_traits>
#include <utility>

struct Member {  // 用日志区分外层对象调用的是拷贝还是移动
    Member() = default;
    Member(const Member&) { std::puts("  Member 拷贝构造"); }
    Member(Member&&) noexcept { std::puts("  Member 移动构造"); }
    Member& operator=(const Member&) { std::puts("  Member 拷贝赋值"); return *this; }
    Member& operator=(Member&&) noexcept { std::puts("  Member 移动赋值"); return *this; }
};

struct AllDefault { Member m; };                 // 什么都没声明
struct WithDtor { Member m; ~WithDtor() {} };    // 只声明析构
struct WithCopyCtor {
    WithCopyCtor() = default;
    WithCopyCtor(const WithCopyCtor&) = default;
    Member m;
};
struct WithMoveCtor {
    WithMoveCtor() = default;
    WithMoveCtor(WithMoveCtor&&) noexcept = default;
    Member m;
};

template<class T>
void probe(const char* name) {
    std::printf("%s：拷贝构造%s\n", name, std::is_copy_constructible_v<T> ? "可用" : "已删除");
    T a, b;
    T c = std::move(a);
    if constexpr (std::is_move_assignable_v<T>) {
        c = std::move(b);
    } else {
        std::puts("  c = std::move(b);  这一行编译不通过");
    }
}

int main() {
    probe<AllDefault>("AllDefault");
    probe<WithDtor>("WithDtor");
    probe<WithCopyCtor>("WithCopyCtor");
    probe<WithMoveCtor>("WithMoveCtor");
}
```

输出：

```text
AllDefault：拷贝构造可用
  Member 移动构造
  Member 移动赋值
WithDtor：拷贝构造可用
  Member 拷贝构造
  Member 拷贝赋值
WithCopyCtor：拷贝构造可用
  Member 拷贝构造
  Member 拷贝赋值
WithMoveCtor：拷贝构造已删除
  Member 移动构造
  c = std::move(b);  这一行编译不通过
```

`AllDefault` 什么都没有声明，五个函数由编译器生成，它们逐成员调用 `Member` 的移动操作。`WithDtor` 只多了一个空的析构函数，移动操作就不再生成，`std::move` 之后调用的是 `Member` 的拷贝操作。这是实际项目里最常见的坑：类里为了释放资源加了析构函数，却没有补上移动操作，此后所有的"移动"都变成了拷贝。`WithCopyCtor` 的结果相同。

`WithMoveCtor` 声明了移动构造，拷贝构造和拷贝赋值被删除；它没有声明移动赋值，移动赋值也不会生成，所以 `c = std::move(b)` 编译不通过：

```text
error: use of deleted function ‘constexpr WithMoveCtor& WithMoveCtor::operator=(const WithMoveCtor&)’
```

五之法则说的就是这件事：写了五个函数中的任何一个，就应该把其余四个要么定义、要么 `= default`、要么 `= delete`，把意图写明。

零之法则是它的另一半。类本身不直接管理资源，资源全部交给 `std::string`、`std::vector`、`std::unique_ptr` 这些 RAII 类型的成员保管，就不需要写任何特殊成员函数，编译器生成的版本会逐成员完成拷贝和移动。第 5 节的 `Pair` 就是这种情况。设计类时先考虑零之法则，确实需要自己管理资源时再用五之法则。

## 7. 移动变拷贝的常见场景

### 四种"移动其实是拷贝"

**只有当类型的移动构造确实只是转交资源时，移动才比拷贝便宜。** 内置类型、`std::array`、`const` 对象和没有移动构造的类型，写 `std::move` 得到的都是拷贝。下面的代码接在 `Buffer` 类后面，其中 `std::vector` 一组作为对照：

```cpp
// 额外需要包含 <array>、<type_traits>、<vector>
class Legacy {  // 声明了拷贝构造，没有写移动构造
public:
    Legacy() = default;
    Legacy(const Legacy&) { std::puts("Legacy 拷贝构造"); }
    int n = 0;
};

int main() {
    int x = 1;
    int y = std::move(x);  // int 没有移动构造，这就是一次拷贝
    std::printf("x=%d y=%d\n", x, y);

    std::array<int, 3> arr{1, 2, 3};
    std::vector<int> vec{1, 2, 3};
    auto arr2 = std::move(arr);  // 逐个复制 3 个 int
    auto vec2 = std::move(vec);  // 转交内部指针
    std::printf("arr.size()=%zu  vec.size()=%zu\n", arr.size(), vec.size());

    const Buffer cb(2);
    static_assert(std::is_same_v<decltype(std::move(cb)), const Buffer&&>);
    Buffer d = std::move(cb);  // const 右值只能绑定 const Buffer&，走拷贝构造

    Legacy a;
    Legacy b = std::move(a);   // 没有移动构造，退化为拷贝构造
    return arr2[0] + static_cast<int>(vec2.size()) + b.n;
}
```

输出：

```text
x=1 y=1
arr.size()=3  vec.size()=0
构造     资源#1 size=2
拷贝构造 新分配资源#2，复制 2 个元素，源对象仍持有资源#1
Legacy 拷贝构造
析构     资源#2，释放内存
析构     资源#1，释放内存
```

对照输出逐项说明：

| 写法 | 实际发生的事 | 原因 |
| --- | --- | --- |
| `int y = std::move(x)` | 复制一个 `int`，`x` 不变 | 内置类型没有移动操作 |
| `auto arr2 = std::move(arr)` | 逐个复制元素，`arr` 不变 | `std::array` 的元素存放在对象内部，没有指针可转交 |
| `auto vec2 = std::move(vec)` | 转交内部指针，`vec` 变空 | `std::vector` 的元素存放在堆上 |
| `Buffer d = std::move(cb)` | 调用拷贝构造 | `cb` 是 `const`，`std::move(cb)` 的类型是 `const Buffer&&`，见第 3 节 |
| `Legacy b = std::move(a)` | 调用拷贝构造 | `Legacy` 声明了拷贝构造，移动构造不会生成，见第 6 节 |

`std::array` 的元素换成可移动的类型也一样：移动 `std::array<Buffer, 3>` 会调用 3 次 `Buffer` 的移动构造，不存在转交指针的捷径。`std::string` 也有类似的一面。以 libstdc++ 13 为例，`sizeof(std::string)` 是 32 字节，不超过 15 个字符的字符串直接存放在对象内部，移动这样的短字符串复制的是对象里的内容而不是指针，开销与拷贝相当。

### return 语句里不要写 std::move

**`return 局部变量;` 让编译器可以做返回值优化，写成 `return std::move(局部变量);` 会多出一次移动构造。**

```cpp
Buffer make_nrvo() {
    Buffer local(10);
    return local;             // NRVO：直接在返回对象里构造
}

Buffer make_prvalue() {
    return Buffer(20);        // C++17 起保证消除
}

Buffer make_pessimizing() {
    Buffer local(30);
    return std::move(local);  // 多余：阻止 NRVO，多一次移动构造
}

int main() {
    std::puts("return local;");
    Buffer a = make_nrvo();
    std::puts("return Buffer(20);");
    Buffer b = make_prvalue();
    std::puts("return std::move(local);");
    Buffer c = make_pessimizing();
}
```

输出：

```text
return local;
构造     资源#1 size=10
return Buffer(20);
构造     资源#2 size=20
return std::move(local);
构造     资源#3 size=30
移动构造 接管资源#3，源对象被置空
析构     资源#0（已空，无需释放）
析构     资源#3，释放内存
析构     资源#2，释放内存
析构     资源#1，释放内存
```

`return local;` 只有一行构造日志：编译器直接在返回对象 `a` 的内存里构造 `local`，这叫具名返回值优化（NRVO）。g++ 13 和 clang 17 在 `-O0` 下都会做这项优化。`return Buffer(20);` 返回的是一个纯右值，C++17 起标准保证它直接在目标对象中构造，连临时对象都不会产生。

`return std::move(local);` 多出一行移动构造和一行"已空"的析构。`std::move(local)` 是一个将亡值表达式，不再是变量名，不满足 NRVO 的条件，编译器只能调用移动构造函数。g++ 会直接给出警告：

```text
warning: moving a local object in a return statement prevents copy elision [-Wpessimizing-move]
```

如果 `local` 的类型没有移动构造，`return std::move(local)` 还会退化成一次拷贝构造，比 `return local` 多做的工作更多。

省略 `std::move` 不会吃亏。标准规定，即使 NRVO 没有发生，编译器也会先把 `local` 当作右值去做重载决议，选中的仍然是移动构造。

### 只能移动的类型怎么传参和返回

**按值接收 `std::unique_ptr` 表示函数接管所有权，调用者必须显式写出 `std::move`；返回值直接 `return`，不要包 `std::move`。**

```cpp
#include <cstdio>
#include <memory>
#include <utility>

struct Task {
    explicit Task(int id) : id(id) { std::printf("Task#%d 构造\n", id); }
    ~Task() { std::printf("Task#%d 析构\n", id); }
    int id;
};

void own(std::unique_ptr<Task> p) {          // 接管所有权：按值接收
    std::printf("own 持有 Task#%d，函数返回时释放\n", p->id);
}

void use(const Task& t) {                    // 只使用对象，不涉及所有权
    std::printf("use 读取 Task#%d\n", t.id);
}

std::unique_ptr<Task> make_task() {
    std::unique_ptr<Task> p(new Task(3));
    return p;                                // 不写 std::move
}

int main() {
    auto p = std::make_unique<Task>(1);
    use(*p);
    own(std::move(p));                       // 所有权交给 own
    std::printf("p 是否为空：%s\n", p ? "否" : "是");
    auto q = make_task();
    std::printf("q 持有 Task#%d\n", q->id);
}
```

输出：

```text
Task#1 构造
use 读取 Task#1
own 持有 Task#1，函数返回时释放
Task#1 析构
p 是否为空：是
Task#3 构造
q 持有 Task#3
Task#3 析构
```

`own` 按值接收参数，`own(std::move(p))` 把所有权交给函数，函数返回时 `Task#1` 被析构，调用者的 `p` 变成空指针。所有权的流向在调用处一目了然。`use` 只读取对象，传入 `*p` 解引用后的引用，不涉及所有权。`make_task` 直接写 `return p;`：`unique_ptr` 的拷贝构造是删除的，这行代码能编译通过，说明编译器选择的是移动构造。

参数写法按函数的意图选择：

| 函数的意图 | 参数写法 | 调用方 |
| --- | --- | --- |
| 接管所有权 | `std::unique_ptr<T> p` | `f(std::move(p))` |
| 修改调用者的指针本身，例如 `reset` | `std::unique_ptr<T>& p` | `f(p)` |
| 只使用对象，不涉及所有权 | `const T&` 或 `T*` | `f(*p)` 或 `f(p.get())` |

`void f(std::unique_ptr<T>&& p)` 很少用到：它拒绝左值，又不能直接表达"接管所有权"，函数内部还得再写一次 `std::move`，按值传递已经足够。这些结论来自 Herb Sutter 的 GotW #91。

## 8. 排查手段、学习路径与难点

### 出问题怎么排查

**先在类的特殊成员函数里打印日志，确认实际调用的是拷贝还是移动，再对照原因逐项排除。**

| 现象 | 常见原因 | 验证手段 |
| --- | --- | --- |
| 加了 `std::move`，耗时没有变化 | 对象是内置类型、`const` 对象、`std::array`，或类型没有移动构造 | 在拷贝、移动构造函数里打印日志 |
| `vector` 扩容时调用拷贝构造 | 移动构造没有标 `noexcept` | 检查 `std::is_nothrow_move_constructible_v<T>` |
| 移动后读到空容器或空指针 | 对象被移动后继续使用 | clang-tidy 的 `bugprone-use-after-move` |
| 传了左值，调用者的对象被掏空 | 转发引用上用了 `std::move` | clang-tidy 的 `bugprone-move-forwarding-reference` |
| 返回值多出一次移动或拷贝 | `return std::move(局部变量)` | `-Wall` 中的 `-Wpessimizing-move` |
| 赋值运算编译报错 use of deleted function | 只声明了移动构造或移动赋值 | 按第 6 节的规则补齐五个函数 |

编译器警告能覆盖一部分问题。用 `-Wall` 编译时，g++ 13 能给出三类相关警告：`-Wpessimizing-move` 对应 `return std::move(局部变量)`；`-Wredundant-move` 提示对已经是右值的表达式多包了一层 `std::move`，例如按值参数上的 `return std::move(s)`；`-Wself-move` 对应 `b = std::move(b)`。

clang-tidy 补上了编译器不管的几类问题，尤其是对 `const` 对象调用 `std::move`：

```bash
clang-tidy --checks='-*,performance-move-const-arg,bugprone-use-after-move,bugprone-move-forwarding-reference' demo.cpp -- -std=c++20
```

clang-tidy 18.1.3 对三种问题给出的提示如下，省略了行号：

```text
warning: std::move of the const variable 's' has no effect; remove std::move() or make the variable non-const [performance-move-const-arg]
warning: 'u' used after it was moved [bugprone-use-after-move]
warning: forwarding reference passed to std::move(), which may unexpectedly cause lvalues to be moved; use std::forward() instead [bugprone-move-forwarding-reference]
```

还有两个常用的验证办法。一是加 `-fno-elide-constructors` 重新编译，关掉返回值优化后对比输出，多出来的移动构造就是 NRVO 省掉的那一次；C++17 强制的拷贝消除不受这个选项影响。二是把代码贴进 C++ Insights，它能显示模板参数被推导成了什么、`std::move` 被展开成哪一种 `static_cast`，以及编译器在哪些位置插入了构造函数的调用。

### 学习路径

| 阶段 | 要掌握 | 练手 |
| --- | --- | --- |
| 1 | 左值、右值、`T&` 与 `T&&` 的绑定规则 | 写出第 3 节的 `take` 重载，先预测输出再运行验证 |
| 2 | 移动构造、移动赋值、`noexcept` | 给自己的资源类补上移动操作，放进 `vector` 观察扩容 |
| 3 | 转发引用、引用折叠、`std::forward` | 用一个转发引用构造函数替代四个重载 |
| 4 | 五之法则、零之法则、返回值优化 | 用 `static_assert` 检查项目里各类的拷贝和移动属性 |
| 5 | 参数传递与返回值的设计 | 评审一段涉及资源转移的接口代码 |

### 难点

移动语义的语法不多，难在三处判断：

- 具名变量永远是左值。移动构造函数的参数类型是右值引用，在函数体内却是左值，初始化成员时还要再 `std::move` 一次。
- 值类别和类型是两回事。`const Widget&&` 是右值，却匹配不了 `Widget&&`；`Widget&& r` 的类型是右值引用，表达式 `r` 却是左值。
- 移动只是允许接管资源，并不保证更快。类型没有移动构造、对象是 `const`、数据存放在对象内部时，移动和拷贝没有区别。

### 面试常见追问

| 追问 | 要点 |
| --- | --- |
| `std::move` 做了什么？ | 一次到右值引用的 `static_cast`，不移动任何东西 |
| 移动后的对象还能用吗？ | 能析构、能重新赋值；值未指定，标准库类型看各自的保证 |
| 移动构造为什么要 `noexcept`？ | `vector` 扩容时，移动构造可能抛异常且类型可拷贝，就改用拷贝 |
| 什么时候移动会变成拷贝？ | 内置类型、`const` 对象、`std::array`，以及没有移动构造的类型 |
| `return std::move(x)` 有什么问题？ | 阻止 NRVO，多一次移动构造；直接 `return x` |

### 下一步读什么

- [shared_ptr 原理与线程安全陷阱](/cpp/cpp-shared-ptr/)：智能指针的所有权、线程安全和传参方式。
- [C++ 工程师知识地图与学习路径](/notes/knowledge-map/)：移动语义在 C++ 知识体系中的位置，以及复习顺序。
- [C++ 分类](/categories/cpp/)：本站的其他 C++ 文章。

### 参考资料

- cppreference：[Value categories](https://en.cppreference.com/w/cpp/language/value_category)、[Move constructors](https://en.cppreference.com/w/cpp/language/move_constructor)、[std::move](https://en.cppreference.com/w/cpp/utility/move)、[std::forward](https://en.cppreference.com/w/cpp/utility/forward)、[Copy elision](https://en.cppreference.com/w/cpp/language/copy_elision)、[The rule of three/five/zero](https://en.cppreference.com/w/cpp/language/rule_of_three)
- 《Effective Modern C++》第 17 条（特殊成员函数的生成规则）、第 23 条（`std::move` 与 `std::forward`）、第 25 条（右值引用上用 `std::move`，转发引用上用 `std::forward`）
- 《C++ Primer（第 5 版）》第 13 章"拷贝控制"
- C++ Core Guidelines：C.21、F.18、F.19
- C++ Insights：[cppinsights.io](https://cppinsights.io/)
