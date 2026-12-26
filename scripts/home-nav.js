'use strict'

// 首页增强：
// 1. 公告条（展示最新文章；分类导航由吸顶分类条与顶部「分类」菜单承载，不重复铺卡）
// 2. 移动端吸顶分类 Tab（跳转分类页，避免只过滤当前分页）
// 3. 文章页注入「面试高频 / 难度 / 转载」徽标

const CATEGORY_META = {
  'C++': { icon: 'fas fa-code', code: 'C++', g1: '#4f46e5', g2: '#2563eb' },
  操作系统: { icon: 'fas fa-microchip', code: 'OS', g1: '#0d9488', g2: '#0891b2' },
  Qt: { icon: 'fas fa-desktop', code: 'Qt', g1: '#0284c7', g2: '#2563eb' },
  Android: { icon: 'fab fa-android', code: 'AOSP', g1: '#059669', g2: '#0891b2' },
  图形: { icon: 'fas fa-paint-brush', code: 'GFX', g1: '#7c3aed', g2: '#4f46e5' },
  '经验随笔': { icon: 'fas fa-pen-nib', code: 'NOTE', g1: '#a16207', g2: '#b45309' }
}

const CATEGORY_ORDER = ['C++', '操作系统', 'Qt', 'Android', '图形', '经验随笔']

const CATEGORY_COVERS = {
  'C++': '/img/covers/cpp-shared-ptr.svg',
  操作系统: '/img/covers/process-vs-thread.svg',
  Qt: '/img/covers/qt-signal-slot.svg',
  Android: '/img/covers/binder-one-copy.svg',
  图形: '/img/covers/pixel-to-screen.svg',
  经验随笔: '/img/covers/knowledge-map.svg'
}

const FALLBACK_COLORS = [
  ['#0f766e', '#0e7490'],
  ['#4338ca', '#6366f1'],
  ['#b45309', '#d97706'],
  ['#be123c', '#e11d48'],
  ['#15803d', '#16a34a']
]

const FALLBACK_ICONS = [
  'fas fa-folder',
  'fas fa-layer-group',
  'fas fa-star',
  'fas fa-book',
  'fas fa-graduation-cap'
]

function categoryHref(path) {
  let p = path || ''
  if (!p.startsWith('/')) p = '/' + p
  // Hexo 对中文分类可能给出未编码路径；纯 ASCII（含已编码）路径保持原样
  if (/[^\x00-\x7F]/.test(p)) p = encodeURI(p)
  return p
}

function getOrderedCategories() {
  const categories = hexo.locals.get('categories')
  const list = categories
    ? categories
        .toArray()
        .filter((cat) => !cat.parent)
    : []

  const ordered = []
  const used = new Set()
  for (const name of CATEGORY_ORDER) {
    const cat = list.find((c) => c.name === name)
    if (cat) {
      ordered.push(cat)
      used.add(cat.name)
    }
  }

  let colorIdx = 0
  for (const cat of list) {
    if (used.has(cat.name)) continue
    const [g1, g2] = FALLBACK_COLORS[colorIdx % FALLBACK_COLORS.length]
    const icon = FALLBACK_ICONS[colorIdx % FALLBACK_ICONS.length]
    ordered.push(cat)
    cat.__meta = { icon, g1, g2 }
    colorIdx++
  }

  return ordered
}

function categoryCode(cat, meta) {
  if (meta.code) return meta.code
  const slug = String(cat.path || '')
    .split('/')
    .filter(Boolean)
    .pop()
    ?.toUpperCase()
  return slug || 'TOPIC'
}

function buildCard(cat, meta) {
  const name = escapeHtml(cat.name)
  const count = cat.length || 0
  const href = escapeHtml(categoryHref(cat.path))
  const code = escapeHtml(categoryCode(cat, meta))
  const cover = escapeHtml(CATEGORY_COVERS[cat.name] || '')
  const coverImg = cover
    ? `<img class="qn-cover-bg" src="${cover}" alt="" loading="lazy">
           <span class="qn-cover-shade"></span>`
    : ''
  const style = `--g1:${meta.g1};--g2:${meta.g2}`
  return `
        <a class="qn-card" href="${href}" style="${style}">
          <span class="qn-cover" aria-hidden="true">
            ${coverImg}
            <span class="qn-cover-icon"><i class="${meta.icon}"></i></span>
            <span class="qn-cover-code">${code}</span>
          </span>
          <span class="qn-body">
            <span class="qn-name">${name}</span>
            <span class="qn-count">${count} 篇文章</span>
          </span>
        </a>`
}

// 首页公告条：只展示最新一篇文章（标题 + 日期 + 分类）。
// 站点口号已由 Hero 副标题承载，这里不再重复，也不设额外的阅读入口。
function buildHomeEnhance() {
  const posts = hexo.locals.get('posts')
  const latest = posts && posts.sort ? posts.sort('-date').first() : null
  if (!latest) return ''

  const title = escapeHtml(latest.title || '无标题')
  const href = escapeHtml(categoryHref(latest.path))
  const cats =
    latest.categories && latest.categories.toArray ? latest.categories.toArray() : []
  const meta = [formatDateValue(latest.date), cats[0]?.name || '']
    .filter(Boolean)
    .map((item) => escapeHtml(item))
    .join(' · ')
  return `
<section class="home-enhance">
  <a class="home-notice" href="${href}" aria-label="最新文章：${title}">
    <span class="home-notice__badge"><i class="fas fa-newspaper"></i> 最新文章</span>
    <span class="home-notice__content">
      <span class="home-notice__title">${title}</span>
      <span class="home-notice__desc">${meta}</span>
    </span>
    <span class="home-notice__go" aria-hidden="true"><i class="fas fa-arrow-right"></i></span>
  </a>
</section>`
}

