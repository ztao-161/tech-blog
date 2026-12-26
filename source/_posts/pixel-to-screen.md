---
title: Android 渲染上屏全链路
categories: 图形
cover: /img/covers/pixel-to-screen.svg
tags:
  - SurfaceFlinger
  - BufferQueue
series: Android 框架与图形
interview: true
difficulty: 3
original: true
abbrlink: 53810
date: 2026-12-25 16:00:00
---

一次 `invalidate()` 到屏幕上的像素变化，中间要经过主线程遍历、RenderThread 绘制、BufferQueue 交接、SurfaceFlinger 合成和 HWC 送显几段，由两路 VSync 分别驱动。排查卡顿时要在这些环节之间判断「时间花在哪一段」，但很多资料把 View 绘制、GPU 绘制和系统合成混在一起讲，读完仍然分不清 `View.draw` 和 SurfaceFlinger 各自做了什么。这篇按一帧的行进顺序说明每一段的输入、输出和同步点，读完之后你可以对着 Perfetto 轨道说出每个 slice 属于哪一段，也能用 `dumpsys gfxinfo` 和 `dumpsys SurfaceFlinger` 区分掉帧是应用画得慢还是合成慢。前置知识是 Handler / Looper 的消息机制（可以先看[Handler 与 Looper 原理](/android/handler-looper/)）和 OpenGL ES 的基本概念。文中函数以 Android 13 的 AOSP 源码为例，其他版本在细节上可能有出入。

## 一、全貌：两路 VSync 驱动的上屏链路

{% mermaid %}
flowchart LR
    subgraph APP["应用进程"]
        A["invalidate 调用 scheduleTraversals<br/>在 Choreographer 登记遍历回调"]
        B["VSync-app 到来<br/>doFrame 依次执行动画、输入、遍历回调<br/>measure、layout、draw 录制命令"]
        C["RenderThread 执行 syncAndDrawFrame<br/>Skia OpenGL 或 Vulkan 管线"]
        D["dequeueBuffer 取缓冲区<br/>GPU 写入，queueBuffer 归还"]
    end
    Q["BufferQueue<br/>生产者与消费者之间的缓冲区队列"]
    subgraph SF["SurfaceFlinger 进程"]
        E["VSync-sf 到来<br/>commit 收集各图层的新缓冲区"]
        F["validateDisplay 询问 HWC<br/>不能硬件合成的图层交给 GPU"]
        G["presentDisplay 送往显示屏"]
    end
    H["HWC 与显示屏"]
    V1(["VSync-app"]) -.-> B
    V2(["VSync-sf"]) -.-> E
    A --> B --> C --> D --> Q --> E --> F --> G --> H
{% endmermaid %}

一帧从应用到屏幕要经过六段：主线程遍历并录制绘制命令、RenderThread 执行命令、BufferQueue 交接缓冲区、SurfaceFlinger 合成、HWC 送显。这些步骤不是由一个线程顺序执行完的，而是由两路 VSync 分段驱动。

显示硬件每个刷新周期产生一次 VSync 信号。SurfaceFlinger 的调度模块把它分发给两类订阅者，并给它们配置不同的相位偏移：应用侧的 VSync（下文称 VSync-app）先到，合成侧的 VSync（下文称 VSync-sf）稍后到。VSync-app 触发应用进程里的 `doFrame`，随后 RenderThread 在同一个周期内完成绘制和 queueBuffer；VSync-sf 触发 SurfaceFlinger 收集缓冲区、合成并送显。相位差的用处是给应用留出「画完并提交」的时间，让 SurfaceFlinger 在自己的 VSync 到来时能取到这一帧的新缓冲区。偏移量由设备配置，不同刷新率下也不一样，不能理解成两路 VSync 固定相差一整帧。

## 二、应用侧：invalidate 只是登记一次请求

`invalidate()` 不会立即重绘。它只把「需要重新遍历」这个请求登记到 Choreographer，真正的遍历要等下一个 VSync-app。

软件绘制下，`View.invalidate()` 把脏矩形沿父链向上合并到 ViewRootImpl，重绘时只重画脏区域。硬件加速下，View 的内容以 display list（绘制命令列表）的形式缓存在 `RenderNode` 里，invalidate 的作用是让对应的 display list 失效，重绘时重新录制，脏区域通常按整个窗口处理。两条路径最后都走到 `ViewRootImpl.scheduleTraversals()`，`requestLayout()` 也会走到这里。

