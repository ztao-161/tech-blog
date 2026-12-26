// 顶部栏增强行为：快捷导航面板、随机一文、搜索快捷键、阅读进度条、移动端标签折叠、
// 代码块横向滚动提示、返回列表时恢复滚动位置
// 对应的静态标记由 scripts/home-nav.js 在构建期注入。
// 站点开启 pjax 后 #body-wrap 会被整体替换：document / window 级监听只绑定一次，
// 需要挂到新元素上的处理在每次 pjax:complete 后重跑 initAll()。
(function () {
  'use strict'

  function ready(fn) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', fn, { once: true })
    } else {
      fn()
    }
  }

  function isEditable(target) {
    if (!target) return false
    var tag = target.tagName
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
  }

  /* ---------- 快捷导航面板 ---------- */

  // 面板展开时的滚动位置，用于「滚动后自动收起」
  var quickAnchorY = null

  function setQuickOpen(open, focusToggle) {
    var panel = document.getElementById('nav-quick')
    var toggle = document.getElementById('nav-quick-toggle')
    if (!panel || !toggle) return
    panel.hidden = !open
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false')
    toggle.classList.toggle('is-open', open)
    // 记录展开时的滚动位置：页面滚动超过阈值后面板自动收起
    quickAnchorY = open ? window.scrollY : null
    if (focusToggle) toggle.focus()
  }

  function closeQuickNav(focusToggle) {
    var panel = document.getElementById('nav-quick')
    if (panel && !panel.hidden) setQuickOpen(false, focusToggle)
  }

  // 点击顶栏最右的按钮开合，点击外部或 Esc 关闭；全部事件委托，换页后无需重新绑定
  function bindQuickNav() {
    document.addEventListener('click', function (event) {
      if (event.target.closest('#nav-quick-toggle')) {
        var panel = document.getElementById('nav-quick')
        if (panel) setQuickOpen(panel.hidden)
        return
      }
      var panel = document.getElementById('nav-quick')
      if (panel && !panel.hidden && !panel.contains(event.target)) setQuickOpen(false)
    })
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        closeQuickNav(true)
        closeDrawer()
        closeToc()
      }
    })

    // 窄屏下入口按钮隐藏，面板随之收起，避免残留
    var narrow = window.matchMedia('(max-width: 768px)')
    if (narrow.addEventListener) {
      narrow.addEventListener('change', function (event) {
        if (event.matches) closeQuickNav()
      })
    }
  }

  /* ---------- 随机一文 ---------- */

  // 从构建期输出的文章清单中随机挑一篇，避开当前页
  function initRandomPost() {
    var nav = document.getElementById('nav')
    var data = document.getElementById('site-posts-json')
    if (!nav || !data || document.getElementById('nav-random')) return

    var posts
    try {
      posts = JSON.parse(data.textContent)
    } catch (error) {
      return
    }
    if (!Array.isArray(posts) || posts.length < 2) return

    // 统一去掉尾部的 index.html / .html / 斜杠，避免同一路径因写法不同而判断失败
    function normalize(link) {
      return String(link)
        .replace(/\/index\.html$/, '')
        .replace(/\.html$/, '')
        .replace(/\/+$/, '')
    }

    var button = document.createElement('button')
    button.type = 'button'
    button.id = 'nav-random'
    button.className = 'site-page'
    button.title = '随机一文'
    button.setAttribute('aria-label', '随机打开一篇文章')
    button.innerHTML =
      '<i class="fas fa-shuffle" aria-hidden="true"></i><span class="nav-random__label">随机一文</span>'
    button.addEventListener('click', function () {
      var here = normalize(window.location.pathname)
      var pool = posts.filter(function (link) {
        return normalize(link) !== here
      })
      if (!pool.length) pool = posts
      var target = pool[Math.floor(Math.random() * pool.length)]
      // 开启 pjax 时走无刷新跳转，与点击文章链接一致
      if (window.pjax && typeof window.pjax.loadUrl === 'function') {
        window.pjax.loadUrl(target)
      } else {
        window.location.href = target
      }
    })

    // 排在主题切换之前（两者都在快捷导航入口之前），保持功能按钮在顶栏最右
    nav.insertBefore(button, nav.querySelector('#nav-theme-toggle, #nav-quick-toggle'))
  }

  /* ---------- 搜索入口 ---------- */

  function openSearch() {
    closeQuickNav()
    // 主题把打开搜索的点击事件绑定在内部的 .search 上，而不是外层容器
    var search = document.getElementById('search-button')
    if (!search) return
    var trigger = search.querySelector('.search') || search
    trigger.click()
  }

  // 主题的搜索入口是不可聚焦的 div，补齐按钮语义、快捷键提示与回车打开
  function initSearchButton() {
    var search = document.getElementById('search-button')
    if (!search || search.dataset.navShortcutBound) return
    search.dataset.navShortcutBound = '1'

    var isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform)
    var hint = isMac ? '⌘ K' : 'Ctrl K'
    search.setAttribute('title', '搜索（' + hint + '）')
    search.setAttribute('aria-label', '搜索')
    search.setAttribute('role', 'button')
    search.setAttribute('tabindex', '0')

    // 宽屏下在搜索入口旁展示快捷键提示
    if (window.matchMedia('(min-width: 1100px)').matches) {
      var kbd = document.createElement('kbd')
      kbd.className = 'search-kbd'
      kbd.setAttribute('aria-hidden', 'true')
      kbd.textContent = hint
      search.appendChild(kbd)
    }
  }

  // Ctrl/⌘ + K、非输入状态下的「/」、聚焦后的 Enter / 空格，都会打开搜索
  function bindSearchShortcut() {
    document.addEventListener('keydown', function (event) {
      if (event.target === document.getElementById('search-button')) {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openSearch()
        }
        return
      }
      if (event.isComposing || event.altKey) return
      var key = event.key.toLowerCase()
      var viaShortcut = (event.ctrlKey || event.metaKey) && !event.shiftKey && key === 'k'
      var viaSlash = key === '/' && !event.ctrlKey && !event.metaKey && !event.shiftKey
      if (!viaShortcut && !(viaSlash && !isEditable(event.target))) return
      event.preventDefault()
      openSearch()
    })
  }

  /* ---------- 阅读进度条 ---------- */

  function updateReadingProgress() {
    var bar = document.getElementById('reading-progress')
    if (!bar) return
    var doc = document.documentElement
    var max = doc.scrollHeight - window.innerHeight
    var progress = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0
    bar.style.transform = 'scaleX(' + progress + ')'
  }

  function bindReadingProgress() {
    var ticking = false
    function schedule() {
      if (ticking) return
      ticking = true
      window.requestAnimationFrame(function () {
        ticking = false
        updateReadingProgress()
      })
    }
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
  }

  // 进度条挂在 body 上（不在 pjax 的替换范围内）：仅文章页显示，离开文章页即移除
  function initReadingProgress() {
    var bar = document.getElementById('reading-progress')
    var isPost = document.getElementById('post') && document.getElementById('article-container')
    if (!isPost) {
      if (bar) bar.remove()
      return
    }
    if (!bar) {
      bar = document.createElement('div')
      bar.id = 'reading-progress'
      bar.setAttribute('aria-hidden', 'true')
      document.body.appendChild(bar)
    }
    updateReadingProgress()
  }

  /* ---------- 菜单入口的键盘可用性 ---------- */

  // 主题的汉堡按钮与顶栏下拉分组都是不可聚焦的 span：补齐按钮语义（#nav 会被 pjax 替换，需重跑）
  function initMenuSemantics() {
    var toggle = document.getElementById('toggle-menu')
    if (toggle && !toggle.dataset.navMenuBound) {
      toggle.dataset.navMenuBound = '1'
      toggle.setAttribute('role', 'button')
      toggle.setAttribute('tabindex', '0')
      toggle.setAttribute('aria-label', '打开菜单')
      toggle.setAttribute('aria-controls', 'sidebar-menus')
    }
    var groups = document.querySelectorAll('#nav .menus_item > .site-page.group')
    for (var i = 0; i < groups.length; i++) {
      var group = groups[i]
      if (group.dataset.navMenuBound) continue
      group.dataset.navMenuBound = '1'
      group.setAttribute('role', 'button')
      group.setAttribute('tabindex', '0')
      group.setAttribute('aria-haspopup', 'true')
      group.setAttribute('aria-expanded', 'false')
    }
  }

  function setGroupOpen(group, open) {
    group.parentNode.classList.toggle('is-open', open)
    group.setAttribute('aria-expanded', open ? 'true' : 'false')
  }

  // 回车 / 空格触发汉堡与分组；桌面顶栏下拉只靠 :hover 展开，这里用 is-open 让键盘也能展开
  function bindMenuKeyboard() {
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' && event.key !== ' ') return
      var toggle = event.target.closest('#toggle-menu')
      if (toggle) {
        event.preventDefault()
        toggle.click()
        return
      }
      var group = event.target.closest('.menus_item > .site-page.group')
      if (!group) return
      event.preventDefault()
      if (!group.closest('#nav')) {
        group.click()
        return
      }
      var open = !group.parentNode.classList.contains('is-open')
      setGroupOpen(group, open)
      if (open) {
        var first = group.parentNode.querySelector('.menus_item_child a')
        if (first) first.focus()
      }
    })

    // 焦点离开整个分组、或点击分组外部后收起下拉
    document.addEventListener('focusout', function (event) {
      var item = event.target.closest('#nav .menus_item')
      if (!item) return
      setTimeout(function () {
        if (item.contains(document.activeElement)) return
        var group = item.querySelector('.site-page.group')
        if (group) setGroupOpen(group, false)
      }, 0)
    })
    document.addEventListener('click', function (event) {
      var group = event.target.closest('#nav .menus_item > .site-page.group')
      if (group) {
        setGroupOpen(group, !group.parentNode.classList.contains('is-open'))
        return
      }
      var opened = document.querySelectorAll('#nav .menus_item.is-open')
      for (var i = 0; i < opened.length; i++) {
        if (!opened[i].contains(event.target)) {
          var label = opened[i].querySelector('.site-page.group')
          if (label) setGroupOpen(label, false)
        }
      }
    })
  }

  // 移动端抽屉：汉堡按钮的展开状态跟随抽屉；关闭方式为向右滑动 / 点遮罩 / Esc。
  // 关闭时把抽屉设为 inert，键盘与读屏不会落到屏幕外的菜单上；遮罩补上按钮语义。
  function initDrawer() {
    var menus = document.getElementById('sidebar-menus')
    if (!menus || menus.dataset.navDrawerBound) return
    menus.dataset.navDrawerBound = '1'

    var mask = document.getElementById('menu-mask')
    if (mask) {
      mask.setAttribute('role', 'button')
      mask.setAttribute('aria-label', '关闭菜单')
    }

    // 注意：观察的是 class 属性，sync 里对 menus 自身的改动必须是「有变化才改」，否则会自己触发自己
    var wasOpen = null
    function sync() {
      var open = menus.classList.contains('open')
      var toggle = document.getElementById('toggle-menu')
      if (toggle) {
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false')
      }
      if (open !== wasOpen) {
        if (open) {
          // 重新打开时清掉上一次滑动留下的偏移
          if (menus.classList.contains('is-dragging')) menus.classList.remove('is-dragging')
          if (menus.style.getPropertyValue('--drag-x')) menus.style.removeProperty('--drag-x')
          if (menus.hasAttribute('inert')) menus.removeAttribute('inert')
        } else {
          menus.setAttribute('inert', '')
        }
        wasOpen = open
      }
    }
    try {
      new MutationObserver(sync).observe(menus, { attributes: true, attributeFilter: ['class'] })
    } catch (error) {}
    sync()
  }

  function closeDrawer() {
    var menus = document.getElementById('sidebar-menus')
    var mask = document.getElementById('menu-mask')
    if (menus && mask && menus.classList.contains('open')) mask.click()
  }

  // 抽屉打开后向右滑动关闭：手势期间抽屉跟手移动、遮罩同步变淡；松手后位移或速度足够就关闭，否则弹回。
  // 位移写入 --drag-x（样式见 custom.css 的 #sidebar-menus），不留内联 transform；抽屉里的纵向滚动不接管。
  // 事件委托在 document 上，只需绑定一次。
  function bindDrawerSwipe() {
    var start = null
    var dragging = false
    var menus = null
    var mask = null

    document.addEventListener(
      'touchstart',
      function (event) {
        if (event.touches.length !== 1) return
        menus = document.getElementById('sidebar-menus')
        mask = document.getElementById('menu-mask')
        if (!menus || !mask || !menus.classList.contains('open')) return
        if (!event.target.closest('#sidebar-menus')) return
        var rect = menus.getBoundingClientRect()
        // 抽屉尚未完全滑入时开始滑动，以当前实际位置为起点
        var offset = Math.min(0, window.innerWidth - rect.width - rect.left)
        start = { x: event.touches[0].clientX, y: event.touches[0].clientY, t: Date.now(), offset: offset, width: rect.width }
        dragging = false
      },
      { passive: true }
    )

    document.addEventListener(
      'touchmove',
      function (event) {
        if (!start || event.touches.length !== 1) return
        var dx = event.touches[0].clientX - start.x
        var dy = event.touches[0].clientY - start.y
        if (!dragging) {
          // 明显是纵向滚动就放弃，交给浏览器
          if (Math.abs(dy) > 12) {
            start = null
            return
          }
          if (Math.abs(dx) < 10 || Math.abs(dx) <= Math.abs(dy)) return
          dragging = true
          menus.classList.add('is-dragging')
          mask.style.transition = 'none'
        }
        event.preventDefault()
        var move = Math.max(0, dx + start.offset)
        menus.style.setProperty('--drag-x', move + 'px')
        mask.style.opacity = String(Math.max(0, 1 - move / start.width))
      },
      { passive: false }
    )

    function finish(event) {
      if (!start) return
      var touch = event.changedTouches && event.changedTouches[0]
      var dx = touch ? Math.max(0, touch.clientX - start.x + start.offset) : 0
      var speed = dx / Math.max(1, Date.now() - start.t)
      var width = start.width
      var opacity = mask.style.opacity
      start = null
      if (!dragging) return
      dragging = false

      if (event.type !== 'touchcancel' && (dx > Math.min(110, width * 0.3) || (dx > 36 && speed > 0.5))) {
        // 走主题自己的关闭流程（同步其内部状态）；遮罩改为从当前透明度淡出，避免先跳回不透明再淡出
        mask.click()
        mask.style.animation = 'menu-fade-out 0.22s ease-out forwards'
        mask.style.setProperty('--mask-from', opacity || '1')
        window.setTimeout(function () {
          if (!menus.classList.contains('open')) {
            menus.classList.remove('is-dragging')
            menus.style.removeProperty('--drag-x')
          }
        }, 320)
      } else {
        menus.classList.remove('is-dragging')
        menus.style.setProperty('--drag-x', '0px')
        mask.style.transition = 'opacity 0.2s ease-out'
        mask.style.opacity = ''
        window.setTimeout(function () {
          if (mask.style.transition) {
            mask.style.transition = ''
            mask.style.opacity = ''
          }
        }, 240)
      }
    }
    document.addEventListener('touchend', finish)
    document.addEventListener('touchcancel', finish)
  }

  /* ---------- 移动端目录（底部抽屉） ---------- */

  var tocMask = null

  // 遮罩挂在 body 上（不在 pjax 的替换范围内），首次展开时创建
  function getTocMask() {
    if (!tocMask || !document.body.contains(tocMask)) {
      tocMask = document.createElement('div')
      tocMask.id = 'toc-mask'
      tocMask.setAttribute('aria-hidden', 'true')
      document.body.appendChild(tocMask)
    }
    return tocMask
  }

  function closeToc() {
    var card = document.getElementById('card-toc')
    if (card) card.classList.remove('open')
    var mask = document.getElementById('toc-mask')
    if (mask) mask.classList.remove('open')
    document.body.classList.remove('toc-open')
  }

  // 目录面板的展开状态以 #card-toc 的 open 类为准（主题点击目录项时会自行移除它），
  // 遮罩、滚动锁定、焦点与按钮语义都在这里同步；#card-toc 在 pjax 的替换范围内，换页后需重新观察。
  function initMobileToc() {
    var card = document.getElementById('card-toc')
    if (!card || card.dataset.navTocBound) return
    card.dataset.navTocBound = '1'

    // 标题栏右侧的关闭按钮：手势与遮罩之外的可见出口（键盘 / 读屏也可用）
    var close = document.createElement('button')
    close.type = 'button'
    close.className = 'toc-close'
    close.setAttribute('aria-label', '关闭目录')
    close.innerHTML = '<i class="fas fa-times" aria-hidden="true"></i>'
    close.addEventListener('click', closeToc)
    var headline = card.querySelector('.item-headline')
    if (headline) headline.appendChild(close)

    function sync() {
      var open = card.classList.contains('open')
      var mask = document.getElementById('toc-mask')
      if (!mask && open) mask = getTocMask()
      if (mask) mask.classList.toggle('open', open)
      document.body.classList.toggle('toc-open', open)
      var button = document.getElementById('mobile-toc-button')
      if (button) {
        button.setAttribute('aria-expanded', open ? 'true' : 'false')
      }
      if (open) {
        // 当前章节滚到列表中间，打开即可见
        var list = card.querySelector('.toc-content')
        var active = card.querySelector('.toc-link.active')
        if (list && active) {
          var top = active.getBoundingClientRect().top - list.getBoundingClientRect().top
          list.scrollTop += top - list.clientHeight / 2 + active.offsetHeight / 2
        }
        if (headline) close.focus({ preventScroll: true })
      } else if (button && document.activeElement === close) {
        button.focus({ preventScroll: true })
      }
    }
    try {
      new MutationObserver(sync).observe(card, { attributes: true, attributeFilter: ['class'] })
    } catch (error) {}
    sync()
  }

  function bindMobileToc() {
    var start = null
    var card = null

    // 捕获阶段截获右下「目录」按钮的点击：主题默认的缩放弹层逻辑不再执行，改为切换 open 类
    document.addEventListener(
      'click',
      function (event) {
        if (!event.target.closest('#mobile-toc-button')) return
        var current = document.getElementById('card-toc')
        if (!current) return
        event.stopPropagation()
        current.classList.toggle('open')
      },
      true
    )

    // 点遮罩关闭；遮罩上不允许页面滚动
    document.addEventListener('click', function (event) {
      if (event.target.id === 'toc-mask') closeToc()
    })
    document.addEventListener(
      'touchmove',
      function (event) {
        if (event.target.id === 'toc-mask') event.preventDefault()
      },
      { passive: false }
    )

    // 在顶部拖动条 / 标题区域下拉关闭
    document.addEventListener(
      'touchstart',
      function (event) {
        card = document.getElementById('card-toc')
        if (!card || !card.classList.contains('open') || event.touches.length !== 1) return
        if (event.target.closest('.toc-close')) return
        if (event.touches[0].clientY - card.getBoundingClientRect().top > 56) return
        start = { y: event.touches[0].clientY, t: Date.now() }
      },
      { passive: true }
    )

    document.addEventListener(
      'touchmove',
      function (event) {
        if (!start || !card || event.touches.length !== 1) return
        var dy = Math.max(0, event.touches[0].clientY - start.y)
        event.preventDefault()
        card.style.transition = 'none'
        card.style.transform = 'translateY(' + dy + 'px)'
      },
      { passive: false }
    )

    function finish(event) {
      if (!start || !card) return
      var touch = event.changedTouches && event.changedTouches[0]
      var dy = touch ? Math.max(0, touch.clientY - start.y) : 0
      var speed = dy / Math.max(1, Date.now() - start.t)
      start = null
      card.style.transition = ''
      card.style.transform = ''
      if (event.type !== 'touchcancel' && (dy > 72 || (dy > 24 && speed > 0.6))) closeToc()
    }
    document.addEventListener('touchend', finish)
    document.addEventListener('touchcancel', finish)
  }
  /* ---------- 代码块横向滚动提示 ---------- */

  // 主题里真正横向滚动的是 figure 里的 table：内容超宽且还没滚到最右时，给 figure 加 is-overflow-x（右缘渐隐）
  function updateCodeOverflowHint(fig) {
    var scroller = fig.querySelector('table') || fig
    var overflow =
      scroller.getClientRects().length > 0 &&
      scroller.scrollWidth - scroller.clientWidth > 2 &&
      scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 4
    if (fig.classList.contains('is-overflow-x') !== overflow) {
      fig.classList.toggle('is-overflow-x', overflow)
    }
  }

  function refreshCodeOverflowHints() {
    var figures = document.querySelectorAll('#article-container figure.highlight')
    for (var i = 0; i < figures.length; i++) updateCodeOverflowHint(figures[i])
  }

  function initCodeOverflowHint() {
    var figures = document.querySelectorAll('#article-container figure.highlight')
    for (var i = 0; i < figures.length; i++) {
      var fig = figures[i]
      if (fig.dataset.navCodeBound) continue
      fig.dataset.navCodeBound = '1'
      var scroller = fig.querySelector('table') || fig
      updateCodeOverflowHint(fig)
      scroller.addEventListener(
        'scroll',
        function (event) {
          updateCodeOverflowHint(event.currentTarget.parentNode)
        },
        { passive: true }
      )
    }
  }

  /* ---------- 其他 ---------- */

  // 列表卡片整卡可点（主题只把封面与标题做成链接）；点在链接 / 按钮上或选中文本时不接管
  function bindCardClick() {
    document.addEventListener('click', function (event) {
      if (event.defaultPrevented || event.button !== 0) return
      var card = event.target.closest('.recent-post-item, .article-sort-item')
      if (!card || event.target.closest('a, button')) return
      var selection = window.getSelection()
      if (selection && selection.toString()) return
      var link = card.querySelector('.article-title[href], .article-sort-item-title[href]')
      if (!link) return
      event.preventDefault()
      if (window.pjax && typeof window.pjax.loadUrl === 'function') {
        window.pjax.loadUrl(link.href)
      } else {
        window.location.href = link.href
      }
    })
  }

  // 相关推荐里去掉已出现在「上一篇 / 下一篇」的文章；去重后为空则整块隐藏
  function dedupeRelated() {
    var list = document.querySelector('.relatedPosts-list')
    if (!list) return
    var seen = {}
    var neighbours = document.querySelectorAll('#pagination.pagination-post a[href]')
    for (var i = 0; i < neighbours.length; i++) {
      seen[neighbours[i].getAttribute('href')] = true
    }
    var items = list.querySelectorAll('a[href]')
    for (var j = 0; j < items.length; j++) {
      if (seen[items[j].getAttribute('href')]) items[j].remove()
    }
    if (!list.querySelector('a[href]')) {
      var box = list.closest('.relatedPosts')
      if (box) box.hidden = true
    }
  }

  // 移动端：页面滚动时右下悬浮按钮淡出，停稳后恢复，减少对正文行尾的遮挡
  function initFloatingButtons() {
    var box = document.getElementById('rightside')
    if (!box || box.dataset.navScrollBound) return
    if (!window.matchMedia('(max-width: 768px)').matches) return
    box.dataset.navScrollBound = '1'

    var timer = null
    window.addEventListener(
      'scroll',
      function () {
        box.classList.add('is-scrolling')
        clearTimeout(timer)
        timer = setTimeout(function () {
          box.classList.remove('is-scrolling')
        }, 450)
      },
      { passive: true }
    )
  }

  // 右下设置面板（齿轮展开的日夜间 / 单双栏按钮）：展开后页面滚动超过阈值、
  // 点击面板外区域或开始换页时自动收起，避免它一直悬在正文上。
  // 全部事件委托，换页后无需重新绑定。
  function bindRightsideAutoHide() {
    var anchorY = null

    function close() {
      anchorY = null
      var group = document.getElementById('rightside-config-hide')
      if (group) group.classList.remove('show')
    }

    document.addEventListener('click', function (event) {
      var box = document.getElementById('rightside')
      if (!box) return
      // 主题在 #rightside 上监听点击并切换展开状态，这里在其后读取最新状态
      if (event.target.closest('#rightside-config')) {
        var group = document.getElementById('rightside-config-hide')
        anchorY = group && group.classList.contains('show') ? window.scrollY : null
        return
      }
      if (!box.contains(event.target)) close()
    })

    window.addEventListener(
      'scroll',
      function () {
        var y = window.scrollY
        if (anchorY !== null && Math.abs(y - anchorY) > 60) close()
        if (quickAnchorY !== null && Math.abs(y - quickAnchorY) > 60) closeQuickNav()
      },
      { passive: true }
    )

    document.addEventListener('pjax:send', close)
  }

  // 列表上方的标签筛选条在移动端默认折叠为三行，点击按钮展开 / 收起（事件委托）
  function bindPillToggle() {
    document.addEventListener('click', function (event) {
      var button = event.target.closest('.tag-pills-toggle')
      if (!button) return
      var pills = document.getElementById(button.getAttribute('aria-controls'))
      if (!pills) return
      var collapsed = pills.classList.toggle('is-collapsed')
      button.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
      button.querySelector('span').textContent = collapsed
        ? button.dataset.expandLabel
        : button.dataset.collapseLabel
    })
  }

  /* ---------- 返回列表时恢复滚动位置 ---------- */

  // 列表页的滚动位置按路径记在 sessionStorage（滚动停稳后写入）；从文章后退回列表时恢复，其它情况仍然回顶。
  // 注意：pjax:send 触发时 location 已经指向新页面，不能在那一刻读取「离开前」的位置，所以改为滚动时持续记录。
  var SCROLL_KEY = 'scroll:tech-blog'
  var isBackNav = false
  var restoreTarget = null
  var currentPath = window.location.pathname
  var scrollSaveTimer = null

  function readScrollMap() {
    try {
      var raw = window.sessionStorage.getItem(SCROLL_KEY)
      var map = raw ? JSON.parse(raw) : {}
      return map && typeof map === 'object' ? map : {}
    } catch (error) {
      return null
    }
  }

  function saveScrollPosition() {
    clearTimeout(scrollSaveTimer)
    scrollSaveTimer = setTimeout(function () {
      var map = readScrollMap()
      if (!map) return
      map[currentPath] = window.scrollY
      try {
        window.sessionStorage.setItem(SCROLL_KEY, JSON.stringify(map))
      } catch (error) {}
    }, 200)
  }

  function initAll() {
    initRandomPost()
    initSearchButton()
    initReadingProgress()
    initFloatingButtons()
    initMenuSemantics()
    initMobileToc()
    initCodeOverflowHint()
    dedupeRelated()
  }

  ready(function () {
    bindQuickNav()
    bindSearchShortcut()
    bindReadingProgress()
    bindPillToggle()
    bindRightsideAutoHide()
    bindMenuKeyboard()
    bindCardClick()
    bindDrawerSwipe()
    bindMobileToc()
    initDrawer()
    // 视口变化后代码块是否超宽可能改变
    window.addEventListener('resize', refreshCodeOverflowHints, { passive: true })
    // 滚动停稳后记下当前页面的位置，供后退回列表时恢复
    window.addEventListener('scroll', saveScrollPosition, { passive: true })
    // 浏览器的前进 / 后退（pjax 会接管这次跳转）
    window.addEventListener('popstate', function () {
      isBackNav = true
    })
    // 用户开始滚动后不再自动对齐位置
    ;['wheel', 'touchstart', 'keydown'].forEach(function (name) {
      window.addEventListener(name, function () { restoreTarget = null }, { passive: true })
    })
    document.addEventListener('pjax:send', function () {
      closeQuickNav()
      closeToc()
      // 主题换页时不会自动收起抽屉，这里补上，避免遮罩跟着进入新页面
      closeDrawer()
      restoreTarget = null
      // 全局平滑滚动会让 pjax 换页后的回顶变成一段动画，换页期间临时关闭
      document.documentElement.style.scrollBehavior = 'auto'
    })
    document.addEventListener('pjax:complete', function () {
      currentPath = window.location.pathname
      // 后退 / 前进到列表页时恢复到离开前的位置；其余情况（含带 #锚点的跳转）保持原有行为
      if (isBackNav && !window.location.hash) {
        var map = readScrollMap()
        var saved = map && map[window.location.pathname]
        if (typeof saved === 'number' && saved > 0) restoreTarget = saved
      }
      isBackNav = false
      // pjax 自己的回顶发生在新页面布局稳定之前，可能留下几像素偏移：布局稳定后再处理一次
      window.setTimeout(function () {
        if (restoreTarget !== null) {
          window.scrollTo(0, restoreTarget)
        } else if (!window.location.hash) {
          window.scrollTo(0, 0)
        }
        document.documentElement.style.scrollBehavior = ''
        // 图片等异步资源可能改变页面高度，稍后再对齐一次
        if (restoreTarget !== null) {
          window.setTimeout(function () {
            if (restoreTarget !== null) window.scrollTo(0, restoreTarget)
          }, 400)
        }
      }, 120)
      initAll()
    })
    initAll()
  })
})()