function buildCategoryTabs(activeName = '') {
  const ordered = getOrderedCategories()
  const tabs = [
    `<a class="home-catbar__item${activeName ? '' : ' is-active'}" href="/"${
      activeName ? '' : ' aria-current="page"'
    }>首页</a>`,
    ...ordered.map((cat) => {
      const href = escapeHtml(categoryHref(cat.path))
      const active = cat.name === activeName ? ' is-active' : ''
      const count = cat.length || 0
      return `<a class="home-catbar__item${active}" href="${href}"${
        active ? ' aria-current="page"' : ''
      }>${escapeHtml(cat.name)}<span class="home-catbar__count">${count}</span></a>`
    })
  ].join('')

  return `
<nav class="home-catbar" aria-label="文章分类快速导航">
  ${tabs}
</nav>`
}

function buildHeroSubtitle() {
  return `
<div id="site-subtitle" class="hero-subtitle" aria-label="站点口号">
  <span class="hero-slogan">日拱一卒，功不唐捐</span>
  <span class="hero-focus">C++ / Qt / Python / Android / Linux / 面试</span>
</div>`
}

/* ============================================================
   顶部栏增强：快捷导航面板 + 随机一文数据
   面板/入口为构建期注入的静态标记，交互见 source/js/nav-extras.js
   ============================================================ */

const QUICK_GROUPS = [
  {
    title: '本站',
    items: [
      ['fas fa-archive', '文章总览', '/archives/'],
      ['fas fa-folder-open', '分类', '/categories/'],
      ['fas fa-tags', '标签', '/tags/'],
      ['fas fa-book-open', '专栏', '/series/'],
      ['fas fa-user', '关于', '/about/'],
      ['fas fa-rss', 'RSS 订阅', '/atom.xml']
    ]
  },
  {
    title: 'C++ 参考',
    items: [
      ['fas fa-book', 'cppreference 中文', 'https://zh.cppreference.com/w/cpp'],
      ['fas fa-book', 'cppreference 英文', 'https://en.cppreference.com/w/cpp'],
      ['fas fa-code-branch', 'C++ Core Guidelines', 'https://isocpp.github.io/CppCoreGuidelines/CppCoreGuidelines'],
      ['fas fa-book-bookmark', 'Microsoft C++ 文档', 'https://learn.microsoft.com/zh-cn/cpp/'],
      ['fas fa-code', 'GCC 在线文档', 'https://gcc.gnu.org/onlinedocs/']
    ]
  },
  {
    title: '平台与工具',
    items: [
      ['fab fa-android', 'Android Developers', 'https://developer.android.com/'],
      ['fas fa-desktop', 'Qt 文档', 'https://doc.qt.io/'],
      ['fas fa-terminal', 'Linux 内核文档', 'https://www.kernel.org/doc/html/latest/'],
      ['fas fa-layer-group', 'CMake 文档', 'https://cmake.org/cmake/help/latest/']
    ]
  }
]

function buildNavQuickToggle() {
  return `<button type="button" class="nav-quick-toggle" id="nav-quick-toggle" title="快捷导航" aria-label="快捷导航" aria-expanded="false" aria-controls="nav-quick"><i class="fas fa-th-large" aria-hidden="true"></i><span class="nav-quick-toggle__label">快捷导航</span></button>`
}

function quickItem([icon, label, url], baseClass) {
  const external = /^https?:\/\//.test(url)
  const href = external ? url : categoryHref(url)
  const attrs = external ? ' target="_blank" rel="noopener external nofollow noreferrer"' : ''
  return `<a class="${baseClass}${external ? ' is-ext' : ''}" href="${escapeHtml(
    href
  )}"${attrs}><i class="${icon}" aria-hidden="true"></i><span>${escapeHtml(label)}</span></a>`
}

function buildNavQuick() {
  const groups = QUICK_GROUPS.map((group) => {
    const items = group.items.map((item) => quickItem(item, 'nav-quick__item')).join('')
    return `<div class="nav-quick__group"><div class="nav-quick__title">${escapeHtml(
      group.title
    )}</div><div class="nav-quick__items">${items}</div></div>`
  })
  return `<div class="nav-quick" id="nav-quick" hidden>${groups.join('')}</div>`
}

// 移动端抽屉菜单底部的外部参考文档（桌面端由快捷导航面板承载）
function buildDrawerLinks() {
  const items = QUICK_GROUPS.filter((group) => group.title !== '本站')
    .flatMap((group) => group.items)
    .map((item) => quickItem(item, 'drawer-links__item'))
    .join('')
  return `<div class="drawer-links" role="navigation" aria-label="参考文档"><div class="drawer-links__title">参考文档</div><div class="drawer-links__items">${items}</div></div>`
}

// 全部文章链接，输出为 JSON 供「随机一文」在客户端取用（带站点根路径，兼容子目录部署）
function buildSitePostsScript() {
  const posts = hexo.locals.get('posts')
  const arr = posts && posts.toArray ? posts.toArray() : []
  const root = String(hexo.config?.root || '/').replace(/\/$/, '')
  const links = arr.map((post) => categoryHref(`${root}/${String(post.path || '').replace(/^\//, '')}`))
  const json = JSON.stringify(links).replace(/</g, '\\u003c')
  return `<script type="application/json" id="site-posts-json">${json}</script>`
}