```java
// frameworks/base/core/java/android/view/ViewRootImpl.java，有删减
void scheduleTraversals() {
    if (!mTraversalScheduled) {
        mTraversalScheduled = true;
        // 插入同步屏障：让随后到达的 doFrame 消息优先于队列里的同步消息
        mTraversalBarrier = mHandler.getLooper().getQueue().postSyncBarrier();
        // 只是把 mTraversalRunnable 放进 Choreographer 的遍历回调队列
        mChoreographer.postCallback(
                Choreographer.CALLBACK_TRAVERSAL, mTraversalRunnable, null);
    }
}
```

这段代码里有两个要点。第一个是同步屏障：`postSyncBarrier` 插入的消息会让 MessageQueue 跳过所有同步消息，直到屏障被移除，而 VSync 到达后投递的 `doFrame` 消息是异步消息，所以它能排到队列里积压的普通消息之前执行，屏障的机制见[Handler 与 Looper 原理](/android/handler-looper/)。第二个是 `postCallback`：它不立即执行 runnable，只是入队，然后 Choreographer 调用 `scheduleVsync()` 向 SurfaceFlinger 的调度模块申请下一次 VSync。VSync 到来时，`FrameDisplayEventReceiver.onVsync` 把 `doFrame` 作为异步消息投递到主线程。`mTraversalRunnable` 对应的 `doTraversal()` 会先移除屏障，再进入 `performTraversals()`。

Choreographer 对外暴露的几个方法，用法容易混：

| 方法 | 作用 | 要点 |
| --- | --- | --- |
| `postFrameCallback(FrameCallback)` | 登记一个在下一次 VSync 执行的回调，回调方法是 `doFrame(long frameTimeNanos)` | 内部按 `CALLBACK_ANIMATION` 类型入队，和动画回调处于同一阶段；在创建 Choreographer 的线程上执行，应用里就是主线程 |
| `postFrameCallbackDelayed(cb, delayMillis)` | 延迟指定毫秒后再登记到下一个 VSync | 延迟时间到了之后仍然要等 VSync，不保证精确 |
| `postCallback(callbackType, action, token)` | 按类型登记回调，类型决定执行顺序 | 可选 `CALLBACK_INPUT`、`CALLBACK_ANIMATION`、`CALLBACK_INSETS_ANIMATION`、`CALLBACK_TRAVERSAL`、`CALLBACK_COMMIT` |
| `removeCallbacks(type, action, token)` | 取消登记 | `action` 或 `token` 传 `null` 表示匹配全部 |

`FrameCallback.doFrame` 收到的 `frameTimeNanos` 是 VSync 的时间戳，不是回调实际执行时的时间。两者相差越大，说明 VSync 到来时主线程越忙，这个差值是判断主线程是否卡顿的第一个信号。

## 三、doFrame：主线程在一帧里做什么

`doFrame` 按固定顺序执行五类回调，遍历回调里才会进入 measure、layout、draw；硬件加速下，draw 只是把绘制命令录制下来，不产生像素。

```java
// frameworks/base/core/java/android/view/Choreographer.java，Android 13，有删减
void doFrame(long frameTimeNanos, int frame,
        DisplayEventReceiver.VsyncEventData vsyncEventData) {
    final long frameIntervalNanos = vsyncEventData.frameInterval; // VSync 周期
    try {
        FrameData frameData = new FrameData(frameTimeNanos, vsyncEventData);
        // 顺序固定：输入、动画、系统栏动画、遍历、提交
        doCallbacks(Choreographer.CALLBACK_INPUT, frameData, frameIntervalNanos);
        doCallbacks(Choreographer.CALLBACK_ANIMATION, frameData, frameIntervalNanos);
        doCallbacks(Choreographer.CALLBACK_INSETS_ANIMATION, frameData, frameIntervalNanos);
        doCallbacks(Choreographer.CALLBACK_TRAVERSAL, frameData, frameIntervalNanos);
        doCallbacks(Choreographer.CALLBACK_COMMIT, frameData, frameIntervalNanos);
    } finally {
        Trace.traceEnd(Trace.TRACE_TAG_VIEW);
    }
}
```

