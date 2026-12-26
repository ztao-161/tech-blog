---
title: Android BufferQueue 与 fence
categories: 图形
cover: /img/covers/bufferqueue-fence.svg
tags:
  - BufferQueue
  - SurfaceFlinger
  - 面试
series: Android 框架与图形
interview: true
difficulty: 3
original: true
abbrlink: 2559
date: 2026-12-26 13:00:00
---

Android 的图形缓冲区不是每帧复制一遍，而是由生产者填好后交给消费者，用完再还回去。BufferQueue 是管理这段交接的队列，fence 负责在交接时说明「这块缓冲区现在能不能访问」。相机取帧、视频解码到 Surface、SurfaceTexture 预览、SurfaceFlinger 合成，都建立在同一套机制上；实际项目里「相机用一段时间不出帧」「解码预览偶尔卡住」「自定义渲染线程阻塞」这类问题，多半和缓冲区状态或 fence 有关。这篇讲清 BufferQueue 两端的接口、缓冲区的四种状态与转移条件、四个关键函数的阻塞条件，以及 fence 的方向与底层实现。读完之后你能读懂 `dumpsys SurfaceFlinger` 里的槽位状态，也能写出不会把队列堵死的消费者代码。前置知识是[Android 渲染上屏全链路](/graphics/pixel-to-screen/)里 Surface 与 SurfaceFlinger 的关系。文中以 Android 13 的 AOSP 源码为例，接口名和默认值在其他版本上可能不同。

## 一、生产者与消费者：谁在哪一端

BufferQueue 把「往缓冲区里写」和「从缓冲区里读」拆成两端，两端各自持有一个接口，中间是 `BufferQueueCore` 里的一组槽位（BufferSlot）。

{% mermaid %}
flowchart LR
    subgraph PROD["生产者端，实现 IGraphicBufferProducer"]
        A["应用 RenderThread<br/>通过 Surface 写入"]
        B["相机或 MediaCodec 输出<br/>通过 Surface 写入"]
        C["ImageWriter"]
    end
    Q["BufferQueueCore<br/>一组 BufferSlot 与状态机"]
    subgraph CONS["消费者端，实现 IGraphicBufferConsumer"]
        D["SurfaceFlinger<br/>合成后送显"]
        E["SurfaceTexture<br/>作为 GL 纹理使用"]
        F["ImageReader<br/>CPU 可读的 Image"]
    end
    A --> Q
    B --> Q
    C --> Q
    Q --> D
    Q --> E
    Q --> F
{% endmermaid %}

生产者通过 `IGraphicBufferProducer` 调用队列，这是一个 Binder 接口（Android 13 起为 AIDL 定义，包名 `android.gui`；更早的版本是旧式 Binder 或 HIDL 接口，名字相同）。应用拿到的 `Surface` 内部就持有这个接口的实现 `BufferQueueProducer`，所以 `Surface` 是生产者端句柄。消费者端接口是 `IGraphicBufferConsumer`，由 `BufferQueueConsumer` 实现，SurfaceFlinger 的图层、`GLConsumer`（SurfaceTexture 的底层）、`ImageReader` 都是消费者。

| 组件 | 处于哪一端 | 说明 |
| --- | --- | --- |
| `Surface` | 生产者端句柄 | 应用渲染、MediaCodec 输出、相机输出都通过它 queueBuffer |
| `SurfaceTexture` / `GLConsumer` | 消费者 | 把收到的缓冲区绑定成 GL 纹理；用 `new Surface(surfaceTexture)` 创建对应的生产者 Surface |
| `ImageReader` | 消费者 | 产出 CPU 可读的 `Image`；用 `getSurface()` 取得交给生产者的 Surface |
| `ImageWriter` | 生产者 | 相机重新处理、编码器输入等场景下由应用往 Surface 里写 `Image` |
| 相机、MediaCodec 解码器 | 生产者 | 把目标 Surface 交给它们，由它们填缓冲区 |
| SurfaceFlinger | 消费者 | 消费应用窗口与 SurfaceView 的缓冲区，合成后交给 HWC |