let drawerLinkWarned = false

const NAV_OPEN_RE = /<nav\b[^>]*\bid="nav"[^>]*>/

// 幂等注入：顶栏顺序整理为「品牌 …… 菜单 | 搜索 | 随机一文 | 主题 | 快捷导航」。
// 搜索入口移到菜单项之后；快捷导航入口与面板作为导航的最后两项（展开按钮放在最右），
// 运行时生成的「随机一文 / 主题切换」由脚本插到快捷导航入口之前；
// 抽屉按钮（仅移动端显示）同样移到导航末尾，窄屏图标顺序为「搜索 · 随机一文 · 主题 · 菜单」。
// 文章清单输出到页尾
function enhanceNav(data) {
  if (!NAV_OPEN_RE.test(data)) return data
  let html = data
  if (!html.includes('id="nav-quick-toggle"')) {
    const searchRe = /<div id="search-button">[\s\S]*?<\/div>/
    const toggleRe = /<div id="toggle-menu">[\s\S]*?<\/div>/
    const searchHTML = (html.match(searchRe) || [''])[0]
    const toggleHTML = (html.match(toggleRe) || [''])[0]
    html = html.replace(searchRe, '').replace(toggleRe, '')

    // 此时 #menus 是导航的最后一个子元素：搜索入口放回菜单项之后、#menus 闭合之前
    html = html.replace(
      /(<div class="menus_items">[\s\S]*<\/div>)<\/div>(?=<\/nav>)/,
      `$1${searchHTML}</div>`
    )

    const open = NAV_OPEN_RE.exec(html)
    const navEnd = html.indexOf('</nav>', open.index + open[0].length)
    const tail = buildNavQuickToggle() + buildNavQuick() + toggleHTML
    html = html.slice(0, navEnd) + tail + html.slice(navEnd)
  }

  // 没有文章标题链接的页面（首页、归档、分类、标签、关于），滚动后仍需显示站点名
  if (!/class="nav-page-title"/.test(html)) {
    html = ensureIdClass(html, 'nav', 'nav', 'nav-no-page-title')
  }

  // 抽屉菜单的三个闭合标签紧邻 #body-wrap，把参考文档插在菜单列表之后、抽屉内部
  if (!html.includes('class="drawer-links"')) {
    const injected = html.replace(
      /<\/div><\/div><\/div>(?=<div\b[^>]*\bid="body-wrap")/,
      (match) => `</div>${buildDrawerLinks()}</div></div>`
    )
    if (injected === html) {
      if (!drawerLinkWarned) {
        drawerLinkWarned = true
        hexo.log.warn('[home-nav] 未能在抽屉菜单中定位插入点，参考文档未注入')
      }
    }
    html = injected
  }
  if (!html.includes('id="site-posts-json"')) {
    html = html.replace(/<\/body>/i, () => buildSitePostsScript() + '</body>')
  }
  return html
}

function buildCategoryHeader(activeName) {
  const cat = getOrderedCategories().find((item) => item.name === activeName)
  const count = cat?.length || 0
  return `
<div class="page-hero" aria-label="分类标题">
  <span class="page-hero__eyebrow">CATEGORY · 分类</span>
  <h1>${escapeHtml(activeName)}</h1>
  <p>${count} 篇文章</p>
</div>`
}

function getTagCount(tagName) {
  const tag = getTagList().find((item) => item.name === tagName)
  return tag ? tag.count : 0
}

function buildTagHeader(tagName, count) {
  return `
<div class="page-hero" aria-label="标签标题">
  <span class="page-hero__eyebrow">TAG · 标签</span>
  <h1>${escapeHtml(tagName)}</h1>
  <p>${count} 篇文章</p>
</div>`
}

/* ============================================================
   标签页 / 分类索引 / 文章总览（归档）增强
   数据全部来自 Hexo locals，不在此硬编码任何文章或计数
   ============================================================ */

const CN_MONTHS = [
  '一月', '二月', '三月', '四月', '五月', '六月',
  '七月', '八月', '九月', '十月', '十一月', '十二月'
]

function getTagList() {
  const tags = hexo.locals.get('tags')
  const arr = tags ? tags.toArray() : []
  return arr
    .map((tag) => ({
      name: tag.name,
      path: tag.path,
      count: tag.length || (tag.posts && tag.posts.length) || 0
    }))
    .sort((a, b) => b.count - a.count || String(a.name).localeCompare(String(b.name), 'zh'))
}

function getMonthGroups() {
  const posts = hexo.locals.get('posts')
  if (!posts) return []
  const arr = posts.toArray ? posts.toArray() : posts.data || []
  const map = new Map()
  arr.forEach((post) => {
    const d = post.date
    if (!d) return
    const key = d.format ? d.format('YYYY-MM') : String(d).slice(0, 7)
    const parts = key.split('-')
    const year = parts[0]
    const month = Number(parts[1])
    if (!year || !month) return
    if (!map.has(key)) {
      map.set(key, {
        key,
        year,
        month,
        label: `${CN_MONTHS[month - 1]} ${year}`,
        count: 0
      })
    }
    map.get(key).count += 1
  })
  return [...map.values()].sort((a, b) => (a.key < b.key ? 1 : -1))
}

