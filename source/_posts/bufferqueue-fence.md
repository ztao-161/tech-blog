---
title: BufferQueue 与 fence：图形缓冲区如何在生产者和消费者之间安全流转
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

> **一句话结论**：BufferQueue 是图形缓冲区的生产者—消费者队列，通过 BufferSlot 状态、acquire/release fence 协调“谁可以读、谁可以写”；它让 App、RenderThread、SurfaceFlinger 和 HWC 能并行工作，而不是互相等待整个绘制完成。

## 1. 为什么需要 BufferQueue

图形数据通常很大，逐帧复制会带来高内存带宽和延迟。Android 使用共享缓冲区：

- App 的 `Surface` 是生产者；
- SurfaceFlinger 或其他消费者通过 `Surface` 消费缓冲区；
- BufferQueue 管理一组 BufferSlot，而不是每帧重新分配内存。

常见生产关系包括：

```text
App RenderThread → BufferQueue → SurfaceFlinger → HWC/GPU → 屏幕
Camera/Codec → BufferQueue → SurfaceFlinger
```

## 2. BufferSlot 的基本状态

一个缓冲区槽位大致经历：

1. **Free**：空闲，可被生产者申请；
2. **Dequeued**：生产者正在绘制或写入；
3. **Queued**：生产者已提交，等待消费者获取；
4. **Acquired**：消费者已获取，正在合成或显示；
5. **Released**：消费者释放，可重新进入空闲池。

`dequeueBuffer` 申请可写缓冲区，`queueBuffer` 提交已填充缓冲区；消费者通过 `acquireBuffer` 获取，完成后 `releaseBuffer`。

## 3. fence 解决什么问题

生产者提交缓冲区时，GPU 命令可能还没执行完；消费者如果立刻读取，可能读到半帧数据。fence 是异步同步对象：

- `acquire fence`：消费者等待生产者 GPU 写入完成；
- `release fence`：生产者等待消费者读取/合成完成，才能再次复用该 Buffer；
- 没有 fence 时，只能靠 CPU 阻塞等待，会损失流水线并行度。

可以把 fence 理解为图形流水线上的“完成信号”。

{% mermaid %}
sequenceDiagram
    participant P as 生产者 RenderThread
    participant BQ as BufferQueue
    participant C as 消费者 SurfaceFlinger
    P->>BQ: dequeueBuffer
    P->>P: GPU 绘制并 signal acquire fence
    P->>BQ: queueBuffer
    BQ-->>C: acquireBuffer
    C->>C: 等待 acquire fence 后合成
    C->>BQ: releaseBuffer + release fence
    BQ-->>P: 槽位可复用
{% endmermaid %}

## 4. 双缓冲、三缓冲与卡顿

- 双缓冲：一个绘制、一个显示；若生产者速度快，可能等待消费者释放。
- 三缓冲：额外一个缓冲区用于解耦生产和消费，减少短暂抖动，但会增加一帧延迟和内存。
- Buffer 饥饿：生产者拿不到空闲 Buffer，通常意味着消费者合成、HWC 提交或 fence 等待过慢。

## 5. 高频追问链

1. **Surface 和 BufferQueue 是什么关系？** Surface 是生产者端的抽象，内部关联 BufferQueue；SurfaceFlinger 是主要消费者之一。
2. **为什么要一帧一帧申请 Buffer？** 缓冲队列通过复用槽位和 fence 保证内存安全，避免读写冲突。
3. **Choreographer 和 BufferQueue 如何配合？** VSync 信号驱动 App 遍历、绘制并 queueBuffer；SurfaceFlinger 按合成节奏获取 Buffer。
4. **HWC 与 GPU Client 合成有什么区别？** HWC 可以直接叠加多个图层，减少 GPU 合成；不满足条件时回退 Client 合成。
5. **release fence 不释放会怎样？** 缓冲区长期不能复用，可能导致 dequeueBuffer 阻塞、掉帧甚至 ANR 相关卡顿。
6. **fence 和普通锁有什么区别？** fence 面向 GPU/显示硬件的异步完成事件，不阻塞 CPU 线程的执行流；锁用于保护 CPU 共享数据。

## 6. 易混对比

| 概念 | 解决的问题 | 不解决的问题 |
| --- | --- | --- |
| BufferQueue | 缓冲区分配、队列、所有权流转 | 不保证具体绘制算法正确 |
| fence | GPU/显示设备异步完成同步 | 不保护普通 C++ 对象的线程安全 |
| VSync | 统一帧节奏 | 不保证 App 一定按时完成 |
| SurfaceFlinger | 图层合成与显示提交 | 不负责每个 App 的 View 绘制 |

## 7. 实战踩坑

- 视频解码到 Surface 时，解码器与 SurfaceFlinger 共享 Buffer；若解码器不遵守 release fence，可能出现花屏或缓冲区复用冲突。
- 自定义 `SurfaceView` 线程在 `surfaceDestroyed` 后仍提交帧，可能触发 BufferQueue 已 abandoned。
- 性能分析时只看 CPU 耗时会漏掉 GPU fence 等待；应结合 Perfetto/Systrace 的 `dequeueBuffer`、`queueBuffer`、`acquireBuffer` 和 fence timeline。
- 全屏高分辨率图层占用大量内存，BufferQueue 缓存数量增加后，内存峰值可能超过预期。

## 8. 参考资料

- [Android Graphics：BufferQueue](https://source.android.com/docs/core/graphics/bufferqueue)
- [Android Graphics Architecture](https://source.android.com/docs/core/graphics/arch)
- [Perfetto：Android Graphics tracing](https://perfetto.dev/docs/data-sources/android-graphics)
