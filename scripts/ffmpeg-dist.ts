/**
 * 准备随包分发的 FFmpeg 9.1 LGPL 共享构建（Windows / Linux x64）。
 *
 * 下载与解包结果缓存在 `dist/cache/ffmpeg`，最终只把运行所需的文件复制到
 * `build/ffmpeg/<平台>-<架构>/`：Windows 为 `bin/ffmpeg.exe` 与其依赖 DLL，
 * Linux 为 `bin/ffmpeg` 与 `lib/` 下的共享库（库名取 ELF SONAME）。
 *
 * 用法：`node scripts/ffmpeg-dist.ts [win32|linux]`，不带参数时按当前平台处理。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
    chmodSync,
    closeSync,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    renameSync,
    rmSync,
    statSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根目录。 */
const repoRoot = resolve(import.meta.dirname, '..')

/** FFmpeg-Builds 的固定发行标签；不得使用会被清理的 latest/autobuild 滚动链接。 */
const releaseTag = 'autobuild-2026-11-30-12-45'

/** 每个平台对应的归档文件、校验和与解包后的根目录名。 */
const archives = {
    win32: {
        asset: 'ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-shared-9.1.zip',
        sha256: '6a8af335105d39a89a4314b03d913e5e2d37a54301ba3c88e9d4a02b04fdced7',
        root: 'ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-shared-9.1',
    },
    linux: {
        asset: 'ffmpeg-n9.1-7-gb19b76de55-linux64-lgpl-shared-9.1.tar.xz',
        sha256: 'aa4a7da5ba80ffa819dd4eed785a40a5b3e28b513d72e48670208ec8f2afbbfc',
        root: 'ffmpeg-n9.1-7-gb19b76de55-linux64-lgpl-shared-9.1',
    },
} as const

/** 支持的随包平台。 */
export type FfmpegDistPlatform = keyof typeof archives

/** 随包目录下的平台子目录名（与运行时解析保持一致）。 */
const platformDirs: Readonly<Record<FfmpegDistPlatform, string>> = {
    win32: 'win32-x64',
    linux: 'linux-x64',
}

/**
 * 计算文件 SHA-256。
 *
 * @param path 文件路径
 * @returns 十六进制小写摘要
 */