function buildMonthCards() {
  const groups = getMonthGroups()
  // 只有一个月时，月份卡与下方文章列表完全重复，不再展示
  if (groups.length <= 1) return ''
  const cards = groups
    .slice(0, 12)
    .map(
      (g) => `
    <a class="month-card" href="/archives/${g.year}/${String(g.month).padStart(2, '0')}/">
      <span class="month-card__label">${g.label}</span>
      <span class="month-card__count"><strong>${g.count}</strong> 篇</span>
    </a>`
    )
    .join('')
  return `
  <section class="month-block" aria-label="按月归档">
    <div class="month-block__head">
      <h2>时间归档</h2>
      <p>按月回顾，每一篇都算数</p>
    </div>
    <div class="month-grid">${cards}</div>
  </section>`
}

// tiered：标签总览页按文章数分三档（1 篇 / 2–4 篇 / 5 篇以上），样式见 custom.css 的 [data-tier]
function buildTagPills(activeName = '', tiered = false) {
  return getTagList()
    .map((tag) => {
      const href = escapeHtml(categoryHref(tag.path))
      const active = tag.name === activeName
      const tier = tag.count >= 5 ? 3 : tag.count >= 2 ? 2 : 1
      return `
    <a class="tag-pill${active ? ' is-active' : ''}" href="${href}"${
      active ? ' aria-current="page"' : ''
    }${tiered ? ` data-tier="${tier}"` : ''}><span class="tag-pill__hash">#</span>${escapeHtml(
      tag.name
    )}<span class="tag-pill__count">${tag.count}</span></a>`
    })
    .join('')
}

// 标签页：上方为全部标签（带文章数），下方为全部文章的紧凑列表
function enhanceTagsPage(data) {
  const re = /<div[^>]*class="tag-cloud-list[^"]*"[^>]*>[\s\S]*?<\/div>/
  if (!re.test(data)) return data
  data = ensureBodyTypeClass(data, 'type-archives')
  const tags = getTagList()
  const posts = hexo.locals.get('posts')
  const overview = `
  <section class="tag-overview">
    <div class="tag-overview__meta">共 ${tags.length} 个标签 · 按文章数排序</div>
    ${tagPillsBlock('', 'tag-page-tags')}
  </section>`
  // 文章全部集中在同一年时不显示年份小标题
  const years = new Set((posts ? posts.toArray() : []).map((post) => post.date?.format('YYYY')))
  if (years.size <= 1) data = ensureBodyTypeClass(data, 'archive-single-year')
  return data.replace(re, () => overview + buildCompactList(posts))
}

function buildCategoryPills(activeName = '') {
  return getOrderedCategories()
    .map((cat) => {
      const meta = CATEGORY_META[cat.name] || cat.__meta || { icon: 'fas fa-folder' }
      const active = cat.name === activeName
      return `<a class="cat-pill${active ? ' is-active' : ''}" href="${escapeHtml(
        categoryHref(cat.path)
      )}"${active ? ' aria-current="page"' : ''}><i class="${
        meta.icon
      }" aria-hidden="true"></i>${escapeHtml(cat.name)}<span class="cat-pill__count">${
        cat.length || 0
      }</span></a>`
    })
    .join('')
}

// 标签胶囊块：标签较多时在移动端折叠为三行，由 source/js/nav-extras.js 处理展开 / 收起
function tagPillsBlock(activeName, id) {
  const total = getTagList().length
  const collapsible = total > 15
  const toggle = collapsible
    ? `
    <button type="button" class="tag-pills-toggle" aria-expanded="false" aria-controls="${id}" data-expand-label="展开全部 ${total} 个标签" data-collapse-label="收起标签"><i class="fas fa-chevron-down" aria-hidden="true"></i><span>展开全部 ${total} 个标签</span></button>`
    : ''
  return `
    <div class="tag-pills${collapsible ? ' is-collapsed' : ''}" id="${id}">${buildTagPills(
      activeName,
      id === 'tag-page-tags'
    )}</div>${toggle}`
}

// 详情页列表上方的筛选条：分类页列出全部分类，标签页列出全部标签
function buildListFilter(type, activeName) {
  if (type === 'category') {
    return `<section class="list-filter" aria-label="全部分类"><div class="cat-pills">${buildCategoryPills(
      activeName
    )}</div></section>`
  }
  return `<section class="list-filter" aria-label="全部标签">
    <div class="tag-overview__meta">共 ${getTagList().length} 个标签 · 按文章数排序</div>
    ${tagPillsBlock(activeName, 'tag-filter-tags')}
  </section>`
}

function formatDateValue(date) {
  return date && date.format ? date.format(hexo.config?.date_format || 'YYYY-MM-DD') : ''
}

// 与主题归档列表同构的紧凑列表条目：封面、日期、标题、分类与标签
function buildSortItem(post) {
  const title = escapeHtml(post.title || '无标题')
  const href = escapeHtml(categoryHref(post.path))
  const cover = post.cover
  const img = cover
    ? `<a class="article-sort-item-img" href="${href}" title="${title}"><img src="${escapeHtml(
        cover
      )}" alt="${title}" loading="lazy"></a>`
    : ''
  return `
      <div class="article-sort-item${cover ? '' : ' no-article-cover'}">
        ${img}
        <div class="article-sort-item-info">
          <div class="article-sort-item-time"><i class="far fa-calendar-alt"></i><time class="post-meta-date-created"${
            post.date ? ` datetime="${post.date.toISOString()}"` : ''
          }>${formatDateValue(post.date)}</time></div>
          <a class="article-sort-item-title" href="${href}" title="${title}">${title}</a>
          ${postMetaHTML(post)}
        </div>
      </div>`
}