同一个进程里也可以既有生产者又有消费者，例如应用把相机输出接到 `SurfaceTexture`，两端都在应用进程内，BufferQueue 只是让它们不必同时工作。

## 二、缓冲区的四种状态

每个槽位任一时刻处于 FREE、DEQUEUED、QUEUED、ACQUIRED 四种状态之一，状态决定了谁拥有读写权限。

{% mermaid %}
stateDiagram-v2
    [*] --> FREE: 缓冲区分配后
    FREE --> DEQUEUED: dequeueBuffer，生产者取走
    DEQUEUED --> FREE: cancelBuffer，生产者放弃使用
    DEQUEUED --> QUEUED: queueBuffer，生产者写完提交，附 acquire fence
    QUEUED --> ACQUIRED: acquireBuffer，消费者取走，先等 acquire fence 再读
    ACQUIRED --> FREE: releaseBuffer，消费者用完归还，附 release fence
    note right of DEQUEUED
        生产者拥有，写入前先等上一次的 release fence
    end note
    note right of ACQUIRED
        消费者拥有，读完之前生产者不能写入
    end note
{% endmermaid %}

| 状态 | 持有者 | 读权限 | 写权限 | 典型停留原因 |
| --- | --- | --- | --- | --- |
| FREE | BufferQueue | 无 | 无，等待被 dequeue | 队列空闲 |
| DEQUEUED | 生产者 | 生产者 | 生产者，写之前要等上一次的 release fence | 应用正在绘制，GPU 正在渲染 |
| QUEUED | BufferQueue，等待消费者 | 消费者尚未取走 | 无 | 消费者比生产者慢，帧在排队 |
| ACQUIRED | 消费者 | 消费者 | 无 | SurfaceFlinger 等待合成，或应用忘了关闭 `Image` |

有一点经常被讲错：槽位回到 FREE 不等于可以立刻写入。消费者 release 时会把 release fence 一并存进槽位，生产者 dequeue 到这个槽位后会拿到这个 fence，必须等它信号之后才能写。状态与 fence 是两个独立的条件，前者由 BufferQueue 维护，后者由 GPU 和显示控制器的完成时机决定。

## 三、四个关键函数

生产者用 `dequeueBuffer` 和 `queueBuffer`，消费者用 `acquireBuffer` 和 `releaseBuffer`。四个函数里只有 `dequeueBuffer` 会阻塞，另外三个要么立刻成功，要么立刻返回错误。

| 函数 | 调用方 | 做什么 | 阻塞条件 | 关键参数与返回值 |
| --- | --- | --- | --- | --- |
| `dequeueBuffer` | 生产者 | 取一个 FREE 槽位，状态变为 DEQUEUED；必要时重新分配缓冲区 | 没有 FREE 槽位时阻塞，直到消费者 releaseBuffer 唤醒（异步模式下不阻塞） | 传入期望的宽、高、格式和 usage，用于分配；返回槽位号 `slot`、上一次的 release fence、`bufferAge`，以及 `RESULT_BUFFER_NEEDS_REALLOCATION`、`RESULT_RELEASE_ALL_BUFFERS` 等标志 |
| `queueBuffer` | 生产者 | 提交写好的缓冲区，状态变为 QUEUED，并回调消费者的 `onFrameAvailable` | 不阻塞 | 传入槽位号、裁剪区域、变换、时间戳和 acquire fence；槽位不属于该生产者时返回 `BAD_VALUE` |
| `acquireBuffer` | 消费者 | 取出队首缓冲区，状态变为 ACQUIRED | 不阻塞 | 返回 `BufferItem`，含缓冲区、acquire fence、时间戳、变换、帧序号；队列空时返回 `NO_BUFFER_AVAILABLE`，已持有数量超过上限时返回 `INVALID_OPERATION` |
| `releaseBuffer` | 消费者 | 归还缓冲区，状态变为 FREE，并唤醒等待中的 `dequeueBuffer` | 不阻塞 | 传入槽位号与帧序号，帧序号不匹配返回 `STALE_BUFFER_SLOT`；附带的 release fence 存入槽位 |

