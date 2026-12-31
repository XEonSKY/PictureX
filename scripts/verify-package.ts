import {
    closeSync,
    existsSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    statSync,
} from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { readLocaleSummary } from './package-locales.ts'

/** 仓库根目录。 */
const repoRoot = resolve(import.meta.dirname, '..')

/** 需要检查出包结果的平台目录。 */
const targets = [
    {
        platform: 'win',
        dir: process.env['PX_PACKAGE_DIR']
            ? resolve(repoRoot, process.env['PX_PACKAGE_DIR'])
            : join(repoRoot, 'dist', 'desktop', 'win-unpacked'),
    },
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
const megabyte = 1024 * 1024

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

/**
 * 统计目录内全部文件字节数。
 *
 * @param dir 目录
 * @returns 字节数；目录不存在时为 0
 */
function directoryBytes(dir: string): number {
    if (!existsSync(dir)) return 0
    let total = 0
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
            total += directoryBytes(path)
        } else if (entry.isFile()) {
            total += statSync(path).size
        }
    }
    return total
}

/** 每项原生依赖必须独立存在。 */
const requiredModules = ['sharp']
/** FFmpeg 共享构建的依赖库名前缀：Windows 为 DLL，Linux 为带 SONAME 的 .so。 */
const ffmpegLibraryPrefixes = [
    'avcodec-',
    'avdevice-',
    'avfilter-',
    'avformat-',
    'avutil-',
    'swresample-',
    'swscale-',
] as const
/** Linux 上 FFmpeg 共享库的文件名前缀。 */
const ffmpegLinuxLibraryPrefixes = [
    'libavcodec.so.',
    'libavdevice.so.',
    'libavfilter.so.',
    'libavformat.so.',
    'libavutil.so.',
    'libswresample.so.',
    'libswscale.so.',
] as const
/** decode-worker 在 unpacked 目录运行时加载的 HEIC 解码依赖。 */
const requiredUnpackedRuntimeModules = [
    'heic-convert',
    'heic-decode',
    'jpeg-js',
    'pngjs',
    'libheif-js',
]

let inspected = 0