// 把一组文章渲染为「文章列表 N + 按年份分组的紧凑列表」
function buildCompactList(posts) {
  const arr = posts && posts.sort ? posts.sort('-date').toArray() : []
  let year = ''
  const items = arr
    .map((post) => {
      const current = post.date ? post.date.format('YYYY') : ''
      const heading = current !== year ? `<div class="article-sort-item year">${current}</div>` : ''
      year = current
      return heading + buildSortItem(post)
    })
    .join('')
  return `
  <div class="article-sort-title">文章列表<span class="article-sort-count">${arr.length}</span></div>
  <div class="article-sort">${items}</div>`
}

function buildCategoriesIndex() {
  const cats = getOrderedCategories()
  const cards = cats
    .map((cat) => {
      const meta =
        CATEGORY_META[cat.name] ||
        cat.__meta || { icon: 'fas fa-folder', g1: '#0f766e', g2: '#0e7490' }
      return buildCard(cat, meta)
    })
    .join('')
  return `
  <section class="cat-index">
    <div class="cat-index__head">
      <h2>全部分类</h2>
      <p>按技术方向进入，系统梳理知识体系</p>
    </div>
    <div class="cat-index__grid">${cards}</div>
  </section>`
}

function enhanceCategoriesIndex(data) {
  const re = /<ul[^>]*class="category-list"[^>]*>[\s\S]*?<\/ul>/
  if (!re.test(data)) return data
  return data.replace(re, buildCategoriesIndex())
}

function buildSeriesChips() {
  const cats = getOrderedCategories()
  const chips = cats
    .map((cat) => {
      const meta = CATEGORY_META[cat.name] || { icon: 'fas fa-folder' }
      return `<a class="series-chip" href="${escapeHtml(categoryHref(cat.path))}"><i class="${meta.icon}"></i>${escapeHtml(
        cat.name
      )}</a>`
    })
    .join('')
  return `<div class="series-chips"><span class="series-chips__label">分类导航</span>${chips}</div>`
}

function enhanceSeriesPage(data) {
  if (data.includes('class="series-chips"')) return data
  const containerRe = /<(article|div)([^>]*?)id="article-container"([^>]*)>/
  if (!containerRe.test(data)) return data
  data = data.replace(containerRe, (match, tag, before, after) => {
    if (/\bdata-page="series"/.test(after)) return match
    return `<${tag}${before}id="article-container"${after} data-page="series">`
  })
  if (!data.includes('data-page="series"')) return data
  return data.replace(containerRe, (match) => `${match}${buildSeriesChips()}`)
}

function getArchivePosts(locals) {
  const p = locals && locals.page && locals.page.posts
  if (!p) return []
  return p.toArray ? p.toArray() : p.data || []
}

function postMetaHTML(post) {
  const cats = post.categories
    ? post.categories.toArray
      ? post.categories.toArray()
      : Array.isArray(post.categories)
        ? post.categories
        : []
    : []
  const cat = cats[0]
  const catName = cat ? cat.name || cat : ''
  const catHref = cat && cat.path ? categoryHref(cat.path) : ''

  const tags = post.tags
    ? post.tags.toArray
      ? post.tags.toArray()
      : Array.isArray(post.tags)
        ? post.tags
        : []
    : []
  const tagHTML = tags
    .slice(0, 3)
    .map((tag) => {
      const href = escapeHtml(categoryHref(tag.path || '/tags/'))
      return `<a class="asi-tag" href="${href}">#${escapeHtml(tag.name || tag)}</a>`
    })
    .join('')

  return `
  <div class="article-sort-item-meta">
    ${
      catName
        ? `<a class="asi-cat" href="${escapeHtml(catHref)}"><i class="fas fa-folder"></i>${escapeHtml(
            catName
          )}</a>`
        : ''
    }
    ${tagHTML ? `<span class="asi-tags">${tagHTML}</span>` : ''}
  </div>`
}

// 按归档层级（全站 / 年 / 月）统计真实文章数。
// 注意：hexo-pagination 的 page.total 是总页数而非文章数，不能直接使用。
function countArchivePosts(year, month) {
  const posts = hexo.locals.get('posts')
  if (!posts) return 0
  const arr = posts.toArray ? posts.toArray() : posts.data || []
  if (!year) return arr.length
  return arr.filter((post) => {
    const d = post.date
    if (!d) return false
    const key = d.format ? d.format('YYYY-MM') : String(d).slice(0, 7)
    const parts = key.split('-')
    return (
      parts[0] === String(year) && (!month || Number(parts[1]) === Number(month))
    )
  }).length
}

// 每条文章补充分类与标签（幂等：已注入则跳过）
function injectListMeta(data, locals) {
  if (data.includes('article-sort-item-meta')) return data
  const posts = getArchivePosts(locals)
  let index = 0
  return data.replace(/(<a class="article-sort-item-title"[\s\S]*?<\/a>)/g, (match) => {
    const post = posts[index++]
    return post ? match + postMetaHTML(post) : match
  })
}

// 分类 / 标签详情页：主题默认输出归档式列表，这里统一为
// 「上方筛选条（全部分类或全部标签）+ 文章列表 N + 紧凑列表」，样式复用归档页
function enhanceTaxonomyPage(data, locals, { type, activeName, total }) {
  data = ensureBodyTypeClass(data, 'type-archives')

  const titleHTML = `<div class="article-sort-title">文章列表<span class="article-sort-count">${total}</span></div>`
  data = data.replace(/<div class="article-sort-title">[\s\S]*?<\/div>/, () => {
    const filter = buildListFilter(type, activeName)
    return `${filter}${titleHTML}`
  })

  if ((data.match(/class="article-sort-item year"/g) || []).length <= 1) {
    data = ensureBodyTypeClass(data, 'archive-single-year')
  }
  return injectListMeta(data, locals)
}

