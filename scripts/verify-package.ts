import { closeSync, existsSync, openSync, readSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** 仓库根目录。 */
const repoRoot = resolve(import.meta.dirname, '..')

/** 需要检查出包结果的平台目录。 */
const targets = [
    { platform: 'win', dir: join(repoRoot, 'dist', 'desktop', 'win-unpacked') },
    { platform: 'linux', dir: join(repoRoot, 'dist', 'desktop', 'linux-unpacked') },
    {
        platform: 'mac-arm64',
        dir: join(
            repoRoot,
            'dist',
            'desktop',
            'mac-arm64',
            'PictureX.app',
            'Contents',
            'Resources',
        ),
    },
    {
        platform: 'mac',
        dir: join(repoRoot, 'dist', 'desktop', 'mac', 'PictureX.app', 'Contents', 'Resources'),
    },
]

/** asar 头解析结果。 */
interface AsarEntry {
    /** 文件字节数 */
    readonly size: number
    /** 文件路径（相对 asar 根） */
    readonly path: string
}

/**
 * 解析 asar 头部，列出其中的文件与大小。
 *
 * @param path asar 文件路径
 * @returns 文件条目列表
 */
function listAsarFiles(path: string): AsarEntry[] {
    const fd = openSync(path, 'r')
    try {
        const header = Buffer.alloc(16)
        readSync(fd, header, 0, 16, 0)
        const headerSize = header.readUInt32LE(12)
        const json = Buffer.alloc(headerSize)
        readSync(fd, json, 0, headerSize, 16)
        const tree = JSON.parse(json.toString('utf8')) as {
            files?: Record<string, unknown>
        }
        const entries: AsarEntry[] = []
        const walk = (node: Record<string, unknown>, prefix: string): void => {
            for (const [name, child] of Object.entries(node)) {
                const childPath = prefix === '' ? name : `${prefix}/${name}`
                const record = child as { files?: Record<string, unknown>; size?: number }
                if (record.files) {
                    walk(record.files, childPath)
                } else if (typeof record.size === 'number') {
                    entries.push({ size: record.size, path: childPath })
                }
            }
        }
        walk(tree.files ?? {}, '')
        return entries
    } finally {
        closeSync(fd)
    }
}

/** 检查失败项。 */
const problems: string[] = []

/**
 * 记录一项检查结果。
 *
 * @param ok 是否通过
 * @param message 说明
 * @returns 无
 */
function check(ok: boolean, message: string): void {
    if (ok) {
        console.log(`  ✓ ${message}`)
        return
    }
    console.error(`  ✗ ${message}`)
    problems.push(message)
}

/** 至少命中一个就算通过。 */
const requiredModules = ['sharp', 'onnxruntime-node', 'ffmpeg-static']

let inspected = 0

for (const target of targets) {
    const asar = join(target.dir, 'resources', 'app.asar')
    const asarAlt = join(target.dir, 'app.asar')
    const file = existsSync(asar) ? asar : existsSync(asarAlt) ? asarAlt : null
    if (!file) {
        continue
    }
    inspected += 1
    console.log(`\n[${target.platform}] ${file}`)
    const entries = listAsarFiles(file)

    // 打包后 build 目录不在 asar 内，图标必须由 extraResources 复制到 resources，
    // 否则主进程只能回退纯色占位图标。
    const resourcesDir = target.platform.startsWith('mac')
        ? target.dir
        : join(target.dir, 'resources')
    const trayIcon = join(resourcesDir, 'icons', '32x32.png')
    check(
        existsSync(trayIcon),
        `托盘图标 resources/icons/32x32.png 存在（缺失时检查 electron-builder extraResources）`,
    )
    const appPng = join(resourcesDir, 'icon.png')
    const appIco = join(resourcesDir, 'icon.ico')
    check(
        existsSync(appPng) || existsSync(appIco),
        '应用图标 icon.png 或 icon.ico 已复制到 resources 根目录（缺失时检查 electron-builder extraResources）',
    )
    if (target.platform === 'win') {
        check(existsSync(appIco), 'Windows 安装包包含 resources/icon.ico')
    } else {
        check(existsSync(appPng), '安装包包含 resources/icon.png')
    }

    const engine = entries.find((entry) => entry.path.endsWith('dist/out/desktop/main/engine.js'))
    check(
        engine !== undefined && engine.size > 1024,
        `主进程 engine.js 存在且非空（${engine?.size ?? 0} 字节）`,
    )

    const index = entries.find((entry) => entry.path.endsWith('dist/out/desktop/main/index.js'))
    check(
        index !== undefined && index.size > 50_000,
        `主进程 index.js 已打包（${index?.size ?? 0} 字节）`,
    )

    const chunks = entries.filter((entry) => entry.path.includes('dist/out/desktop/main/chunks/'))
    check(chunks.length > 0, `主进程 chunks 目录存在（${chunks.length} 个文件）`)

    const workers = entries.filter((entry) =>
        /dist\/out\/desktop\/main\/.*worker.*\.js$/.test(entry.path),
    )
    check(workers.length > 0, `后台 worker 已打包（${workers.length} 个）`)

    /**
     * 判断某个依赖是否以「已打包」或「已解包」的形式存在。
     *
     * @param name 包名
     * @returns 是否存在
     */
    const hasModule = (name: string): boolean => {
        if (entries.some((entry) => entry.path.includes(`node_modules/${name}/`))) {
            return true
        }
        const unpacked = join(target.dir, 'resources', 'app.asar.unpacked', 'node_modules', name)
        return existsSync(unpacked)
    }
    const found = requiredModules.filter(hasModule)
    check(found.length > 0, `原生依赖已随包分发（命中：${found.join(', ') || '无'}）`)

    const nativeFiles = entries.filter((entry) => entry.path.endsWith('.node'))
    const unpackedRoot = join(target.dir, 'resources', 'app.asar.unpacked')
    check(
        nativeFiles.length > 0 || existsSync(unpackedRoot),
        `原生模块可用（asar 内 ${String(nativeFiles.length)} 个 .node，解包目录 ${
            existsSync(unpackedRoot) ? '存在' : '不存在'
        }）`,
    )

    const renderer = entries.find((entry) => entry.path.includes('dist/out/desktop/renderer/'))
    check(renderer !== undefined, '渲染层产物已打包')
}

if (inspected === 0) {
    console.error('未找到任何打包产物，请先执行 desktop:dist:<platform>。')
    process.exit(1)
}

if (problems.length > 0) {
    console.error(`\n出包自检失败：${String(problems.length)} 项不通过。`)
    process.exit(1)
}

console.log('\n出包自检通过。')
