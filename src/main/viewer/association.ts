import { execFile } from 'node:child_process'
import { fileAssociationExtensions } from '../../renderer/contracts'

/** 文件关联的 ProgID。 */
const progId = 'PictureX.Media'

/** HKCU 下的类注册根路径。 */
const classesRoot = 'HKCU\\Software\\Classes'

/** 与 electron-builder 安装期关联、以及可预览能力保持一致的扩展名列表。 */
const associatedExtensions = fileAssociationExtensions

/**
 * 构造文件关联的注册表命令。
 *
 * 只写当前用户的 `OpenWithProgids`，因此只在「打开方式」里增加一项，
 * 不会抢占系统已有的默认打开程序。纯函数，便于测试。
 *
 * @param enabled 是否启用独立查看器关联
 * @param executable 已带引号的命令前缀，例如 `"C:\\app.exe"`
 * @returns reg 命令参数列表
 */
export function buildAssociationCommands(enabled: boolean, executable: string): string[][] {
    const commands: string[][] = []
    if (!enabled) {
        for (const extension of associatedExtensions) {
            commands.push([
                'delete',
                `${classesRoot}\\.${extension}\\OpenWithProgids`,
                '/v',
                progId,
                '/f',
            ])
        }
        commands.push(['delete', `${classesRoot}\\${progId}`, '/f'])
        return commands
    }

    commands.push([
        'add',
        `${classesRoot}\\${progId}`,
        '/ve',
        '/t',
        'REG_SZ',
        '/d',
        'PictureX Media',
        '/f',
    ])
    commands.push([
        'add',
        `${classesRoot}\\${progId}\\shell\\open\\command`,
        '/ve',
        '/t',
        'REG_SZ',
        '/d',
        `${executable} "%1"`,
        '/f',
    ])
    for (const extension of associatedExtensions) {
        commands.push([
            'add',
            `${classesRoot}\\.${extension}\\OpenWithProgids`,
            '/v',
            progId,
            '/t',
            'REG_NONE',
            '/f',
        ])
    }
    return commands
}

/** 关联命令失败时的日志回调。 */
export type AssociationLogger = (message: string, detail?: unknown) => void

/**
 * 异步执行一条 `reg` 命令。
 *
 * 删除是幂等的：键或值不存在时 `reg` 返回非零，删除类命令忽略错误；写入失败才回调日志。
 *
 * @param args reg 子命令与参数
 * @param log 失败日志回调
 * @returns 完成信号
 */
function runAssociationCommand(args: readonly string[], log?: AssociationLogger): Promise<void> {
    return new Promise((resolve) => {
        execFile('reg', [...args], { windowsHide: true }, (error) => {
            if (!error) {
                resolve()
                return
            }
            if (args[0] !== 'delete') {
                log?.('Viewer file association command failed', { args: args.join(' '), error })
            }
            resolve()
        })
    })
}

/**
 * 应用独立查看器的文件关联。
 *
 * 仅 Windows 支持运行期注册；其它平台沿用安装包自带关联，直接返回。
 * 全部命令并发异步执行，不再逐条 `execFileSync` 阻塞主进程事件循环。
 *
 * @param enabled 是否启用
 * @param log 失败日志回调；省略时静默
 * @returns 全部命令处理完成的信号
 */
export async function applyStandaloneViewerAssociation(
    enabled: boolean,
    log?: AssociationLogger,
): Promise<void> {
    if (process.platform !== 'win32') {
        return
    }
    const executable =
        process.defaultApp && process.argv[1]
            ? `"${process.execPath}" "${process.argv[1]}"`
            : `"${process.execPath}"`
    const commands = buildAssociationCommands(enabled, executable)
    await Promise.all(commands.map((args) => runAssociationCommand(args, log)))
}
