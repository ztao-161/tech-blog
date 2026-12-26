---
title: 
date: {{ date }}
updated: {{ date }}
categories: 
# 封面图：放到 source/img/covers/xxx.svg（1200x675），首页卡片与文章页头图共用
cover: 
tags: []
series: 
interview: true
difficulty: 1
original: true
---

> **一句话结论**：用一句话讲清这个知识点的本质（面试时的开场回答）。

## 1. 为什么需要它 / 它解决什么问题

（先讲痛点与背景，再给定义）

## 2. 核心原理

（机制拆解；复杂流程用 Mermaid 图，注意使用 {% mermaid %} 标签）

{% mermaid %}
sequenceDiagram
    participant A as 调用方
    participant B as 被调用方
    A->>B: 请求
    B-->>A: 响应
{% endmermaid %}

## 3. 代码 / 动手验证

```cpp
// 最小可运行示例
```

## 4. 高频追问链

1. **追问 1？** 要点回答……
2. **追问 2？** 要点回答……
3. **追问 3？** 要点回答……

## 5. 易混概念对比

| 对比项 | A | B |
| --- | --- | --- |
|  |  |  |

## 6. 实战踩坑

- 现象 → 根因 → 解决方式。

## 7. 参考资料

- 官方文档 / 源码路径 / 经典文章

<!--
分类（categories，建议只填一个主分类，URL 即 /分类/标题/；
  填多个会被 Hexo 当作层级嵌套路径。跨主题请用 tags 关联）：
  C++ / 操作系统 / Qt / Android / 图形 / 经验随笔 / 转载精选
标签（tags）建议 3~6 个，跨分类复用（如 面试、IPC、Binder）。
series：所属专栏中文名，会自动聚合成文章页侧边栏“系列文章”卡片。
interview: true 表示面试题切片；经验/教程可设 false。
difficulty: 1 入门 / 2 进阶 / 3 深入。
original: true 原创；转载文章设 false，并在正文顶部使用（作者名可含空格）：
  {% repost 原作者 https://原文链接 来源平台 转载精选·导读 %}
文件名用英文短名，最终 URL 为 /分类/英文短名/。
-->
