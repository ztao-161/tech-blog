'use strict'

// 源文件暂时不允许修改的文章，需要调整的 front-matter 在这里于构建期覆盖。
// 这些文章解禁后请直接改 front-matter 并删除对应条目。
// 标签规则与站内其它文章保持一致（标签不求多，每个标签至少对应两篇文章）：
// 1. 去掉与分类同名的标签（C++ / 操作系统 / Qt / Android / 图形）；
// 2. 只有一篇文章的细标签并入所属的常用标签：
//    多线程 → 并发，Looper / Handler → 事件循环，知识体系 / 经验 → 学习方法，移动语义 → 内存管理，io_uring → IO多路复用（epoll）。

const TAG_OVERRIDES = {
  'epoll-io-uring-guide': ['IO多路复用', 'epoll', '转载'],
  'handler-looper': ['事件循环', '面试'],
  'interview-review-system': ['学习方法', '面试'],
  'move-semantics': ['内存管理', '面试'],
  'qt-thread-affinity': ['信号槽', '并发', '事件循环', '面试']
}

function sameTags(current, target) {
  if (current.length !== target.length) return false
  const set = new Set(current)
  return target.every((name) => set.has(name))
}

// 幂等：标签已经一致的文章不再调用 setTags；没有文章的标签不再生成页面，也不出现在标签列表里
// 注意：这里必须直接读 Post 模型。构建期过滤器执行时 hexo.locals.get('posts') 可能还是
// 处理源文件过程中的过期缓存（全新构建时只有前几篇文章），用它会导致覆盖不生效。
hexo.extend.filter.register('before_generate', () => {
  const posts = hexo.model('Post').find({}).toArray()
  const jobs = []

  for (const post of posts) {
    const target = TAG_OVERRIDES[post.slug]
    if (!target) continue
    const current = post.tags.toArray().map((tag) => tag.name)
    if (!sameTags(current, target)) jobs.push(post.setTags(target))
  }

  return Promise.all(jobs).then(() => {
    const tags = hexo.model('Tag')
    const postTag = hexo.model('PostTag')
    tags.toArray().forEach((tag) => {
      if (!postTag.count({ tag_id: tag._id })) tags.remove({ _id: tag._id })
    })
  })
})
