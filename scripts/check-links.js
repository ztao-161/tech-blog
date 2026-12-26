'use strict'

// 站内链接自检：./node_modules/.bin/hexo check-links
// 读取生成结果（内存中的 hexo.route），抽出 HTML 页面里指向站内的链接，与路由表逐一比对，
// 输出没有对应页面的链接。不发网络请求，也不写入 public/。
// 站外链接（http(s)://、mailto: 等）不在检查范围内。

const { decodeURL } = require('hexo-util')

const HTML_PAGE_RE = /\.html?$/i
const HREF_RE = /(?:href|src)="([^"]+)"/g

function streamToString(stream) {
  return new Promise((resolve, reject) => {
    let result = ''
    stream.on('data', (chunk) => {
      result += chunk.toString()
    })
    stream.on('end', () => resolve(result))
    stream.on('error', reject)
  })
}

// 把页面里写的地址换算成路由表里的路径：/categories/cpp/ → categories/cpp/index.html
function toRoutePath(href, root, siteUrl) {
  let link = href.trim()
  if (!link) return ''
  // 站点自身写成了完整地址的情况
  if (siteUrl && link.startsWith(siteUrl)) link = link.slice(siteUrl.length) || '/'
  // 站外地址：带协议的、协议相对的（//cdn…）都不检查
  if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(link)) return ''
  if (!link.startsWith('/')) return ''
  link = link.split('#')[0].split('?')[0]
  try {
    link = decodeURL(link)
  } catch (error) {
    return ''
  }
  const base = root.replace(/\/$/, '')
  if (base && !link.startsWith(`${base}/`) && link !== base) return ''
  // 路由表里的路径不带开头的斜杠（如 tags/java/index.html）
  link = link.slice(base.length).replace(/^\//, '')
  if (link === '' || link === '/') return 'index.html'
  if (link.endsWith('/')) return `${link}index.html`
  if (HTML_PAGE_RE.test(link) || /\.[a-z0-9]+$/i.test(link)) return link
  return `${link}/index.html`
}

hexo.extend.console.register(
  'check-links',
  '检查站内链接是否都有对应页面（不发请求、不写 public/）',
  {},
  async () => {
    await hexo.load()

    const root = String(hexo.config.root || '/')
    const siteUrl = String(hexo.config.url || '').replace(/\/$/, '')
    const routes = hexo.route.list()
    const known = new Set(routes)
    const missing = []

    for (const path of routes) {
      if (!HTML_PAGE_RE.test(path)) continue
      const html = await streamToString(hexo.route.get(path))
      let match
      HREF_RE.lastIndex = 0
      const seenInPage = new Set()
      while ((match = HREF_RE.exec(html))) {
        const target = toRoutePath(match[1], root, siteUrl)
        if (!target || known.has(target) || seenInPage.has(target)) continue
        seenInPage.add(target)
        missing.push({ from: path, href: match[1], target })
      }
    }

    if (!missing.length) {
      hexo.log.info(`check-links: ${routes.length} 个路由，站内链接全部有效`)
      return
    }

    hexo.log.warn(`check-links: 发现 ${missing.length} 处站内链接没有对应页面`)
    for (const item of missing) {
      hexo.log.warn(`  ${item.from}  →  ${item.href}  （找不到 ${item.target}）`)
    }
    process.exitCode = 1
  }
)