把输入放在最前面，是为了让这一帧用上刚到达的触摸事件；动画回调先于遍历执行，动画改变的属性（透明度、位移、`scrollY`）能在同一次遍历里生效。`CALLBACK_TRAVERSAL` 阶段执行 `doTraversal`，进入 `performTraversals()`，依次是 `performMeasure`、`performLayout`、`performDraw`。所有回调必须在同一个 VSync 周期内做完（60 Hz 下是约 16.6 ms），否则这一帧会错过提交时机。

`performDraw` 之后分成两条路，差别在于谁把像素画进缓冲区：

| 对比项 | 软件绘制 | 硬件加速（默认） |
| --- | --- | --- |
| 何时使用 | 目标 API 低于 14、manifest 里关闭 `android:hardwareAccelated`，或 View 被设为 `LAYER_TYPE_SOFTWARE` | 目标 API 不低于 14 时默认开启 |
| `View.draw(Canvas)` 做的事 | 用 Skia 的 CPU 后端把像素直接光栅化到缓冲区 | 往 `RecordingCanvas` 里录制绘制命令，结果存进 `RenderNode` 的 display list |
| 像素在哪里产生 | 主线程 | RenderThread，由 GPU 执行 |
| 缓冲区交接 | `Surface.lockCanvas` 内部 dequeueBuffer，`unlockCanvasAndPost` 内部 queueBuffer | RenderThread 在交换缓冲区时 dequeueBuffer、queueBuffer |
| 耗时落在哪 | 全部在主线程 | 主线程承担遍历和录制，GPU 时间落在 RenderThread |

硬件加速下的 `Canvas` 是录制用的，`canvas.drawXXX()` 只是往命令列表里追加一条指令，这也是为什么 `onDraw` 里不适合做耗时判断：它跑得快不代表这一帧画得快。

## 四、渲染线程：syncAndDrawFrame 与缓冲区交换

硬件加速路径下，`performDraw` 最后调用 `ThreadedRenderer.draw()`，主线程在这里把 display list 交给 RenderThread，并等它完成同步。

```java
// frameworks/base/core/java/android/view/ThreadedRenderer.java，有删减
void draw(View view, AttachInfo attachInfo, DrawCallbacks callbacks) {
    attachInfo.mViewRootImpl.mViewFrameInfo.markDrawStart();
    updateRootDisplayList(view, callbacks);   // 触发 View 树重新录制 display list
    // native 方法：把帧数据交给 RenderThread，同步 display list 并绘制
    final FrameInfo frameInfo = attachInfo.mViewRootImpl.getUpdatedFrameInfo();
    int syncResult = syncAndDrawFrame(frameInfo);
    if ((syncResult & SYNC_LOST_SURFACE_REWARD_IF_FOUND) != 0) {
        // 省略：Surface 已丢失，记录日志并请求下一帧重新布局
    }
}
```

`syncAndDrawFrame` 分成两个阶段。sync 阶段把 display list 树的变化、新的 `RenderNode` 属性和需要上传为纹理的 Bitmap 同步到 RenderThread，主线程要等这个阶段结束才继续往下执行，所以 Bitmap 很大或很多时，主线程在 `draw` 返回前就会被拖住。draw 阶段完全在 RenderThread 上：Skia 用 OpenGL 或 Vulkan 后端执行命令，GPU 把结果写进从 Surface 取出的缓冲区，最后交换缓冲区。后端由系统属性 `debug.hwui.renderer` 决定，默认值是 `skiagl`，部分设备可以切到 `skiavk`。

交换缓冲区这一步容易被忽略。以 OpenGL 管线为例，`eglSwapBuffers` 在 Android 上会做两件事：把画好的缓冲区 queueBuffer 还给队列，并附带一个 acquire fence；再 dequeueBuffer 取下一个空闲缓冲区，并拿到它的 release fence。也就是说，取下一个缓冲区的动作发生在上一次交换时，如果队列里没有空闲缓冲区，`eglSwapBuffers` 会阻塞，RenderThread 就停在这里。

### 用代码看缓冲区交接

先看软件绘制。下面是一个在独立线程里用 `Surface.lockCanvas` 绘制的精简示例，它把 dequeueBuffer、写入、queueBuffer 三步包在两个方法里，适合用来理解 Surface 就是一块可以反复借还的缓冲区。

