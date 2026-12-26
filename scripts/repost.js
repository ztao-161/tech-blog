'use strict'

// 转载/精选文章声明横幅
// 用法（作者名可以包含空格，URL 可放在任意位置）：
// {% repost 原作者 https://原文链接 来源平台 精选导读 %}
// {% repost 原作者 https://原文链接 来源平台 %}
const { escapeHTML } = require('hexo-util')

function parseRepostArgs(args) {
  const raw = Array.isArray(args) ? args.join(' ').trim() : String(args || '').trim()
  const urlMatch = raw.match(/https?:\/\/[^\s<>"']+/)

  let author = '佚名'
  let url = ''
  let source = '网络公开资料'
  let kind = '精选导读'

  if (urlMatch) {
    const matchedUrl = urlMatch[0].replace(/[.,;:!?，。；：！？]+$/, '')
    const urlStart = urlMatch.index
    const urlEnd = urlStart + urlMatch[0].length

    author = raw.slice(0, urlStart).trim() || '佚名'
    const afterUrl = raw.slice(urlEnd).trim()
    const parts = afterUrl.split(/\s+/).filter(Boolean)

    if (parts.length >= 2) {
      kind = parts.pop()
      source = parts.join(' ')
    } else if (parts.length === 1) {
      source = parts[0]
    }

    try {
      const parsed = new URL(matchedUrl)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        url = matchedUrl
      }
    } catch (err) {
      url = ''
    }
  } else if (args.length >= 1) {
    author = String(args[0] || '佚名').trim() || '佚名'
    if (args[1]) source = String(args[1]).trim()
    if (args[2]) kind = String(args[2]).trim()
  }

  // 旧文章的横幅参数里写的是「转载精选·导读」，分类取消后统一显示为「精选导读」
  return { author, url, source, kind: kind.replace('转载精选', '精选') }
}

hexo.extend.tag.register('repost', function (args) {
  const { author, url, source, kind } = parseRepostArgs(args)
  const link = url
    ? `<a href="${escapeHTML(url)}" target="_blank" rel="noopener noreferrer">${escapeHTML(source)}</a>`
    : escapeHTML(source)

  return `
<div class="repost-banner">
  <div class="repost-icon"><i class="fa-solid fa-share-nodes"></i></div>
  <div class="repost-body">
    <div class="repost-title">${escapeHTML(kind)}</div>
    <div>原文作者：${escapeHTML(author)}　·　来源：${link}</div>
  </div>
</div>`
}, { ends: false })

// 「转载精选」不再是独立分类：导读文章按主题归入所属分类，用「转载」标签和声明横幅区分来源。
// epoll-io-uring-guide.md 的源文件暂时不允许修改，这里在构建期把它的分类改到「操作系统」；
// 该文件解禁后请直接改 front-matter 并删除这段映射。
// 同样直接读 Post 模型而不是 hexo.locals（构建期过滤器执行时 locals 可能是过期缓存，全新构建会导致归类不生效）
hexo.extend.filter.register('before_generate', () => {
  const posts = hexo.model('Post').find({}).toArray()

  const jobs = posts
    .filter((post) => post.categories.toArray().some((cat) => cat.name === '转载精选'))
    .map((post) => post.setCategories(['操作系统']))

  return Promise.all(jobs).then(() => {
    // 没有文章的分类不再生成页面，也不应出现在分类列表里
    const stale = hexo.model('Category').findOne({ name: '转载精选' })
    if (stale && !hexo.model('PostCategory').count({ category_id: stale._id })) {
      hexo.model('Category').remove({ _id: stale._id })
    }
  })
})

// 该文章的渲染缓存里横幅仍写着旧分类名（源文件不可改、缓存不会刷新），输出 HTML 时统一替换
for (const type of ['html', 'xml']) {
  hexo.extend.filter.register(`after_render:${type}`, (output) => {
    if (typeof output !== 'string' || output.indexOf('转载精选·导读') === -1) return output
    return output.split('转载精选·导读').join('精选导读')
  })
}
