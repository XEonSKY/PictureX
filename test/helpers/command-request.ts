import type { KernelRequest } from '../../src/renderer/contracts'

/**
 * 直接按内核命令契约构造请求信封（测试用，不再经过 HTTP 路径映射）。
 *
 * @param command 领域命令名
 * @param input 可选参数、查询、请求体与请求 ID
 * @returns 内核请求信封
 */
export function commandRequest(
    command: string,
    input: {
        id?: string
        params?: Record<string, string>
        query?: Record<string, string>
        body?: unknown
    } = {},
): KernelRequest {
    return {
        id: input.id ?? 'req-1',
        command,
        params: input.params ?? {},
        query: input.query ?? {},
        body: input.body,
    }
}