```java
class FrameSurfaceView extends SurfaceView implements SurfaceHolder.Callback, Runnable {
    private final Object mLock = new Object();
    private volatile boolean mRunning;
    private Surface mSurface;
    private int mColor = Color.RED;

    FrameSurfaceView(Context context) {
        super(context);
        getHolder().addCallback(this);
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        mSurface = holder.getSurface();
        mRunning = true;
        new Thread(this, "software-render").start();
    }

    @Override
    public void run() {
        while (mRunning) {
            synchronized (mLock) {          // 与 surfaceDestroyed 互斥
                Canvas canvas = null;
                try {
                    // 内部 dequeueBuffer 并等待 release fence，没有空闲缓冲区时阻塞
                    canvas = mSurface.lockCanvas(null);
                    canvas.drawColor(mColor);
                } catch (RuntimeException e) { // Surface 无效或拿不到缓冲区
                    break;
                } finally {
                    if (canvas != null) {
                        // 内部 queueBuffer。CPU 已同步写完，所以不需要 acquire fence
                        mSurface.unlockCanvasAndPost(canvas);
                    }
                }
            }
            try { Thread.sleep(16); } catch (InterruptedException e) { return; }
        }
    }

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        mRunning = false;
        synchronized (mLock) { }            // 等绘制线程退出临界区再返回
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) { }
}
```

`lockCanvas` 返回的 `Canvas` 直接画在缓冲区上，`unlockCanvasAndPost` 把缓冲区交给消费者。`surfaceDestroyed` 返回之后 Surface 就不能再用，所以绘制线程和它之间要用同一把锁互斥，否则会在 Surface 销毁后继续 queueBuffer，导致 `IllegalArgumentException`。

原生层的接口更直接，`ANativeWindow` 把这两步暴露成两个函数：

| 函数 | 作用 | 参数与返回值 |
| --- | --- | --- |
| `ANativeWindow_setBuffersGeometry(window, w, h, format)` | 设置缓冲区尺寸与像素格式 | `w`、`h`、`format` 传 0 表示沿用默认值；格式取 `WINDOW_FORMAT_RGBA_8888` 一类的常量 |
| `ANativeWindow_dequeueBuffer(window, &buf, &fenceFd)` | 取一个空闲缓冲区，没有空闲槽位时阻塞 | `fenceFd` 返回 release fence，由调用方负责关闭，-1 表示无需等待；返回 0 表示成功 |
| `ANativeWindow_queueBuffer(window, buf, fenceFd)` | 交还缓冲区 | `fenceFd` 是 acquire fence，所有权转移给 window，调用方不能再关闭；CPU 直接写入时传 -1 |

带 `fenceFd` 参数的这两个函数不属于公开的 NDK 接口：它们声明在 `<vndk/window.h>` 中（`<system/window.h>` 会包含它），供系统和厂商侧的 native 代码使用，公开的 NDK 头文件 `<android/native_window.h>` 里没有它们。对应的 C 代码如下，等待 fence 用的是 `poll`，因为 sync 文件描述符支持用 `poll` 等待信号。

```c
#include <android/native_window.h>
#include <system/window.h>
#include <poll.h>
#include <unistd.h>

// 在工作线程里用 CPU 填充一帧。返回 0 表示成功，-1 表示失败。
static int fill_one_frame(ANativeWindow* window, uint32_t color) {
    ANativeWindowBuffer* buffer = NULL;
    int fence_fd = -1;
    // 1. 取空闲缓冲区，队列里没有 FREE 槽位时这里阻塞
    if (ANativeWindow_dequeueBuffer(window, &buffer, &fence_fd) != 0) {
        return -1;
    }
    if (fence_fd >= 0) {
        // 2. release fence：等上一次的消费者（SurfaceFlinger 或 HWC）读完才能写
        struct pollfd pfd = { .fd = fence_fd, .events = POLLIN, .revents = 0 };
        poll(&pfd, 1, -1);
        close(fence_fd);
    }
    // 3. ANativeWindowBuffer 本身不带 CPU 地址，先映射到进程地址空间，再按 stride 逐行填
    AHardwareBuffer* hardwareBuffer = ANativeWindowBuffer_getHardwareBuffer(buffer);
    void* vaddr = NULL;
    if (AHardwareBuffer_lock(hardwareBuffer, AHARDWAREBUFFER_USAGE_CPU_WRITE_OFTEN,
            -1, NULL, &vaddr) != 0) {
        AHardwareBuffer_release(hardwareBuffer);
        ANativeWindow_cancelBuffer(window, buffer, -1);   // 放弃这个缓冲区，槽位回到 FREE
        return -1;
    }
    uint32_t* pixels = vaddr;
    for (int32_t y = 0; y < buffer->height; y++) {
        for (int32_t x = 0; x < buffer->width; x++) {
            pixels[y * buffer->stride + x] = color;
        }
    }
    // 4. 交还缓冲区。CPU 已同步写完，unlock 得到的 fence 通常是 -1，所有权交给 window
    int acquire_fd = -1;
    AHardwareBuffer_unlock(hardwareBuffer, &acquire_fd);
    AHardwareBuffer_release(hardwareBuffer);
    return ANativeWindow_queueBuffer(window, buffer, acquire_fd) == 0 ? 0 : -1;
}
```