function sha256File(path: string): string {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * 执行外部命令，失败时抛出带上下文的错误。
 *
 * @param command 可执行文件
 * @param args 参数
 * @param options 失败描述与允许的退出码
 * @returns 子进程退出码
 */
function run(
    command: string,
    args: readonly string[],
    options: { readonly what: string; readonly allowFailure?: boolean },
): number {
    const result = spawnSync(command, [...args], { stdio: 'inherit' })
    if (result.error) {
        throw new Error(`${options.what}失败：${result.error.message}`)
    }
    if (result.status !== 0 && !options.allowFailure) {
        throw new Error(`${options.what}失败（退出码 ${String(result.status ?? -1)}）`)
    }
    return result.status ?? -1
}

/**
 * 下载固定标签的归档并校验 SHA-256；已缓存且校验通过时直接复用。
 *
 * @param platform 目标平台
 * @returns 归档的本地路径
 */
function fetchArchive(platform: FfmpegDistPlatform): string {
    const spec = archives[platform]
    const cacheDir = join(repoRoot, 'dist', 'cache', 'ffmpeg')
    mkdirSync(cacheDir, { recursive: true })
    const archivePath = join(cacheDir, spec.asset)
    if (existsSync(archivePath) && sha256File(archivePath) === spec.sha256) {
        return archivePath
    }
    const url = `https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/${releaseTag}/${spec.asset}`
    const partialPath = `${archivePath}.part`
    rmSync(partialPath, { force: true })
    console.log(`[ffmpeg] 下载 ${spec.asset}`)
    // curl 原生遵循 HTTPS_PROXY/HTTP_PROXY，便于受限网络下构建。
    run(
        process.platform === 'win32' ? 'curl.exe' : 'curl',
        ['-L', '--fail', '--silent', '--show-error', '--retry', '3', '--output', partialPath, url],
        { what: `下载 ${url}` },
    )
    const digest = sha256File(partialPath)
    if (digest !== spec.sha256) {
        rmSync(partialPath, { force: true })
        throw new Error(`${spec.asset} 校验失败：期望 ${spec.sha256}，实际 ${digest}`)
    }
    renameSync(partialPath, archivePath)
    return archivePath
}

/**
 * 把归档解包到临时目录。
 *
 * @param archivePath 归档路径
 * @param extractDir 解包目录
 * @param platform 目标平台
 * @returns 归档内的根目录
 */
function extractArchive(
    archivePath: string,
    extractDir: string,
    platform: FfmpegDistPlatform,
): string {
    rmSync(extractDir, { recursive: true, force: true })
    mkdirSync(extractDir, { recursive: true })
    if (archivePath.endsWith('.zip')) {
        if (process.platform === 'win32') {
            run('tar.exe', ['-xf', archivePath, '-C', extractDir], { what: '解压 FFmpeg 归档' })
        } else {
            run('unzip', ['-q', archivePath, '-d', extractDir], { what: '解压 FFmpeg 归档' })
        }
    } else if (process.platform === 'win32') {
        // Windows 的 bsdtar 无法在未提权时创建归档里的符号链接；真实 .so 文件仍会解出，
        // 后续按 SONAME 生成所需库名，因此这里忽略符号链接相关的失败。
        run('tar.exe', ['-xf', archivePath, '-C', extractDir], {
            what: '解压 FFmpeg 归档',
            allowFailure: true,
        })
    } else {
        run('tar', ['-xJf', archivePath, '-C', extractDir], { what: '解压 FFmpeg 归档' })
    }
    const spec = archives[platform]
    const root = join(extractDir, spec.root)
    if (!existsSync(join(root, 'bin'))) {
        throw new Error(`FFmpeg 归档内找不到根目录 ${spec.root}`)
    }
    return root
}

/** ELF 动态段信息。 */
interface ElfDynamic {
    /** 依赖的共享库名 */
    readonly needed: readonly string[]
    /** 共享库自身的 SONAME */
    readonly soname: string | null
}

/**
 * 读取 64 位小端 ELF 的动态段（DT_NEEDED / DT_SONAME）。
 *
 * @param path ELF 文件路径
 * @returns 动态段信息
 */
function readElfDynamic(path: string): ElfDynamic {
    const fd = openSync(path, 'r')
    try {
        const readBytes = (position: number, length: number): Buffer => {
            const buffer = Buffer.alloc(length)
            readSync(fd, buffer, 0, length, position)
            return buffer
        }
        const header = readBytes(0, 64)
        if (
            header[0] !== 0x7f ||
            header[1] !== 0x45 ||
            header[2] !== 0x4c ||
            header[3] !== 0x46 ||
            header[4] !== 2 ||
            header[5] !== 1
        ) {
            throw new Error(`${path} 不是 64 位小端 ELF`)
        }
        const shoff = Number(header.readBigUInt64LE(0x28))
        const shentsize = header.readUInt16LE(0x3a)
        const shnum = header.readUInt16LE(0x3c)
        const sections: {
            type: number
            offset: number
            size: number
            link: number
            entsize: number
        }[] = []
        for (let index = 0; index < shnum; index++) {
            const section = readBytes(shoff + index * shentsize, 64)
            sections.push({
                type: section.readUInt32LE(4),
                offset: Number(section.readBigUInt64LE(24)),
                size: Number(section.readBigUInt64LE(32)),
                link: section.readUInt32LE(40),
                entsize: Number(section.readBigUInt64LE(56)),
            })
        }
        const dynamic = sections.find((section) => section.type === 6)
        if (!dynamic) {
            throw new Error(`${path} 缺少动态段`)
        }
        const strings = sections[dynamic.link]
        if (!strings) {
            throw new Error(`${path} 缺少动态字符串表`)
        }
        const dynamicTable = readBytes(dynamic.offset, dynamic.size)
        const stringTable = readBytes(strings.offset, strings.size)
        const readString = (offset: number): string => {
            const end = stringTable.indexOf(0, offset)
            return stringTable.toString('utf8', offset, end === -1 ? undefined : end)
        }
        const entrySize = dynamic.entsize > 0 ? dynamic.entsize : 16
        const needed: string[] = []
        let soname: string | null = null
        for (let offset = 0; offset + entrySize <= dynamicTable.length; offset += entrySize) {
            const tag = dynamicTable.readBigUInt64LE(offset)
            const value = Number(dynamicTable.readBigUInt64LE(offset + 8))
            if (tag === 0n) {
                break
            }
            if (tag === 1n) {
                needed.push(readString(value))
            } else if (tag === 14n) {
                soname = readString(value)
            }
        }
        return { needed, soname }
    } finally {
        closeSync(fd)
    }
}

/**
 * 复制 FFmpeg 许可证文本到随包目录。
 *
 * @param archiveRoot 解包根目录
 * @param binDir 目标 bin 目录
 */
function copyLicense(archiveRoot: string, binDir: string): void {
    const license = join(archiveRoot, 'LICENSE.txt')
    if (!existsSync(license)) {
        throw new Error(`FFmpeg 归档缺少 LICENSE.txt：${license}`)
    }
    copyFileSync(license, join(binDir, 'LICENSE.txt'))
}

/**
 * 组装 Windows 随包目录：ffmpeg.exe、全部依赖 DLL 与许可证。
 *
 * @param archiveRoot 解包根目录
 * @param outputRoot 输出根目录
 */
function assembleWindows(archiveRoot: string, outputRoot: string): void {
    const sourceBin = join(archiveRoot, 'bin')
    const targetBin = join(outputRoot, 'bin')
    mkdirSync(targetBin, { recursive: true })
    const files = readdirSync(sourceBin)
    const dlls = files.filter((name) => name.toLowerCase().endsWith('.dll'))
    if (!files.includes('ffmpeg.exe') || dlls.length === 0) {
        throw new Error(`FFmpeg Windows 归档内容不完整：${sourceBin}`)
    }
    copyFileSync(join(sourceBin, 'ffmpeg.exe'), join(targetBin, 'ffmpeg.exe'))
    for (const dll of dlls) {
        copyFileSync(join(sourceBin, dll), join(targetBin, dll))
    }
    copyLicense(archiveRoot, targetBin)
    // 本地 Windows 构建可直接验证共享库齐全。
    if (process.platform === 'win32') {
        run(join(targetBin, 'ffmpeg.exe'), ['-hide_banner', '-version'], {
            what: '验证随包 ffmpeg.exe',
        })
    }
}

/**
 * 组装 Linux 随包目录：按 SONAME 复制共享库，并核对 ffmpeg 的 DT_NEEDED。
 *
 * @param archiveRoot 解包根目录
 * @param outputRoot 输出根目录
 */
function assembleLinux(archiveRoot: string, outputRoot: string): void {
    const sourceBin = join(archiveRoot, 'bin', 'ffmpeg')
    const sourceLib = join(archiveRoot, 'lib')
    const targetBin = join(outputRoot, 'bin')
    const targetLib = join(outputRoot, 'lib')
    mkdirSync(targetBin, { recursive: true })
    mkdirSync(targetLib, { recursive: true })
    if (!existsSync(sourceBin)) {
        throw new Error(`FFmpeg Linux 归档缺少 bin/ffmpeg：${sourceBin}`)
    }
    copyFileSync(sourceBin, join(targetBin, 'ffmpeg'))
    chmodSync(join(targetBin, 'ffmpeg'), 0o755)
    copyLicense(archiveRoot, targetBin)
    for (const name of readdirSync(sourceLib)) {
        if (!name.includes('.so.')) {
            continue
        }
        const file = join(sourceLib, name)
        const stat = lstatSync(file)
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size < 1024) {
            continue
        }
        const { soname } = readElfDynamic(file)
        if (!soname) {
            throw new Error(`FFmpeg 共享库缺少 SONAME：${name}`)
        }
        copyFileSync(file, join(targetLib, soname))
    }
    const { needed } = readElfDynamic(join(targetBin, 'ffmpeg'))
    const missing = needed
        .filter((name) => name.startsWith('libav') || name.startsWith('libsw'))
        .filter((name) => !existsSync(join(targetLib, name)))
    if (missing.length > 0) {
        throw new Error(`FFmpeg Linux 共享库不完整：${missing.join(', ')}`)
    }
}