function enhanceArchivesPage(data, locals, options = {}) {
  const { root = false, title = '文章总览', year = '', month = '' } = options

  // 给 body-wrap 补类型类，供索引页作用域样式使用（紧凑页头/全宽布局）
  data = ensureBodyTypeClass(data, 'type-archives')

  // H1 与页内标题按归档层级命名（文章总览 / 2026 年 / 2026 年 12 月）
  data = data.replace(
    /(<div[^>]*id="page-site-info"[^>]*>\s*<h1[^>]*>)[^<]*(<\/h1>)/,
    `$1${title}$2`
  )
  // 浏览器标签页标题与导航命名保持一致（主题默认写「归档」）
  if (root) data = data.replace(/<title>归档 \|/, () => `<title>${title} |`)

  // 计数：按当前归档层级（全站/年/月）从 posts 统计真实文章数。
  // H1 已表达层级（文章总览 / 2026 年 / 2026 年 12 月），区块标题用固定文案避免重复
  const total = countArchivePosts(year, month)
  const titleHTML = `<div class="article-sort-title">文章列表<span class="article-sort-count">${total}</span></div>`
  data = data.replace(/<div class="article-sort-title">[\s\S]*?<\/div>/, () => titleHTML)

  // 只有一个年份时不显示年份小标题（与月份汇总重复），用状态类交给样式处理
  if ((data.match(/class="article-sort-item year"/g) || []).length <= 1) {
    data = ensureBodyTypeClass(data, 'archive-single-year')
  }

  // 时间归档月份卡片仅在全站归档第一页展示，避免分页/子页重复
  if (root && !data.includes('class="month-block"')) {
    const months = buildMonthCards()
    if (months) {
      data = data.replace(/(<div class="article-sort-title">[\s\S]*?<\/div>)/, `$1${months}`)
    }
  }

  return injectListMeta(data, locals)
}

// 归档路由：全站归档、年份、月份及其分页
const ARCHIVE_ROUTE_RE =
  /^archives(?:\/(\d{4})(?:\/(\d{1,2}))?)?(?:\/page\/(\d+))?\/index\.html$/

// 文章页头图统一使用品牌 Banner：封面图（含标题设计）只用于列表卡片，
// 避免封面文字与文章标题在头图上重叠。作者显式设置 top_img 时不覆盖。
hexo.extend.filter.register('before_post_render', function (data) {
  // null/undefined 表示未显式设置；false 是主题“关闭头图”的语义，不能覆盖。
  if (data.top_img == null && data.cover) {
    data.top_img = '/img/banner.svg'
  }
  return data
})

// 代码块语言标签规范化（Hexo 输出 CPP，参考站风格写作 C++）
const CODE_LANG_MAP = {
  CPP: 'C++',
  CXX: 'C++',
  C: 'C',
  JS: 'JavaScript',
  JAVASCRIPT: 'JavaScript',
  TS: 'TypeScript',
  TYPESCRIPT: 'TypeScript',
  PY: 'Python',
  PYTHON: 'Python',
  SH: 'Shell',
  BASH: 'Shell',
  KOTLIN: 'Kotlin',
  JAVA: 'Java',
  GO: 'Go',
  RUST: 'Rust',
  TEXT: 'TEXT',
  PLAINTEXT: 'TEXT'
}

function normalizeCodeLang(html) {
  return html.replace(
    /(<(?:span|div)[^>]*class="[^"]*code-lang[^"]*"[^>]*>)([\s\S]*?)(<\/(?:span|div)>)/gi,
    (match, open, text, close) => {
      const key = String(text).trim().toUpperCase()
      const mapped = CODE_LANG_MAP[key]
      return mapped ? `${open}${mapped}${close}` : match
    }
  )
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function addHeaderClass(html, className) {
  const safeClass = escapeHtml(className)
  return html.replace(/<header\b([^>]*)>/i, (match, attrs) => {
    if (new RegExp(`class="[^"]*${escapeRegExp(safeClass)}`).test(attrs)) return match
    if (/class="[^"]*"/.test(attrs)) {
      return match.replace(/class="([^"]*)"/, (whole, cls) => `class="${cls} ${safeClass}"`)
    }
    return `<header${attrs} class="${safeClass}">`
  })
}

// 为指定 id 的元素追加类型类，兼容属性顺序、已有 class 与缺少 class 属性
function ensureIdClass(html, tag, id, className) {
  const safeClass = escapeHtml(className)
  const re = new RegExp(`<${tag}\\b([^>]*\\bid="${escapeRegExp(id)}"[^>]*)>`)
  return html.replace(re, (match, attrs) => {
    if (new RegExp(`class="[^"]*\\b${escapeRegExp(safeClass)}\\b`).test(attrs)) {
      return match
    }
    if (/class="[^"]*"/.test(attrs)) {
      return match.replace(/class="([^"]*)"/, (whole, cls) => `class="${cls} ${safeClass}"`)
    }
    return match.replace(/<([a-z]+)([^>]*)>/i, `<$1$2 class="${safeClass}">`)
  })
}

// 为 #body-wrap 追加类型类（如 type-category / type-tag）
function ensureBodyTypeClass(html, className) {
  return ensureIdClass(html, 'div', 'body-wrap', className)
}