`dequeueBuffer` 的返回值里有几个细节需要说明。`RESULT_BUFFER_NEEDS_REALLOCATION` 表示这个槽位的缓冲区被重新分配过，生产者需要再调用 `requestBuffer(slot)` 获取新的缓冲区句柄，然后才能映射或绑定到 GPU；`RESULT_RELEASE_ALL_BUFFERS` 表示之前拿到的所有句柄都已失效。以 Android 9 到 12 的接口为例这两个是按位或的标志，Android 13 改为 AIDL 后放在 `DequeueBufferResult` 结构体里，含义没变。`bufferAge` 告诉生产者这块缓冲区里残留的是几帧之前的内容，用于局部重绘时判断能否复用。

缓冲区数量由两端分别设置上限。生产者端通过 `setMaxDequeuedBufferCount` 限制同时持有的数量，消费者端通过 `setMaxAcquiredBufferCount` 限制同时持有的数量，默认值是 1；总槽数由 `BufferQueueProducer` 根据这两个值计算，上限是 64 个。以 Android 12 之后的应用窗口为例，生产者端默认允许同时持有 2 个，消费者端 SurfaceFlinger 同时持有 1 个，稳态下是一个在显示、一个在排队、一个被应用拿去绘制，这就是三重缓冲的来源。这些数值随版本和设备变化，以 `dumpsys SurfaceFlinger` 打印的结果为准。

## 四、背压与缓冲区饥饿

BufferQueue 没有无限排队的空间：所有槽位都被占用时，`dequeueBuffer` 会阻塞，这就是背压。它把消费者变慢的压力传回生产者，避免帧无限堆积。

缓冲区饥饿指的是生产者长时间拿不到 FREE 槽位，根据其他槽位停在哪里可以分三种情况。第一种，槽位停在 ACQUIRED，说明消费者取走后没有归还，例如应用用 `ImageReader` 时忘记 `close()`，或者 SurfaceFlinger 等 HWC 的 release fence 迟迟不到。第二种，槽位停在 QUEUED，说明消费者处理速度跟不上生产者，帧在队列里积压，典型场景是高帧率的相机输出接了处理很慢的消费者。第三种，槽位停在 DEQUEUED，说明生产者自己持有过多缓冲区没有提交，例如多个线程各自 dequeue 后等待同一把锁。

应对办法对应也有三种：消费者及时归还；消费者只取最新帧，丢弃积压的旧帧，`ImageReader.acquireLatestImage` 和异步模式（`setAsyncMode(true)`，队列只保留最新一帧）都是这个思路；生产者侧限制同时持有的数量，避免自己把队列占满。

## 五、fence：异步交接的完成信号

没有 fence 的话，交接只能靠 CPU 同步等待：生产者提交前要等 GPU 画完，消费者归还前要等显示控制器读完，每次等待都会让整条流水线停下来。fence 把「完成」变成一个可以传递、可以异步等待的对象，CPU 提交完工作就可以去干别的。

{% mermaid %}
sequenceDiagram
    participant P as 生产者（GPU）
    participant BQ as BufferQueue
    participant C as 消费者（SurfaceFlinger）
    participant D as 显示控制器（HWC）
    P->>BQ: dequeueBuffer
    BQ-->>P: 槽位与上一次的 release fence
    P->>P: 等 release fence 后写入，写入结束时 GPU 产生 acquire fence
    P->>BQ: queueBuffer，附 acquire fence
    BQ-->>C: onFrameAvailable
    C->>BQ: acquireBuffer
    BQ-->>C: 缓冲区与 acquire fence
    C->>C: 等 acquire fence 后读取
    C->>D: 提交合成
    D-->>C: release fence，表示已经读完
    C->>BQ: releaseBuffer，附 release fence
    BQ-->>P: 槽位回到 FREE，唤醒等待中的 dequeueBuffer
{% endmermaid %}