/**
 * 确保指定平台的 FFmpeg 随包目录已生成且校验通过。
 *
 * @param platform Node 平台名（`win32` 或 `linux`）
 * @returns 无
 */
export function ensureFfmpegDist(platform: 'win32' | 'linux'): void {
    const archivePath = fetchArchive(platform)
    const extractDir = join(repoRoot, 'dist', 'cache', 'ffmpeg', `extract-${platform}`)
    const outputRoot = join(repoRoot, 'build', 'ffmpeg', platformDirs[platform])
    try {
        const archiveRoot = extractArchive(archivePath, extractDir, platform)
        rmSync(outputRoot, { recursive: true, force: true })
        mkdirSync(outputRoot, { recursive: true })
        if (platform === 'win32') {
            assembleWindows(archiveRoot, outputRoot)
        } else {
            assembleLinux(archiveRoot, outputRoot)
        }
        const binFile = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
        const binary = join(outputRoot, 'bin', binFile)
        if (!existsSync(binary) || statSync(binary).size === 0) {
            throw new Error(`FFmpeg 随包目录不完整：${binary}`)
        }
        console.log(`[ffmpeg] 已准备 ${platform} -> ${outputRoot}`)
    } finally {
        rmSync(extractDir, { recursive: true, force: true })
    }
}

/** 命令行入口：按参数或当前平台准备随包目录。 */
function main(): void {
    const argument = process.argv[2]?.trim()
    const requested =
        argument === undefined || argument === ''
            ? process.platform
            : argument === 'win'
              ? 'win32'
              : argument
    if (requested !== 'win32' && requested !== 'linux') {
        console.error(`不支持的 FFmpeg 随包平台：${String(argument)}（仅支持 win32 / linux）`)
        process.exitCode = 1
        return
    }
    ensureFfmpegDist(requested)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main()
}