软件路径里 CPU 写像素是同步完成的，所以 queueBuffer 时不需要 acquire fence。GPU 路径则不同：CPU 提交命令后就返回了，像素要等 GPU 执行完才真正写好，这个「GPU 写完了」的信号就是 acquire fence，它由 EGL 或 Vulkan 导出为 sync 文件描述符，随 queueBuffer 一起交给消费者。

## 五、SurfaceFlinger 与 HWC：合成

VSync-sf 到来后，SurfaceFlinger 做三件事：commit 收集各图层的新缓冲区与属性，prepareFrame 通过 `validateDisplay` 决定每一层由谁合成，最后 `presentDisplay` 送显。

{% mermaid %}
sequenceDiagram
    participant Q as BufferQueue（应用图层的消费者侧）
    participant SF as SurfaceFlinger
    participant RE as RenderEngine（GPU）
    participant HWC as HWC HAL
    participant DP as 显示屏
    Note over SF: VSync-sf 到来
    SF->>Q: acquireBuffer，读之前先等 acquire fence
    SF->>SF: commit：收集缓冲区与图层属性
    SF->>HWC: validateDisplay（提交图层列表）
    HWC-->>SF: 每层由 DEVICE 还是 CLIENT 合成
    opt 存在 CLIENT 合成的图层
        SF->>RE: 用 GPU 把这些图层画到 framebuffer target
        RE-->>SF: 绘制完成，带回 GPU 的 fence
    end
    SF->>HWC: presentDisplay
    HWC->>DP: 扫描输出
    HWC-->>SF: present fence 与每个图层的 release fence
    SF->>Q: releaseBuffer，附带 release fence
{% endmermaid %}

SurfaceFlinger 是 native 系统服务，每个窗口在它这里对应一个图层（Layer），WindowManager 负责图层层级和属性。应用的 queueBuffer 最终进入 SurfaceFlinger 持有的消费者侧，VSync-sf 到来时 SurfaceFlinger 在 commit 阶段把最新的缓冲区和属性记录到图层上。随后 `prepareFrame` 把本次要显示的图层列表交给 HWC，由它判断能不能用硬件叠加层直接合成。

| 调用 | 发起方 | 做什么 | 结果 |
| --- | --- | --- | --- |
| `validateDisplay` | SurfaceFlinger | 把图层列表与每层的属性交给 HWC，询问它能否直接合成 | 返回每层的合成类型：DEVICE 由 HWC 硬件叠加，CLIENT 需要先由 GPU 合成 |
| GPU 合成 | SurfaceFlinger 的 RenderEngine | 把 CLIENT 图层用 GPU 画到一个 framebuffer target 缓冲区里 | 产出新的缓冲区与 fence，作为一个图层再交给 HWC |
| `presentDisplay` | SurfaceFlinger | 把最终列表交给 HWC 送显 | 返回 present fence（本帧显示完成的信号）和每个图层的 release fence |
| `releaseBuffer` | SurfaceFlinger 到 BufferQueue | 归还图层缓冲区 | 槽位回到 FREE，附带的 release fence 留给生产者等待 |

