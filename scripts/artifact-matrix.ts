import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const rendererRoot = join(repoRoot, 'dist', 'out', 'desktop', 'renderer')

/**
 * 递归统计目录字节数；目录不存在返回 0。
 *
 * @param path 目录路径
 * @returns 字节数
 */
function directoryBytes(path: string): number {
    if (!existsSync(path)) {
        return 0
    }
    let total = 0
    for (const name of readdirSync(path)) {
        const full = join(path, name)
        const info = statSync(full)
        total += info.isDirectory() ? directoryBytes(full) : info.size
    }
    return total
}

/**
 * 统计 HTML 声明的首屏 JS/CSS 资源体积。
 *
 * @param file 入口 HTML 文件名
 * @returns JS/CSS 字节数与引用个数
 */
function htmlSizes(file: string): { js: number; css: number; refs: number } {
    const path = join(rendererRoot, file)
    if (!existsSync(path)) {
        return { js: 0, css: 0, refs: 0 }
    }
    const html = readFileSync(path, 'utf8')
    const refs = new Set(
        [...html.matchAll(/(?:src|href)="\.\/([^"]+\.(?:js|css))"/g)].map(
            (match) => match[1] ?? '',
        ),
    )
    let js = 0
    let css = 0
    for (const ref of refs) {
        const asset = join(rendererRoot, ref)
        if (!existsSync(asset)) continue
        if (ref.endsWith('.js')) js += statSync(asset).size
        else css += statSync(asset).size
    }
    return { js, css, refs: refs.size }
}

const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
    version: string
}
const unpacked = process.env['PX_PACKAGE_DIR']
    ? resolve(repoRoot, process.env['PX_PACKAGE_DIR'])
    : join(repoRoot, 'dist', 'desktop', 'win-unpacked')
const resources = join(unpacked, 'resources')
const rendererAssets = join(rendererRoot, 'assets')
const fontBytes = existsSync(rendererAssets)
    ? readdirSync(rendererAssets)
          .filter((name) => name.endsWith('.woff2'))
          .reduce((total, name) => total + statSync(join(rendererAssets, name)).size, 0)
    : 0
const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    version: manifest.version,
    platform: 'win32',
    renderer: {
        index: htmlSizes('index.html'),
        viewer: htmlSizes('viewer.html'),
    },
    artifact: {
        complete: existsSync(join(resources, 'app.asar')) && existsSync(join(unpacked, 'locales')),
        asarBytes: existsSync(join(resources, 'app.asar'))
            ? statSync(join(resources, 'app.asar')).size
            : 0,
        unpackedBytes: directoryBytes(join(resources, 'app.asar.unpacked')),
        localesBytes: directoryBytes(join(unpacked, 'locales')),
        iconsBytes: directoryBytes(join(resources, 'icons')),
        totalWinUnpackedBytes: directoryBytes(unpacked),
        fontBytes,
    },
}
const output = join(repoRoot, '.agents', 'perf', 'artifact-matrix.json')
mkdirSync(dirname(output), { recursive: true })
writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`)
console.log(JSON.stringify(report, null, 2))