两类 fence 的方向不同，判断方法看它随哪次交接传递：

| fence | 随哪次交接传递 | 谁产生 | 谁等 | 含义 |
| --- | --- | --- | --- | --- |
| acquire fence | `queueBuffer`，随缓冲区到消费者手里 | 生产者一方：GPU 通过 EGL 或 Vulkan 导出；CPU 直接写入时为 -1，表示无需等待 | 消费者，在读取像素之前 | 生产者已经写完 |
| release fence | `releaseBuffer`，随槽位回到生产者手里 | 消费者一方：HWC 在 `presentDisplay` 后给出；`ImageReader` 等 CPU 读者归还没有 GPU 工作时为 -1 | 生产者，在写入像素之前 | 消费者已经读完 |

底层实现是 Linux 内核的 sync 文件。每个 fence 对应一个文件描述符，它关联内核里的一个 timeline（时间线）上的一个点；驱动在该点的工作完成时发出信号，等待方对描述符 `poll` 或 `sync_wait` 即可。Android 在 `frameworks/native/libs/ui/Fence.h` 里封装成 `Fence` 类，常用成员如下：

| 成员 | 用途 |
| --- | --- |
| `Fence::NO_FENCE`（值 -1） | 表示没有 fence。CPU 同步写入的缓冲区 queue 时传它，消费者不需要等待 |
| `Fence::wait(int timeout)` | 等待 fence 信号。返回 `NO_ERROR` 表示已信号，`TIMED_OUT` 表示超时，其他返回值是错误 |
| `Fence::waitForever(what, lock)` | 无限期等待，参数 `what` 用于超时诊断信息，`lock` 用于等待期间释放互斥锁避免死锁 |
| `Fence::merge(name, f1, f2)` | 把两个 fence 合并成一个，两者都信号后合并结果才信号。典型用途是同时依赖 GPU 和显示两侧的完成 |

fence 的文件描述符是一个容易泄漏的资源。描述符跨 Binder 传递时接收方拿到的是一份复制，AIDL 接口里用 `ParcelFileDescriptor` 表示，Java 侧不显式关闭就要等对象回收；native 侧 `ANativeWindow_queueBuffer` 把描述符所有权交给 window，调用方不能再关闭，而 `ANativeWindow_dequeueBuffer` 返回的 release fence 描述符由调用方负责关闭。

fence 没有按时到达时，等待方会停在那里：消费者等 acquire fence 会推迟合成并错过 VSync，表现为掉帧；生产者等 release fence 会推迟 `dequeueBuffer`，表现为渲染线程阻塞；如果等待发生在主线程（例如在主线程处理 `Image`），等到系统的无响应超时就表现为 ANR。

## 六、代码：SurfaceTexture 与 ImageReader

先看 SurfaceTexture 作为消费者。它内部是 `GLConsumer`，`updateTexImage` 对应 acquireBuffer，`releaseTexImage` 对应 releaseBuffer。下面的代码把取帧放在创建纹理的 GL 线程上执行。

```java
class StreamRenderer implements SurfaceTexture.OnFrameAvailableListener {
    private final SurfaceTexture mTexture;

    StreamRenderer(SurfaceTexture texture, Handler glHandler) {
        mTexture = texture;
        // 指定回调线程：必须与创建纹理的 GL 线程一致
        texture.setOnFrameAvailableListener(this, glHandler);
    }

    // 生产者 queueBuffer 之后回调，运行在 glHandler 所在线程
    @Override
    public void onFrameAvailable(SurfaceTexture st) {
        // acquireBuffer：内部先等 acquire fence，再把最新一帧绑定到纹理。
        // 上一次 acquire 的缓冲区也在这一步被 releaseBuffer 还给生产者
        mTexture.updateTexImage();
        float[] matrix = new float[16];
        mTexture.getTransformMatrix(matrix);   // 含裁剪与旋转的纹理坐标变换
        // ... 用 matrix 采样纹理并绘制四边形 ...
        // 立刻归还当前帧；不调用的话要到下一次 updateTexImage 才归还
        mTexture.releaseTexImage();
    }

    void release() {
        mTexture.release();                    // 不再使用时释放，断开与队列的连接
    }
}
```