HWC 能用硬件叠加是因为显示控制器有专门的合成单元，不占 GPU 时间，也省 GPU 读写内存的带宽。但它的能力有限：图层格式、混合模式、旋转缩放、每个显示屏可处理的图层数量都由硬件决定，超出能力的图层会在 `validateDisplay` 的结果里被标为 CLIENT，SurfaceFlinger 只能用 GPU 先把这些图层合成一层，再交给 HWC。这是「某些界面一出现，GPU 占用就上升」的常见原因，例如带特殊混合模式的浮层或者不支持的像素格式。

以 Android 13 为例，HWC 的 HAL 接口是 AIDL 定义的（`android.hardware.graphics.composer3`），`validateDisplay` 与 `presentDisplay` 都是其中的方法，源码在 `hardware/interfaces/graphics/composer/`。

## 六、fence 在链路里的位置

fence 在链路里只出现在缓冲区换手的两个时刻，作用是告诉接手的一侧「前一位用完了没有」。

| fence | 随哪次交接传递 | 谁产生 | 谁在什么时候等 | 保证的事 |
| --- | --- | --- | --- | --- |
| acquire fence | `queueBuffer`，随缓冲区交给消费者 | 生产者的 GPU（EGL 或 Vulkan 导出的 sync 文件） | SurfaceFlinger 或 HWC，在读取像素之前 | 合成开始前应用已经把像素写完 |
| release fence | `releaseBuffer`，随槽位交还生产者；生产者在下一次 `dequeueBuffer` 时拿到 | HWC，在 `presentDisplay` 之后 | 生产者，在往这个缓冲区写入之前 | 应用重用缓冲区之前，显示控制器已经读完上一次的内容 |

记法是看名字对应哪次交接：acquire fence 随 `acquireBuffer` 到消费者手里，由消费者等；release fence 随 `releaseBuffer` 回到生产者手里，由生产者等。软件绘制用 CPU 同步写完，所以没有 acquire fence 可等；GPU 绘制和 HWC 合成都是异步的，两种 fence 都不能少。fence 的底层实现、`Fence::wait` 与 `Fence::merge`、以及等待超时的后果在[Android BufferQueue 与 fence](/graphics/bufferqueue-fence/)里展开。

## 七、掉帧是怎么发生的

掉帧就是某一帧没赶上它该提交的 VSync。链路上任何一段超过一个 VSync 周期都会造成这个结果，排查的第一步是确定卡在哪一段。

| 发生位置 | 常见原因 | 在工具里的表现 |
| --- | --- | --- |
| 主线程 | 布局复杂、`onDraw` 录制的命令过多、Bitmap 解码、GC、IO 或锁等待 | `Choreographer#doFrame` 超过一个 VSync 周期；`dumpsys gfxinfo` 里 `Number Slow UI thread` 增长 |
| RenderThread 的 sync 阶段 | 大量 Bitmap 要上传为纹理，View 带软件层需要重绘 | RenderThread 上 `syncFrameState` 变长，主线程停在 `syncAndDrawFrame` |
| RenderThread 的 draw 阶段 | GPU 过载：过度绘制、大图、复杂着色器 | `DrawFrame` 变长，GPU completion 轨道上 fence 到达得晚 |
| `dequeueBuffer` 阻塞 | 缓冲区耗尽：SurfaceFlinger 或 HWC 迟迟不归还缓冲区，或应用自己占用了过多缓冲区 | `eglSwapBuffers` 内部长时间阻塞 |

缓冲区耗尽和三重缓冲有关。双缓冲下，显示屏正在扫描一个缓冲区时，应用只能往另一个里写，某一帧只要稍慢一点就赶不上本次提交，只能再等一个完整的 VSync。三重缓冲多出一个缓冲区，应用可以提前准备下一帧，吸收这种抖动。代价是多一份显存（按 1080×2400、每像素 4 字节计算，一个缓冲区约 10 MB）和最多多一帧的延迟。应用窗口的缓冲区数量由 BufferQueue 的两端协商，通常看到 3 个可用槽位，具体数值随版本和设备变化。

排查时三类工具各回答一个问题。

`adb shell dumpsys gfxinfo <包名>` 回答「应用有没有掉帧、掉在主线程还是渲染线程」。重点看 `Janky frames` 的百分比、`Number Missed Vsync`、`Number Slow UI thread`、`Number Slow issue draw commands` 和 `Number Frame deadline missed`，后两项分别对应录制命令慢和 GPU 提交慢。加上 `framestats` 参数可以输出每一帧的时间戳，用来定位具体是哪一帧。

