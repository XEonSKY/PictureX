import type { Settings } from '../../../../renderer/contracts'
import { describeFetchError } from './errors'

/** HuggingFace 官方地址。 */
export const HF_OFFICIAL = 'https://huggingface.co'

/** 默认国内镜像地址。 */
export const HF_DEFAULT_MIRROR = 'https://hf-mirror.com'

/** 当前下载源模式：只有官方与镜像两档，默认镜像。 */
let mode: Settings['hfMirrorMode'] = 'mirror'

/**
 * 更新下载源模式。
 *
 * 地址不再可配置：镜像固定为 hf-mirror.com，官方固定为 huggingface.co。
 *
 * @param settings 应用设置
 * @returns 无
 */
export function configureMirror(settings: Pick<Settings, 'hfMirrorMode'>): void {
    mode = settings.hfMirrorMode
}

/**
 * 去掉地址末尾的斜杠，避免拼接出双斜杠。
 *
 * @param base 基地址
 * @returns 规范化后的基地址
 */
function normalizeBase(base: string): string {
    return base.trim().replace(/\/+$/, '')
}

/**
 * 读取当前模式实际使用的基地址。
 *
 * @returns 基地址；只有 `official` 用官方，其余一律镜像
 */
export function currentBase(): string {
    return mode === 'official' ? HF_OFFICIAL : HF_DEFAULT_MIRROR
}

/**
 * 读取当前模式之外的另一侧基地址。
 *
 * @returns 官方与镜像中与当前模式相反的那个基地址
 */
export function alternateBase(): string {
    return mode === 'official' ? HF_DEFAULT_MIRROR : HF_OFFICIAL
}

/**
 * 读取镜像基地址（固定值）。
 *
 * @returns 镜像基地址
 */
export function mirrorBase(): string {
    return HF_DEFAULT_MIRROR
}

/** 探测结果。 */
export interface SourceProbe {
    /** 是否可达 */
    readonly reachable: boolean
    /** 耗时毫秒 */
    readonly latencyMs: number
    /** 不可达原因；可达时为空串 */
    readonly reason: string
}

/**
 * 探测某个基地址是否可达。
 *
 * 只关心连通性：任何 HTTP 响应（含 401/403）都算可达，只有网络异常与超时算失败。
 * 这是手动「测试下载源」用的，不做任何自动切换。
 *
 * @param fetchImpl 与下载共用的 fetch 实现
 * @param base 基地址
 * @param timeoutMs 超时毫秒
 * @returns 探测结果
 */
export async function probeSource(
    fetchImpl: typeof fetch,
    base: string,
    timeoutMs = 5000,
): Promise<SourceProbe> {
    const startedAt = Date.now()
    try {
        const response = await fetchImpl(
            huggingFaceUrl('Xenova/clip-vit-base-patch32', 'config.json', base),
            {
                method: 'HEAD',
                signal: AbortSignal.timeout(timeoutMs),
            },
        )
        await response.body?.cancel().catch(() => undefined)
        const latencyMs = Date.now() - startedAt
        return response.ok
            ? { reachable: true, latencyMs, reason: '' }
            : { reachable: false, latencyMs, reason: `HTTP ${String(response.status)}` }
    } catch (error) {
        return {
            reachable: false,
            latencyMs: Date.now() - startedAt,
            reason: describeFetchError(error),
        }
    }
}

/**
 * 计算模型文件下载地址。
 *
 * @param repo Hugging Face 仓库
 * @param path 仓库内路径
 * @param base 可选基地址，省略时按当前模式选择
 * @returns 下载地址
 */
export function huggingFaceUrl(repo: string, path: string, base?: string): string {
    const resolved = base === undefined ? currentBase() : normalizeBase(base)
    return `${resolved}/${repo}/resolve/main/${path}`
}
