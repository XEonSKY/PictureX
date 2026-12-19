/**
 * 自定义协议特权声明。
 *
 * 必须在 app ready 之前调用；pxasset/pxfile 允许跨源取图（编辑器画布读取原图字节）。
 */
import { protocol } from 'electron'

/**
 * 注册 app / pxasset / pxcache / pxfile 四个自定义协议的特权。
 *
 * @returns 无
 */
export function registerPrivilegedSchemes(): void {
    protocol.registerSchemesAsPrivileged([
        {
            scheme: 'app',
            privileges: {
                standard: true,
                secure: true,
                supportFetchAPI: true,
                stream: true,
                codeCache: true,
            },
        },
        {
            // 编辑器的画布需要读取原图字节，pxasset 必须允许跨源取图，否则画布会被污染。
            scheme: 'pxasset',
            privileges: {
                standard: true,
                secure: true,
                supportFetchAPI: true,
                stream: true,
                corsEnabled: true,
            },
        },
        {
            scheme: 'pxcache',
            privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
        },
        {
            // 外部文件同样要能被编辑器画布读取，权限与 pxasset 保持一致。
            scheme: 'pxfile',
            privileges: {
                standard: true,
                secure: true,
                supportFetchAPI: true,
                stream: true,
                corsEnabled: true,
            },
        },
    ])
}
