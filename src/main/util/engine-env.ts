/** 主进程传给引擎 utilityProcess 的环境变量构造。 */
export interface EngineEnvOverrides {
    /** 引擎数据目录 */
    PX_DATA_DIR: string
    /** 配置目录 */
    PX_CONFIG_DIR: string
    /** 应用版本，与 application 版本一致 */
    PX_APP_VERSION: string
    /** 媒体 URL 签名密钥 */
    PX_MEDIA_SECRET: string
    /** 打包版标记 production，关闭逐条响应契约校验 */
    NODE_ENV?: string
    /** Pixiv 凭据加密密钥；缺省不下发 */
    PX_CREDENTIAL_KEY?: string
}

/**
 * 构造引擎子进程环境。
 *
 * 关键防御：显式剔除 `ELECTRON_RUN_AS_NODE`。该标记会让 Electron 子进程退化为纯 Node，
 * 若从父进程环境继承下来，引擎侧读取 `app` 相关能力或后续复用同一份 env 再 fork 窗口时会出现
 * 行为异常；fork 引擎只应继承业务相关环境变量。
 *
 * @param base 父进程环境（`process.env`）
 * @param overrides 引擎专用变量；值为 `undefined` 的键不会写入
 * @returns 干净的引擎环境（值为字符串的扁平对象）
 */
export function buildEngineEnv(
    base: NodeJS.ProcessEnv,
    overrides: EngineEnvOverrides,
): Record<string, string> {
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(base)) {
        if (key === 'ELECTRON_RUN_AS_NODE' || value === undefined) {
            continue
        }
        env[key] = value
    }
    for (const [key, value] of Object.entries(overrides)) {
        if (value !== undefined) {
            env[key] = value
        }
    }
    return env
}