这个例子里有两点要注意。`onFrameAvailable` 在 `queueBuffer` 时由 BufferQueue 回调，传 `null` 作为 Handler 时回调运行在任意线程，所以一定要指定 GL 线程的 Handler，否则 `updateTexImage` 会在错误的 GL 上下文中执行。另外，不调用 `releaseTexImage` 也能工作，因为下一次 `updateTexImage` 会归还上一帧，但这意味着生产者始终少一个可用缓冲区，队列容量紧张时更容易阻塞。

再看 `ImageReader`。它是给 CPU 读帧的消费者，每一帧是一个 `Image`，用完必须 `close()`。

```java
// 消费者：CPU 读取 YUV 帧。maxImages 为 3，表示最多同时持有 3 帧
ImageReader reader = ImageReader.newInstance(1920, 1080, ImageFormat.YUV_420_888, 3);
HandlerThread worker = new HandlerThread("image-worker");
worker.start();
reader.setOnImageAvailableListener(new ImageReader.OnImageAvailableListener() {
    @Override
    public void onImageAvailable(ImageReader r) {
        // 取最新一帧，比它旧的待取帧被丢弃；没有新帧时返回 null
        Image image = r.acquireLatestImage();
        if (image == null) return;
        try {
            Image.Plane[] planes = image.getPlanes();
            // acquire 时已经等过 acquire fence，这里读是安全的
            processFrame(planes, image.getWidth(), image.getHeight());
        } finally {
            image.close();   // 等价于 releaseBuffer，把槽位还给生产者
        }
    }
}, new Handler(worker.getLooper()));

// 生产者：把这个 Surface 交给相机或 MediaCodec
Surface producerSurface = reader.getSurface();
```

忘记 `close()` 的后果很直接：`Image` 对应的槽位停在 ACQUIRED，`maxImages` 个槽位全部被占用后，`acquireLatestImage` 拿不到新帧，生产者一侧的 `dequeueBuffer` 拿不到空闲槽位，相机会停止送帧或解码器停止输出，日志里通常能看到缓冲区耗尽或 `max acquired buffer count reached` 的记录。还有一种更隐蔽的写法是在 `onImageAvailable` 里只把 `Image` 存进列表、稍后再处理，这会延长 ACQUIRED 的停留时间，效果和忘记关闭类似。回调 Handler 用的是后台线程，因为 `acquire` 时等待 acquire fence 以及读像素都可能耗时，放到主线程会把卡顿直接带到界面上。

## 七、常见错误与排查

| 现象 | 原因 | 验证与修复 |
| --- | --- | --- |
| `queueBuffer` 返回 `BAD_VALUE`，日志出现 `queueBuffer: slot N is not owned by the producer` | 同一个缓冲区重复 queue，或 queue 了没有 dequeue 过的槽位，常见于提交后仍保留指针并再次提交 | 用 `dumpsys SurfaceFlinger` 查看槽位状态；提交后清空对缓冲区的引用 |
| 生产者 `dequeueBuffer` 阻塞，相机或解码器不再出帧 | 消费者忘记 release：`Image` 没 `close()`，SurfaceTexture 长期不调用 `updateTexImage` | 看槽位是否长期停在 ACQUIRED；在 `finally` 里 `close()`，保证每条路径都归还 |
| 队列里帧越来越多，延迟逐渐变大 | 消费者处理慢于生产者，旧帧在 QUEUED 积压 | 改用 `acquireLatestImage` 或开启异步模式，只保留最新帧 |
| 主线程卡顿，甚至 ANR | 在主线程等待 fence：回调 Handler 用了主线程，`acquire` 时等 GPU 写完 | 回调放到后台线程，处理完再切回主线程更新界面 |
| `Surface` 已销毁后仍提交帧，抛出 `IllegalArgumentException`，日志出现 `BufferQueue has been abandoned` | 渲染线程没有在 `surfaceDestroyed` 返回前停下 | 用锁或 `join` 保证销毁后不再访问 Surface |