function dedupeDateMeta(html) {
  return html.replace(
    /<span class="post-meta-date">([\s\S]*?<\/time>)\s*<\/span>/g,
    (whole, inner) => {
      const created = inner.match(/post-meta-date-created"[^>]*datetime="([^"]+)"/)
      const updated = inner.match(/post-meta-date-updated"[^>]*datetime="([^"]+)"/)
      if (!created || !updated || created[1] !== updated[1]) return whole
      // 移除 created 时间之后的分隔符、更新时间图标/文案/时间，兼容主题新旧类名
      const simplified = inner.replace(
        /\s*<span class="(?:post|article)-meta-separator">[\s\S]*$/,
        ''
      )
      return `<span class="post-meta-date">${simplified}</span>`
    }
  )
}

function getPostCategoryName(page) {
  const categories = page?.categories
  const list = Array.isArray(categories)
    ? categories
    : categories && typeof categories.toArray === 'function'
      ? categories.toArray()
      : []
  const first = list[0]
  return typeof first === 'string' ? first : first?.name || page?.category || ''
}

function getCategorySlug(name) {
  const map = hexo.config?.category_map || {}
  if (map[name]) return String(map[name])
  const lower = String(name || '').toLowerCase()
  const matchedKey = Object.keys(map).find((key) => key.toLowerCase() === lower)
  if (matchedKey) return String(map[matchedKey])
  return lower.replace(/\s+/g, '-')
}

function buildPostBadges(page) {
  if (!page) return ''
  const badges = []

  if (page.interview === true) {
    badges.push(
      '<span class="post-badge post-badge--interview"><i class="fas fa-bolt"></i> 面试高频</span>'
    )
  }

  const levelMap = {
    1: '入门',
    2: '进阶',
    3: '深入'
  }
  if (page.difficulty) {
    const level = Number(page.difficulty)
    badges.push(
      `<span class="post-badge post-badge--level"><i class="fas fa-signal"></i> ${escapeHtml(
        levelMap[level] || '进阶'
      )}</span>`
    )
  }

  if (page.original === false) {
    badges.push(
      '<span class="post-badge post-badge--repost"><i class="fas fa-bookmark"></i> 精选导读</span>'
    )
  }

  if (!badges.length) return ''
  return `<div class="post-badges">${badges.join('')}</div>`
}

// 文末相关推荐：主题只输出日期、标题和摘要，这里给每张卡片补上所属分类
// （卡片结构变为 .info-1 > .info-meta[ 分类, 日期 ] + 标题，样式见 custom.css 的 .relatedPosts-list）
function enhanceRelatedPosts(data) {
  const marker = '<a class="pagination-related" href="'
  if (!data.includes(marker) || data.includes('class="related-cat"')) return data
  const posts = hexo.locals.get('posts')
  return data.replace(
    /(<a class="pagination-related" href="([^"]+)"[^>]*><img[^>]*><div class="info[^"]*"><div class="info-1">)(<div class="info-item-1">[\s\S]*?<\/div>)/g,
    (match, lead, href, dateHTML) => {
      const post = posts.findOne({ path: decodeURI(href).replace(/^\//, '') })
      const cats = post && post.categories ? post.categories.toArray() : []
      const cat = cats[0]
      if (!cat) return match
      return `${lead}<div class="info-meta"><span class="related-cat">${escapeHtml(
        cat.name
      )}</span>${dateHTML}</div>`
    }
  )
}

hexo.extend.filter.register('after_render:html', function (data, locals) {
  const page = locals && locals.page
  const path = locals && locals.path

  // 创建时间与更新时间相同时，移动端/列表页只保留一个日期，避免信息噪声。
  data = dedupeDateMeta(data)

  // 统一代码块语言标签（CPP → C++ 等）
  data = normalizeCodeLang(data)

  // 顶部栏：快捷导航面板与「随机一文」文章清单
  data = enhanceNav(data)

  // 404 页不收录
  if (path === '404.html') {
    data = data.replace(/<head([^>]*)>/i, (match) => `${match}<meta name="robots" content="noindex">`)
  }

  // 侧栏社交图标：站内链接（如 RSS）不需要新标签打开
  data = data.replace(
    /<a class="social-icon" href="(\/[^"]*)" target="_blank"/g,
    '<a class="social-icon" href="$1"'
  )

  // 文章页徽标：直接注入正文容器开头，避免进入首页摘要/搜索索引
  if (page && page.title && page.content !== undefined) {
    const badges = buildPostBadges(page)
    if (badges) {
      data = data.replace(
        /<article[^>]*id="article-container"[^>]*>/,
        (match) => match + badges
      )
    }

    data = enhanceRelatedPosts(data)

    const categoryName = getPostCategoryName(page)
    if (categoryName) {
      data = addHeaderClass(data, `post-cat-${getCategorySlug(categoryName)}`)
    }
  }

  const isHome = path === 'index.html' || /^page\/\d+\/index\.html$/.test(path || '')
  const isCategory =
    !!page?.category &&
    /^categories\/[^/]+\/(?:page\/\d+\/)?index\.html$/.test(path || '')
  const isTag =
    !!page?.tag && /^tags\/[^/]+\/(?:page\/\d+\/)?index\.html$/.test(path || '')

  // 独立索引页增强（标签计数、分类卡片、分类导航、文章总览时间线）
  if (path === 'tags/index.html') data = enhanceTagsPage(data)
  if (path === 'categories/index.html') data = enhanceCategoriesIndex(data)
  if (path === 'series/index.html') data = enhanceSeriesPage(data)
  const archiveMatch = (path || '').match(ARCHIVE_ROUTE_RE)
  if (archiveMatch) {
    const year = archiveMatch[1]
    const month = archiveMatch[2]
    let archiveTitle = '文章总览'
    if (year && month) archiveTitle = `${year} 年 ${Number(month)} 月`
    else if (year) archiveTitle = `${year} 年`
    data = enhanceArchivesPage(data, locals, {
      root: path === 'archives/index.html',
      title: archiveTitle,
      year: year || '',
      month: month || ''
    })
  }

  // 首页/分类/标签详情页：补类型类，供作用域样式使用
  if (isHome) data = ensureBodyTypeClass(data, 'type-home')
  if (isCategory) data = ensureBodyTypeClass(data, 'type-category')
  if (isTag) data = ensureBodyTypeClass(data, 'type-tag')

  if (!isHome && !isCategory && !isTag) return data

  // 首页使用稳定的静态口号，避免打字机 CDN 不可达时 Hero 空白。
  if (isHome && !/<div[^>]*id="site-subtitle"/.test(data)) {
    data = data.replace(
      /(<h1[^>]*id="site-title"[^>]*>[\s\S]*?<\/h1>)/,
      (match) => match + buildHeroSubtitle()
    )
  }

  // 分类页头部默认只有背景图，补充分类标题与文章数。
  if (isCategory && !/class="page-hero"/.test(data)) {
    data = addHeaderClass(data, 'has-page-hero')
    // 移除主题原生 #page-site-info 中的 H1，避免分类页出现两个 H1（SEO/无障碍）
    data = data.replace(
      /<div[^>]*id="page-site-info"[^>]*>[\s\S]*?<\/div>/,
      ''
    )
    data = data.replace(
      /<header[^>]*id="page-header"[^>]*>/,
      (match) => match + buildCategoryHeader(page.category)
    )
  }

  // 标签详情页：注入统一的标签页头（名称 + 真实文章数）
  const tagName = typeof page.tag === 'string' ? page.tag : page.tag?.name || ''
  if (isTag && !/class="page-hero"/.test(data)) {
    data = addHeaderClass(data, 'has-page-hero')
    data = data.replace(
      /<div[^>]*id="page-site-info"[^>]*>[\s\S]*?<\/div>/,
      ''
    )
    data = data.replace(
      /<header[^>]*id="page-header"[^>]*>/,
      (match) => match + buildTagHeader(tagName, getTagCount(tagName))
    )
  }

  // 分类 / 标签详情页：上方筛选条 + 下方紧凑列表
  if (isCategory) {
    const name = page.category || ''
    const cat = getOrderedCategories().find((item) => item.name === name)
    data = enhanceTaxonomyPage(data, locals, {
      type: 'category',
      activeName: name,
      total: cat?.length || 0
    })
  }
  if (isTag) {
    data = enhanceTaxonomyPage(data, locals, {
      type: 'tag',
      activeName: tagName,
      total: getTagCount(tagName)
    })
  }
  if (!isHome) return data

  // 必须插入到 #recent-posts 内部：main.layout 是 flex 行布局，
  // 若作为兄弟节点会挤压文章列与侧边栏。
  const markerRe = /<div[^>]*id="recent-posts"[^>]*>/
  if (!data || !markerRe.test(data)) return data
  if (data.includes('class="home-enhance"') || data.includes('class="home-catbar"')) {
    return data
  }

  try {
    return data.replace(markerRe, (match) => match + buildHomeEnhance() + buildCategoryTabs(''))
  } catch (err) {
    console.error('[home-nav] 首页增强注入失败:', err)
    return data
  }
})

// 本地预览：未匹配的路径返回站点 404 页（静态托管平台通常会自动使用 404.html）
// 优先级设为 100，确保排在主题路由等中间件之后兜底
hexo.extend.filter.register(
  'server_middleware',
  function (app) {
    app.use(function (req, res) {
      res.statusCode = 404
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.end('Not Found')
        return
      }
      const page = hexo.route.get('404.html')
      if (!page) {
        res.end('Not Found')
        return
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      page.on('error', () => res.end('Not Found'))
      page.pipe(res)
    })
  },
  100
)

/* ============================================================
   子路径部署支持
   ============================================================ */

// 站点部署在子路径（GitHub Pages 的 /tech-blog/）时，给输出 HTML 里写死的根路径补上站点根前缀。
// 主题配置注入、构建脚本和文章正文里大量链接是以 / 开头写死的（/css/…、/categories/…），
// 主题的 url_for 管不到它们；已经带前缀的地址、站外地址（https://…、//cdn…）保持不变。
const SITE_ROOT = String(hexo.config?.root || '/')

hexo.extend.filter.register(
  'after_render:html',
  (data) => {
    if (SITE_ROOT === '/' || typeof data !== 'string') return data
    // 去掉首尾斜杠后的根前缀（如 tech-blog），用于识别已经处理过的地址
    const rootName = escapeRegExp(SITE_ROOT.replace(/^\/|\/$/g, ''))
    const attrRe = new RegExp(`\\b(href|src|data-lazy-src)="/(?!(?:${rootName}/|/))`, 'g')
    const urlRe = new RegExp(`url\\((['"]?)/(?!${rootName}/)`, 'g')
    return data
      .replace(attrRe, (match, attr) => `${attr}="${SITE_ROOT}`)
      .replace(urlRe, (match, quote) => `url(${quote}${SITE_ROOT}`)
  },
  20
)
