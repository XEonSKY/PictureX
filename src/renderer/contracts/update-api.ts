/** 更新通道：正式版 latest，预发行版 pre。 */
type UpdateChannel = 'latest' | 'pre'

/** 更新阶段。 */
export type UpdatePhase =
    | 'idle'
    | 'checking'
    | 'downloading'
    | 'verifying'
    | 'ready'
    | 'up-to-date'
    | 'error'
    | 'unsupported'

/** 安装被拒绝的原因：校验中、校验失败或其他未就绪状态。 */
type UpdateInstallBlock = 'verifying' | 'failed' | 'not-ready'

/** 安装尝试结果。 */
export interface UpdateInstallResult {
    /** 是否已触发退出并安装 */
    readonly started: boolean
    /** 未触发时的原因；成功时为 null */
    readonly block: UpdateInstallBlock | null
}

/** 渲染层展示的更新状态。 */
export interface UpdateStatus {
    /** 当前阶段。 */
    phase: UpdatePhase
    /** 当前应用版本。 */
    currentVersion: string
    /** 更新通道。 */
    channel: UpdateChannel
    /** 当前环境是否支持检查更新（仅安装版）。 */
    supported: boolean
    /** 检查到或下载中的版本。 */
    version: string | null
    /** 下载进度 0–100，未知为 null。 */
    percent: number | null
    /** 最近一次检查时间，ISO 字符串。 */
    checkedAt: string | null
    /** 最近一次错误信息。 */
    error: string | null
    /** 官方 Release 安装包的下载地址；没有可用地址时为 null。 */
    releaseUrl: string | null
    /** 安装包字节数（来自更新元数据或本地校验）；未知为 null。 */
    packageSize: number | null
    /** 安装包 SHA-512（Base64，与 latest.yml 同编码）；校验完成后为本地实测值。 */
    packageSha512: string | null
    /** 安装包是否已通过发布者签名校验；未签名发行版恒为 false。 */
    signatureVerified: boolean
}

/** preload 暴露的更新 API。 */
export interface PictureXUpdateApi {
    /** 读取当前更新状态。 */
    getStatus(): Promise<UpdateStatus>
    /** 主动检查更新，返回检查后的状态。 */
    check(): Promise<UpdateStatus>
    /** 安装已下载的更新；未就绪时 started=false 并附原因。 */
    install(): Promise<UpdateInstallResult>
    /**
     * 订阅更新状态变化。
     * @param listener 状态变化回调
     * @returns 取消订阅函数
     */
    onStatus(listener: (status: UpdateStatus) => void): () => void
}
