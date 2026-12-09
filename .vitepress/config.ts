import { defineConfig } from 'vitepress'

const base = process.env.DOCS_BASE ?? '/'

export default defineConfig({
    title: 'PictureX',
    description: '本地优先的 AI 相册',
    lang: 'zh-CN',
    base,
    srcDir: 'docs',
    cacheDir: '.dev/vitepress/cache',
    outDir: 'dist/out/docs',
    cleanUrls: true,
    lastUpdated: true,
    head: [['link', { rel: 'icon', type: 'image/svg+xml', href: '/logo-small.svg' }]],
    themeConfig: {
        logo: '/logo-small.svg',
        nav: [
            { text: '指南', link: '/guide/' },
            { text: '常见问题', link: '/guide/faq' },
        ],
        sidebar: {
            '/guide/': [
                {
                    text: '开始',
                    items: [
                        { text: '快速开始', link: '/guide/' },
                        { text: '浏览、搜索与整理', link: '/guide/library' },
                        { text: '查看、播放与编辑', link: '/guide/viewer' },
                    ],
                },
                {
                    text: '进阶',
                    items: [
                        { text: 'Pixiv', link: '/guide/pixiv' },
                        { text: '应用外壳与基础组件', link: '/guide/app-shell' },
                        { text: '插件开发', link: '/guide/plugins' },
                        { text: 'Web 模式', link: '/guide/web' },
                        { text: '设置与数据', link: '/guide/settings' },
                    ],
                },
                {
                    text: '帮助',
                    items: [
                        { text: '快捷键', link: '/guide/shortcuts' },
                        { text: '常见问题', link: '/guide/faq' },
                    ],
                },
            ],
        },
        outline: {
            level: [2, 3],
            label: '本页目录',
        },
        docFooter: {
            prev: '上一页',
            next: '下一页',
        },
        search: {
            provider: 'local',
        },
        footer: {
            message: '照片保存在你自己的硬盘里',
            copyright: 'PictureX',
        },
    },
})