for (const target of targets) {
    // asar 位置随平台不同：win/linux 在 resources/app.asar，
    // mac 在 Contents/Resources/app.asar（target.dir 已指向 Resources）。
    const asar = target.platform.startsWith('mac')
        ? join(target.dir, 'app.asar')
        : join(target.dir, 'resources', 'app.asar')
    const file = existsSync(asar) ? asar : null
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

    // 随包二进制位于安装目录根下：Windows 的 bin/ 含 ffmpeg.exe 与依赖 DLL；
    // Linux 为 bin/ffmpeg + lib/ 下的共享库；macOS 未随包分发 FFmpeg。
    if (target.platform === 'win') {
        const ffmpegBinDir = join(target.dir, 'bin')
        const ffmpegExe = join(ffmpegBinDir, 'ffmpeg.exe')
        check(
            existsSync(ffmpegExe) && statSync(ffmpegExe).size > 300_000,
            '安装目录根下 bin/ffmpeg.exe 已随包分发',
        )
        const binFiles = existsSync(ffmpegBinDir) ? readdirSync(ffmpegBinDir) : []
        const missingDlls = ffmpegLibraryPrefixes.filter(
            (prefix) =>
                !binFiles.some(
                    (name) =>
                        name.toLowerCase().startsWith(prefix) &&
                        name.toLowerCase().endsWith('.dll'),
                ),
        )
        check(
            missingDlls.length === 0,
            missingDlls.length === 0
                ? `FFmpeg 依赖 DLL 齐全（${String(binFiles.filter((name) => name.endsWith('.dll')).length)} 个）`
                : `FFmpeg 依赖 DLL 缺失：${missingDlls.join(', ')}`,
        )
        check(existsSync(join(ffmpegBinDir, 'LICENSE.txt')), 'FFmpeg 许可证随 bin 目录分发')
        const thumbnailDir = join(resourcesDir, 'thumbnail')
        const setupExe = join(thumbnailDir, 'picturex-setup.exe')
        check(
            existsSync(setupExe) && statSync(setupExe).size > 20_000,
            '安装助手 resources/thumbnail/picturex-setup.exe 已随包分发',
        )
        const fallbackIcon = join(thumbnailDir, 'fallback.ico')
        const videoIcon = join(thumbnailDir, 'video.ico')
        check(
            existsSync(fallbackIcon) &&
                statSync(fallbackIcon).size > 20_000 &&
                existsSync(videoIcon) &&
                statSync(videoIcon).size > 20_000,
            '静态兜底图标 resources/thumbnail/fallback.ico 与 video.ico 已随包分发',
        )
        check(
            !existsSync(join(thumbnailDir, 'picturex_thumbnail.dll')),
            '资源管理器缩略图交给系统处理器，不再随包分发自研缩略图 DLL',
        )
        check(
            existsSync(join(repoRoot, 'build', 'installer.nsh')),
            'NSIS 自定义安装脚本 build/installer.nsh 存在',
        )
    } else if (target.platform === 'linux') {
        const ffmpegBinary = join(target.dir, 'bin', 'ffmpeg')
        check(
            existsSync(ffmpegBinary) && statSync(ffmpegBinary).size > 100_000,
            '安装目录根下 bin/ffmpeg 已随包分发',
        )
        const ffmpegLibDir = join(target.dir, 'lib')
        const libFiles = existsSync(ffmpegLibDir) ? readdirSync(ffmpegLibDir) : []
        const missingLibs = ffmpegLinuxLibraryPrefixes.filter(
            (prefix) => !libFiles.some((name) => name.startsWith(prefix)),
        )
        check(
            missingLibs.length === 0,
            missingLibs.length === 0
                ? `FFmpeg 共享库齐全（${String(libFiles.length)} 个）`
                : `FFmpeg 共享库缺失：${missingLibs.join(', ')}`,
        )
    }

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

    // worker 从 app.asar.unpacked 加载，裸模块只能命中解包目录里的 node_modules；
    // 主进程桶文件带进来的第三方依赖（如 zod）在 asar 内，worker 启动即退出。
    const unpackedWorkerDir = join(
        resourcesDir,
        'app.asar.unpacked',
        'dist',
        'out',
        'desktop',
        'main',
    )
    const unresolvedWorkerModules = collectUnresolvedWorkerRequires(
        unpackedWorkerDir,
        join(resourcesDir, 'app.asar.unpacked', 'node_modules'),
    )
    check(
        unresolvedWorkerModules.length === 0,
        unresolvedWorkerModules.length === 0
            ? '后台 worker 的第三方依赖均可从 app.asar.unpacked 解析'
            : `后台 worker 依赖未解包：${unresolvedWorkerModules.join(', ')}`,
    )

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
        // 基于按平台分支好的 resourcesDir：mac 的 target.dir 已是 Contents/Resources，不能再拼 resources（BLD-05）。
        const unpacked = join(resourcesDir, 'app.asar.unpacked', 'node_modules', name)
        return existsSync(unpacked)
    }
    const found = requiredModules.filter(hasModule)
    const missing = requiredModules.filter((m) => !hasModule(m))
    check(
        missing.length === 0,
        missing.length === 0
            ? `全部原生依赖已随包分发（${found.join(', ')}）`
            : `原生依赖缺失：${missing.join(', ')}（命中：${found.join(', ') || '无'}）`,
    )

    const nativeFiles = entries.filter((entry) => entry.path.endsWith('.node'))
    const unpackedRoot = join(resourcesDir, 'app.asar.unpacked')
    check(
        nativeFiles.length > 0 || existsSync(unpackedRoot),
        `原生模块可用（asar 内 ${String(nativeFiles.length)} 个 .node，解包目录 ${
            existsSync(unpackedRoot) ? '存在' : '不存在'
        }）`,
    )

    // 5-19：原生依赖逐项断言——解包目录里必须真的有原生二进制，
    // 不只是空壳目录（asar 内的同名副本是 0 字节占位，加载必挂）。
    const unpackedNodeModules = join(unpackedRoot, 'node_modules')
    for (const name of requiredModules) {
        const dir = join(unpackedNodeModules, name)
        // sharp 自身只有 JS，原生二进制随 @img/sharp-<platform> 分发（asarUnpack 已覆盖）。
        const binaryRoot = name === 'sharp' ? join(unpackedNodeModules, '@img') : dir
        const hasBinary = existsSync(binaryRoot) && containsNativeOrBinary(binaryRoot)
        check(
            hasBinary,
            `原生依赖 ${name} 的二进制已解包（app.asar.unpacked/node_modules/${name}）`,
        )
    }

    const missingHeicDependencies = requiredUnpackedRuntimeModules.filter(
        (name) => !existsSync(join(unpackedNodeModules, name)),
    )
    check(
        missingHeicDependencies.length === 0,
        missingHeicDependencies.length === 0
            ? 'HEIC/HEIF 解码依赖均已解包'
            : `HEIC/HEIF 解码依赖未解包：${missingHeicDependencies.join(', ')}`,
    )

    // sharp 在 worker 里从 unpacked 路径动态 import，它自己的运行时依赖也必须在解包目录可解析；
    // npm 提升到根 node_modules 的依赖（如 detect-libc）不会随 node_modules/sharp/** 一起解包。
    const sharpManifestPath = join(unpackedNodeModules, 'sharp', 'package.json')
    if (existsSync(sharpManifestPath)) {
        const sharpManifest = JSON.parse(readFileSync(sharpManifestPath, 'utf8')) as {
            dependencies?: Record<string, string>
        }
        const missingSharpDependencies = Object.keys(sharpManifest.dependencies ?? {}).filter(
            (name) =>
                !existsSync(join(unpackedNodeModules, 'sharp', 'node_modules', name)) &&
                !existsSync(join(unpackedNodeModules, name)),
        )
        check(
            missingSharpDependencies.length === 0,
            missingSharpDependencies.length === 0
                ? 'sharp 的运行时依赖均可从 app.asar.unpacked 解析'
                : `sharp 运行时依赖未解包：${missingSharpDependencies.join(', ')}`,
        )
    }

    // 5-19：external 依赖必须在包内——根 package.json 的直接生产依赖
    // 都要以 asar 内打包或解包二选一的形式存在，缺一个运行时就会 require 失败。
    // 例外：electron-builder 按主进程 require 树裁剪 node_modules，只在渲染层
    // bundle 里使用的纯前端依赖已被 vite 打进 renderer chunk，不算缺失。
    const manifest = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>
    }
    const rendererOnlyDeps = new Set([
        'vue',
        'antdv-next',
        '@antdv-next/icons',
        '@vueuse/core',
        'es-toolkit',
        'gifenc',
        'scroll-into-view-if-needed',
    ])
    const missingExternal = Object.keys(manifest.dependencies ?? {})
        .filter((name) => !rendererOnlyDeps.has(name))
        .filter((name) => !hasModule(name))
    check(
        missingExternal.length === 0,
        missingExternal.length === 0
            ? '全部直接生产依赖已随包分发（asar 或 asar.unpacked）'
            : `生产依赖未随包分发：${missingExternal.join(', ')}`,
    )

    const renderer = entries.find((entry) => entry.path.includes('dist/out/desktop/renderer/'))
    check(renderer !== undefined, '渲染层产物已打包')

    // PK-10：Electron locale 只保留应用支持的语言。Windows/Linux 位于解包目录的 locales，
    // macOS 位于 Resources 下的 *.lproj；目录缺失必须失败，不能静默跳过。
    const isMac = target.platform.startsWith('mac')
    const localeDir = isMac ? resourcesDir : join(target.dir, 'locales')
    // macOS 的 Resources 还包含 app.asar/app.asar.unpacked 等，不能整目录计入 locales；
    // 纯函数只选择 *.lproj，单测覆盖“Resources 根目录”输入。
    const localeSummary = readLocaleSummary(localeDir, isMac)
    if (!existsSync(localeDir)) {
        check(false, `Electron locales 目录缺失（${localeDir}）`)
    } else if (isMac) {
        const localeNames = localeSummary.names
        check(
            localeNames.length > 0 &&
                localeNames.every(
                    (name) =>
                        name === 'zh_CN.lproj' || name === 'en.lproj' || name === 'en_US.lproj',
                ),
            `Electron locales 仅保留中英文（当前 ${String(localeNames.length)} 个 .lproj）`,
        )
    } else {
        const localeNames = localeSummary.names
        check(
            localeNames.length > 0 &&
                localeNames.every((name) => name === 'zh-CN.pak' || name === 'en-US.pak'),
            `Electron locales 仅保留 zh-CN/en-US（当前 ${String(localeNames.length)} 个文件）`,
        )
        check(localeSummary.bytes <= 4 * megabyte, 'Electron locales 体积不超过 4MB')
    }

    // PK-11/14：首屏 JS/CSS 预算 = index.html 实际声明的入口与 modulepreload 资源之和，
    // 避免只统计入口空壳而遗漏被它静态导入的大 chunk。
    let entryJs = 0
    let entryCss = 0
    let entryJsGzip = 0
    let entryCssGzip = 0
    let rendererAssetsReadable = true
    const rendererOutDir = join(repoRoot, 'dist', 'out', 'desktop', 'renderer')
    const rendererHtmlPath = join(rendererOutDir, 'index.html')
    if (existsSync(rendererHtmlPath)) {
        const html = readFileSync(rendererHtmlPath, 'utf8')
        for (const match of html.matchAll(/(?:src|href)="\.\/([^"]+\.(?:js|css))"/g)) {
            const relativeAsset = (match[1] ?? '').replaceAll('\\', '/')
            const packed = entries.find((entry) =>
                entry.path.endsWith(`dist/out/desktop/renderer/${relativeAsset}`),
            )
            if (!packed) continue
            if (relativeAsset.endsWith('.js')) entryJs += packed.size
            else entryCss += packed.size
            // gzip 预算与传输体积对应：直接读构建产物计算，避免把 asar 头偏移混进统计。
            const assetPath = join(rendererOutDir, relativeAsset)
            if (!existsSync(assetPath)) {
                rendererAssetsReadable = false
                continue
            }
            const gzipped = gzipSync(readFileSync(assetPath), { level: 9 }).length
            if (relativeAsset.endsWith('.js')) entryJsGzip += gzipped
            else entryCssGzip += gzipped
        }
    }
    if (entryJs === 0) {
        entryJs = entries
            .filter((entry) =>
                /dist\/out\/desktop\/renderer\/assets\/index-[^/]+\.js$/.test(entry.path),
            )
            .reduce((total, entry) => total + entry.size, 0)
    }
    if (entryCss === 0) {
        entryCss = entries
            .filter((entry) =>
                /dist\/out\/desktop\/renderer\/assets\/index-[^/]+\.css$/.test(entry.path),
            )
            .reduce((total, entry) => total + entry.size, 0)
    }
    check(
        entryJs > 0 && entryJs <= 1024 * 1024,
        `首屏入口 JS ${String(entryJs)} 字节（当前回退预算 ≤ 1024KB；目标 < 800KB）`,
    )
    check(
        entryCss > 0 && entryCss <= 100 * 1024,
        `首屏入口 CSS ${String(entryCss)} 字节（目标/预算 ≤ 100KB）`,
    )
    if (existsSync(rendererHtmlPath)) {
        check(
            rendererAssetsReadable && entryJsGzip > 0 && entryJsGzip <= 300 * 1024,
            `首屏入口 JS gzip ${String(entryJsGzip)} 字节（当前回退预算 ≤ 300KB；目标 < 200KB）`,
        )
        check(
            rendererAssetsReadable && entryCssGzip > 0 && entryCssGzip <= 32 * 1024,
            `首屏入口 CSS gzip ${String(entryCssGzip)} 字节（当前回退预算 ≤ 32KB；目标 ≤ 20KB）`,
        )
    }

    // 包体预算：FFmpeg 与安装助手/静态图标随包后重新收紧，防止回退；更严格目标由平台体积矩阵跟踪。
    const asarBytes = statSync(asar).size
    const unpackedBytes = directoryBytes(join(resourcesDir, 'app.asar.unpacked'))
    const localesBytes = localeSummary.bytes
    const ffmpegBytes =
        target.platform === 'win'
            ? directoryBytes(join(target.dir, 'bin')) +
              directoryBytes(join(resourcesDir, 'thumbnail'))
            : target.platform === 'linux'
              ? directoryBytes(join(target.dir, 'bin')) + directoryBytes(join(target.dir, 'lib'))
              : 0
    const totalBytes =
        asarBytes +
        unpackedBytes +
        localesBytes +
        directoryBytes(join(resourcesDir, 'icons')) +
        ffmpegBytes
    check(
        asarBytes <= 60 * megabyte,
        `app.asar ${(asarBytes / megabyte).toFixed(1)}MB ≤ 60MB（回退护栏）`,
    )
    check(
        unpackedBytes <= 80 * megabyte,
        `app.asar.unpacked ${(unpackedBytes / megabyte).toFixed(1)}MB ≤ 80MB（移除 ffmpeg-static 后收紧）`,
    )
    check(
        ffmpegBytes <= 220 * megabyte,
        `FFmpeg 与安装助手/图标 ${(ffmpegBytes / megabyte).toFixed(1)}MB ≤ 220MB（共享构建护栏）`,
    )
    check(
        totalBytes <= 400 * megabyte,
        `包体合计（含随包 FFmpeg）${(totalBytes / megabyte).toFixed(1)}MB ≤ 400MB（回退护栏）`,
    )
}