`adb shell dumpsys SurfaceFlinger` 回答「合成侧的情况」。输出里有每个图层的合成方式（DEVICE 还是 CLIENT）、参与合成的图层数，以及每个 BufferQueue 槽位的状态（FREE、DEQUEUED、QUEUED、ACQUIRED）。如果大量槽位长期停在 QUEUED 或 ACQUIRED，说明消费端没有及时归还缓冲区。

Perfetto（或旧设备上的 systrace）回答「每一帧的时间花在哪」。抓取时打开 `gfx`、`view`、`sched`、`freq` 这些标签，然后按顺序看：应用的 UI 线程轨道找 `Choreographer#doFrame` 和 `performTraversals`，RenderThread 轨道找 `DrawFrame`、`syncFrameState` 和 `eglSwapBuffers`，VSync 轨道对齐帧边界，GPU completion 轨道看 GPU 是否晚于帧边界完成，SurfaceFlinger 进程轨道看 commit 与合成是否超时。Android 12 起还有 Frame Timeline 轨道，它直接按帧给出归因（应用错过截止时间、SurfaceFlinger 侧错过、Display HAL 等），适合先看它再下钻。

## 八、学习路径与难点

学习顺序建议分成五步。先用上面的 SurfaceView 示例跑通软件绘制，理解 Surface 就是一块可以反复借还的缓冲区；再用 `postFrameCallback` 打印 `frameTimeNanos` 与当前时间的差值，建立对 VSync 节拍的感觉；然后读三个函数的源码，`ViewRootImpl.scheduleTraversals`、`Choreographer.doFrame`、`ThreadedRenderer.draw`；接着抓一份自己应用的 Perfetto，把每个 slice 对应到本文的六段链路上；最后读 SurfaceFlinger 的 commit 与合成流程，并接着看[Android BufferQueue 与 fence](/graphics/bufferqueue-fence/)。

这份工作里真正难的地方有三处。

第一处是区分两种「绘制」。`View.draw` 在硬件加速下只是录制命令，真正画像素的是 RenderThread 上的 GPU。由此可以推出两个现象：`onDraw` 本身很快但帧仍然卡，问题在 RenderThread 或 GPU；`invalidate` 之后屏幕不会立刻变化，因为要等下一个 VSync-app 才开始遍历。

第二处是两路 VSync 的相位关系。应用先拿到 VSync 开始画，SurfaceFlinger 稍后拿到 VSync 开始合成，中间的时间差是应用能用的预算。设备换成高刷新率以后这个预算同比缩小，这也是很多应用在 120 Hz 设备上掉帧率反而上升的原因。

第三处是 fence 的方向。很多人把 acquire fence 和 release fence 记反，判断方法就是看它随哪次交接传递：随 `acquireBuffer` 走的由消费者等，随 `releaseBuffer` 走的由生产者等。方向记反会导致在错误的线程上等待，比如在主线程等一个本该由 GPU 等的 fence。

面试里围绕这个主题的追问通常有三个：`View.draw` 在哪个线程执行（硬件加速下主线程录制，RenderThread 执行）；一帧卡顿可能发生在哪些环节（主线程、RenderThread 的两个阶段、`dequeueBuffer` 阻塞、SurfaceFlinger 合成）；SurfaceFlinger 和 HWC 的分工（SurfaceFlinger 决策并调度，HWC 执行硬件合成，做不到的交给 GPU）。

## 参考资料

- AOSP 源码：`frameworks/base/core/java/android/view/Choreographer.java`、`frameworks/base/core/java/android/view/ViewRootImpl.java`、`frameworks/base/libs/hwui/`（RenderThread 与 Skia 管线）、`frameworks/native/libs/gui/`（Surface 与 BufferQueue）、`frameworks/native/services/surfaceflinger/`、`hardware/interfaces/graphics/composer/`
- Android 官方文档：Graphics architecture、Hardware Acceleration、Jank、ANativeWindow 的 NDK 参考文档
- Perfetto 官方文档：Android Graphics tracing、Frame Timeline
- 本系列其他文章：[Android BufferQueue 与 fence](/graphics/bufferqueue-fence/)、[Handler 与 Looper 原理](/android/handler-looper/)；更多内容见[系列总览](/series/)与[图形分类](/categories/graphics/)