排查时先看 `dumpsys SurfaceFlinger`。每个 BufferQueue 的段落里会打印 `mMaxDequeuedBufferCount`、`mMaxAcquiredBufferCount`、当前排队帧数，以及每个槽位的状态（FREE、DEQUEUED、QUEUED、ACQUIRED）和帧序号。对照第二节的表格，看槽位集中停在哪种状态，就能判断是生产者、消费者还是显示侧的问题。需要看时间维度时用 Perfetto：应用进程的 RenderThread 轨道上有 `dequeueBuffer` 和 `queueBuffer` 的 slice，SurfaceFlinger 轨道上有 `acquireBuffer` 与合成记录，GPU completion 与 Frame Timeline 轨道能看到 fence 是否晚于帧边界到达。

## 八、学习路径与难点

建议按四步学。第一步写一个 SurfaceTexture 预览，把相机或解码器接到纹理上，跑通之后再故意去掉 `releaseTexImage`，观察槽位变化。第二步用 `ImageReader` 取帧，在 `close()` 前后分别抓一份 `dumpsys SurfaceFlinger`，确认 ACQUIRED 数量的变化。第三步读源码，顺序是 `frameworks/native/libs/gui/BufferQueueProducer.cpp` 里的 `dequeueBuffer` 与 `waitForFreeSlotThenRelock`、`BufferQueueConsumer.cpp` 里的 `acquireBuffer` 与 `releaseBuffer`，然后是 `frameworks/native/libs/ui/Fence.cpp`。第四步用 Perfetto 抓一次人为制造的缓冲区饥饿，找到阻塞的 `dequeueBuffer`。

难点集中在三处。一是 fence 的方向，记住 acquire fence 随 `acquireBuffer` 到消费者手里、由消费者等，release fence 随 `releaseBuffer` 回到生产者手里、由生产者等，就不会把「谁等谁」弄反。二是状态与 fence 的分离，槽位回到 FREE 只表示所有权归还，能否写入还要看 release fence 有没有信号，`GraphicBuffer::lockAsync` 内部就是在等这个 fence。三是接口随版本变化较大，Android 12 起应用窗口改用 BLASTBufferQueue 提交缓冲区，Android 13 起 Binder 接口改为 AIDL，读资料时要先确认版本，函数名和语义基本稳定，参数形式则经常不同。

面试里常见的追问有四个：Surface 和 BufferQueue 的关系（Surface 是生产者端句柄，内部持有 `IGraphicBufferProducer`）；为什么需要 fence（GPU 和显示控制器异步工作，缓冲区交接时需要知道写入或读取是否完成）；双缓冲和三缓冲的区别（多一个缓冲区吸收抖动，代价是多一份显存和一帧以内的延迟）；`Image` 不关闭会怎样（槽位停在 ACQUIRED，最终生产者拿不到缓冲区）。

## 参考资料

- [Android Graphics：BufferQueue](https://source.android.com/docs/core/graphics/bufferqueue)
- [Android Graphics Architecture](https://source.android.com/docs/core/graphics/arch)
- [Perfetto：Android Graphics tracing](https://perfetto.dev/docs/data-sources/android-graphics)
- AOSP 源码：`frameworks/native/libs/gui/`（BufferQueueProducer、BufferQueueConsumer、BufferQueueCore、Surface）、`frameworks/native/libs/ui/Fence.cpp`、`frameworks/base/graphics/java/android/graphics/SurfaceTexture.java`、`frameworks/base/media/java/android/media/ImageReader.java`
- 本系列其他文章：[Android 渲染上屏全链路](/graphics/pixel-to-screen/)；更多内容见[系列总览](/series/)与[图形分类](/categories/graphics/)