/**
 * 递归判断目录里是否存在 .node 原生模块或平台二进制。
 *
 * @param dir 目录
 * @returns 是否包含二进制
 */
function containsNativeOrBinary(dir: string): boolean {
    let entries
    try {
        entries = readdirSync(dir, { withFileTypes: true })
    } catch {
        return false
    }
    for (const entry of entries) {
        const fullPath = join(dir, entry.name)
        if (entry.isDirectory()) {
            if (containsNativeOrBinary(fullPath)) {
                return true
            }
            continue
        }
        // 原生模块可能以 .node 或 .so / .dylib / .dll 分发。
        if (/\.(node|exe|dll|so|dylib)$/i.test(entry.name)) {
            return true
        }
    }
    return false
}

/**
 * 找出解包 worker 脚本里无法从解包目录解析的第三方 `require`。
 *
 * @param workerDir 解包后的 worker 主目录（含 chunks）
 * @param unpackedNodeModules 解包后的 node_modules 目录
 * @returns 缺失的包名列表（去重升序）
 */
function collectUnresolvedWorkerRequires(workerDir: string, unpackedNodeModules: string): string[] {
    const files: string[] = []
    const collect = (dir: string): void => {
        let entries
        try {
            entries = readdirSync(dir, { withFileTypes: true })
        } catch {
            return
        }
        for (const entry of entries) {
            const fullPath = join(dir, entry.name)
            if (entry.isDirectory()) {
                collect(fullPath)
            } else if (entry.name.endsWith('.js')) {
                files.push(fullPath)
            }
        }
    }
    collect(workerDir)
    const missing = new Set<string>()
    for (const file of files) {
        const source = readFileSync(file, 'utf8')
        for (const match of source.matchAll(/require\((["'])([^"']+)\1\)/g)) {
            const specifier = match[2] ?? ''
            if (specifier.startsWith('.') || isBuiltin(specifier)) {
                continue
            }
            const packageName = specifier.startsWith('@')
                ? specifier.split('/').slice(0, 2).join('/')
                : (specifier.split('/')[0] ?? specifier)
            if (!existsSync(join(unpackedNodeModules, packageName))) {
                missing.add(packageName)
            }
        }
    }
    return [...missing].sort()
}

if (inspected === 0) {
    console.error('No package output found; run desktop:dist:<platform> first.')
    process.exit(1)
}

if (problems.length > 0) {
    console.error(`\nPackage verification failed: ${String(problems.length)} items failed.`)
    process.exit(1)
}

console.log('\nPackage verification passed.')
