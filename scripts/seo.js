'use strict'

const { full_url_for } = require('hexo-util')

// 发布相关（不依赖额外插件）：
// 1. 生成 sitemap.xml 与 robots.txt
// 2. 分享卡片配图：og:image / twitter:image / JSON-LD image 指向 SVG 时回退为位图 /img/og-default.png
//    （多数平台的链接抓取器不支持 SVG，而文章封面与头像都是 SVG）
// 站点域名取自 _config.yml 的 url，部署前请改为真实域名。

// 不收录进 sitemap 的独立页面
const SITEMAP_EXCLUDED_PAGES = new Set(['404.html', 'mobile-preview.html'])

const OG_DEFAULT_IMAGE = '/img/og-default.png'

// 与主题输出 og:url 的方式保持一致（hexo-util 的 full_url_for）
function siteUrl(path) {
  const config = { url: String(hexo.config.url || '').replace(/\/+$/, '') }
  return full_url_for.call({ config }, path)
}

function escapeXml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function sitemapEntry(path, date) {
  const modified = date && date.toISOString ? date.toISOString() : ''
  return `  <url>\n    <loc>${escapeXml(siteUrl(path))}</loc>${
    modified ? `\n    <lastmod>${modified}</lastmod>` : ''
  }\n  </url>\n`
}

// 独立页面只收录由 Markdown 渲染的内容页（about / categories / tags / series）：
// hexo server 运行期间改动的 css / js 等静态资源也会进入 pages，不能直接全量输出。
// 404 与本地预览壳不收录。
function isContentPage(page) {
  const path = String(page.path || '').replace(/^\/+/, '')
  return (
    /\.(?:md|markdown)$/i.test(String(page.source || '')) &&
    page.layout !== false &&
    !SITEMAP_EXCLUDED_PAGES.has(path)
  )
}

function buildSitemap(locals) {
  const posts = locals.posts.sort('-date').toArray()
  // 首页与归档页的更新时间跟随最新一篇文章
  const siteDate = posts.length ? posts[0].updated || posts[0].date : null

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n'
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
  xml += sitemapEntry('/', siteDate)
  posts.forEach((post) => {
    xml += sitemapEntry(`/${post.path}`, post.updated || post.date)
  })
  locals.pages
    .toArray()
    .filter(isContentPage)
    .forEach((page) => {
      // about/index.html 这类页面输出为 about/
      const path = `/${String(page.path).replace(/^\/+/, '').replace(/index\.html$/, '')}`
      xml += sitemapEntry(path, page.updated || page.date)
    })
  xml += sitemapEntry(`/${hexo.config.archive_dir || 'archives'}/`, siteDate)
  xml += '</urlset>\n'
  return xml
}

function buildRobots() {
  const lines = [
    'User-agent: *',
    'Allow: /',
    ...[...SITEMAP_EXCLUDED_PAGES].map((path) => `Disallow: /${path}`).sort(),
    '',
    `Sitemap: ${siteUrl('/sitemap.xml')}`,
    ''
  ]
  return lines.join('\n')
}

hexo.extend.generator.register('seo', (locals) => [
  { path: 'sitemap.xml', data: buildSitemap(locals) },
  { path: 'robots.txt', data: buildRobots() }
])

// 分享卡片配图回退：SVG 链接抓取器普遍不支持，统一换成位图默认分享图
// （覆盖 og:image、twitter:image 以及主题输出的 JSON-LD 结构化数据 image）
hexo.extend.filter.register('after_render:html', (data) => {
  if (!data || !/\.svg"/.test(data)) return data
  return data.replace(
    /(<meta (?:property="og:image"|name="twitter:image") content="|"image": ")[^"]*\.svg(")/g,
    (match, lead, tail) => `${lead}${escapeXml(siteUrl(OG_DEFAULT_IMAGE))}${tail}`
  )
})
