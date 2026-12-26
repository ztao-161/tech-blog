---
title: 从 invalidate 到像素上屏：Android 图形渲染全链路
categories: 图形
cover: /img/covers/pixel-to-screen.svg
tags:
  - SurfaceFlinger
  - HWC
  - Choreographer
  - BufferQueue
  - VSync
series: Android 框架与图形
interview: true
difficulty: 3
original: true
abbrlink: 53810
date: 2026-12-25 16:00:00
---

> **一句话结论**：App 经 `View.draw`/RenderThread 把画面绘制到 Surface 对应的 Buffer，通过 BufferQueue 入队；SurfaceFlinger 在 VSync 节拍下收集各 Layer，经 GPU 或 HWC 合成后由硬件合成器送上显示屏。

## 1. 全链路地图

{% mermaid %}
sequenceDiagram
    participant App as App 主线程/RenderThread
    participant VSYNC as VSync(Display)
    participant BQ as BufferQueue
    participant SF as SurfaceFlinger
    participant HWC as HWC/Display
    VSYNC-->>App: 收到 VSync 信号(Choreographer)
    App->>App: measure/layout/draw（或 RenderThread 录制渲染指令）
    App->>BQ: queueBuffer（图形 Buffer 入队）
    VSYNC-->>SF: SurfaceFlinger 收到合成 VSync
    SF->>BQ: acquireBuffer 取最新 Buffer
    SF->>SF: 计算 Layer 合成策略(GPU Client / HWC Device)
    SF->>HWC: presentDisplay(layer 列表)
    HWC->>HWC: 硬件叠加/缩放/格式转换
    HWC-->>屏幕: 扫描输出像素
{% endmermaid %}

## 2. 应用侧：一帧是怎么生产出来的

1. `View.invalidate()` 标记脏区域（硬件加速下通常只触发 `RenderNode` 失效）。
2. `Choreographer` 接收 VSync 信号，在主线程依次执行：
   - `CALLBACK_INPUT`（输入）
   - `CALLBACK_ANIMATION`（动画）
   - `CALLBACK_TRAVERSAL`：`measure → layout → draw`
3. 硬件加速开启时，`View.draw` 不直接光栅化像素，而是由 `ThreadedRenderer` 录制 DisplayList（渲染指令），同步/异步提交给 **RenderThread**。
4. RenderThread 用 **Skia/OpenGL ES/Vulkan** 把指令真正光栅化到 `Surface` 背后的 `GraphicBuffer`（由 BufferQueue 分配）。
5. 绘制完成调用 `queueBuffer`，Buffer 从"生产者"队列进入"已排队"状态。

> 关键概念：`Surface` 是 BufferQueue 的生产者端句柄；`SurfaceControl` 是 Window 向 SurfaceFlinger 注册 Layer 的控制句柄。WindowManager 通过 `relayout` 让 WMS/SF 创建对应的 Layer。

## 3. BufferQueue：生产者与消费者的解耦

- BufferQueue 是一个环形缓冲区队列，包含 free/queued/acquired 等状态。
- 生产者（App/Codec）`dequeueBuffer → 绘制 → queueBuffer`；消费者（SurfaceFlinger）`acquireBuffer → 合成 → releaseBuffer`。
- 它用 fence 同步 GPU/硬件操作：`acquire fence` 保证生产者写完，`release fence` 保证消费者读完。
- 音视频解码也走同一套机制：`MediaCodec` 输出到 `Surface` 时，解码帧直接进入 BufferQueue，避免 CPU 拷贝。

## 4. SurfaceFlinger：系统合成器

SurfaceFlinger 是 native 系统服务（`system/bin/surfaceflinger`），负责：

1. 接收每个 Layer 提交的 Buffer 与属性（位置、透明度、裁剪、变换）；
2. 在 VSync 驱动下遍历 Layer 树（Layer 层级由 WMS 管理）；
3. 决定每个 Layer 的合成方式：
   - **Device 合成（HWC）**：交给硬件合成器叠加，省电；
   - **Client 合成（GPU）**：HWC 不支持或层级复杂时，由 SurfaceFlinger 用 GPU 渲染到目标 Buffer，再交给 HWC 送显；
4. `present` 给 HWC，等待硬件完成并触发下一轮 VSync。

## 5. HWC（Hardware Composer）与 VSync

- **HWC** 是显示硬件抽象（HAL），本质是"显示控制器的合成引擎"：支持多个图层的硬件叠加、缩放、旋转、格式转换（如 YUV→RGB），不经过 GPU，功耗低。
- HWC 提供 `validateDisplay`（SurfaceFlinger 询问每层能否硬件合成）与 `presentDisplay`（提交）。
- **VSync** 是显示刷新节拍（如 60/120Hz），由显示硬件产生；`Choreographer`（App 侧）和 SurfaceFlinger 都订阅 VSync，使生产与合成节奏对齐，减少撕裂（tearing）和丢帧（jank）。
- 双缓冲/三缓冲：App 渲染与显示并行，Buffer 数量增加可吸收抖动，但会增加延迟。

## 6. 高频追问链

1. **SurfaceFlinger 和 HWC 的关系？** SF 是软件合成决策者和调度者；HWC 是硬件合成执行者。SF 先 `validate` 询问能力，再决定 Device/GPU 混合合成，最后 `present`。
2. **什么情况下走 GPU（Client）合成？** HWC 不支持的格式/变换、层数超限、需要复杂效果（模糊、混合模式）、或客户端请求了 GPU 合成；其余尽量走 HWC 以省电。
3. **VSync 有什么用？** 让 App 生产帧和 SF 消费帧对齐到显示刷新周期，避免撕裂；Choreographer 是 App 侧 VSync 的回调分发器。
4. **BufferQueue 解决了什么？** 生产者/消费者解耦 + Buffer 复用 + fence 同步，避免重复分配内存和读写竞争。
5. **View 的 draw 在哪执行？** 硬件加速下，主线程录制 DisplayList，RenderThread 负责光栅化；`onDraw` 中拿到的 `Canvas` 是录制用的，不是直接像素。
6. **一帧卡顿发生在哪？** 可能在主线程（measure/layout/draw 超时）、RenderThread（GPU 耗时）、queueBuffer 等待（Buffer 耗尽，backpressure）、SF 合成或 HWC present。可用 Perfetto、HWUI 分析、GPU Profiler 定位。
7. **App 能直接操作显示硬件吗？** 不能。App 只提交 Buffer，合成与送显统一由 SurfaceFlinger + HWC 完成，这是 Android 的安全与资源管理边界。
8. **QT/QML 也是这套吗？** Qt 的 QWidget 用 QPainter 光栅化到 backing store，QML Scene Graph 用 OpenGL/Vulkan 渲染；它们作为普通应用同样把结果提交给平台合成器（Android 上最终也进 SurfaceFlinger；Linux 上通常经 X11/Wayland 合成器）。

## 7. 易混概念

- **Surface vs SurfaceFlinger**：Surface 是生产者端队列接口；SurfaceFlinger 是系统级消费者与合成器。
- **Layer vs View**：View 是 App 进程内的 UI 节点（通过 RenderNode 表达）；Layer 是 SF 侧的合成单元，一个窗口通常对应一个 Layer，硬件图层可进一步拆分。
- **HWC 合成 ≠ 不耗资源**：HWC 有硬件层数、格式与带宽限制，超出就回退 GPU。

## 8. 实战与性能工具

- **Perfetto / systrace**：抓 `view`、`sched`、`gfx`、`hal` 轨道，看 Choreographer 跳帧与 SF 合成耗时。
- **SurfaceFlinger dumpsys**：`adb shell dumpsys SurfaceFlinger` 查看 Layer 列表与合成类型（CLIENT/DEVICE）。
- **GPU 调试**：`adb shell dumpsys gfxinfo <pkg>` 看帧耗时分布；GPU Inspector/AGI 看 GPU 管线。
- **常见卡顿**：主线程 IO/锁/GC、过度绘制、布局嵌套、图片解码、Buffer 饥饿；上面这些工具的用法会整理进[专栏总览](/series/)里规划中的「性能与调试」专栏。

## 9. 参考资料

- AOSP：`frameworks/native/services/surfaceflinger/`、`frameworks/native/libs/gui/BufferQueue*`
- Android 官方文档：Graphics architecture、Choreographer、Hardware Composer HAL
- 本系列：[《BufferQueue 与 fence：图形缓冲区如何在生产者和消费者之间安全流转》](/graphics/bufferqueue-fence/)；MediaCodec 解码帧如何进入屏幕、Qt 与 QML 的绘制差异两篇还在计划中
