import { describe, expect, it } from 'vitest'
import {
    describeFetchError,
    isNetworkFetchError,
} from '../../../../../src/main/engine/data/net/errors.ts'

describe('describeFetchError', () => {
    it('从 cause 中取出 code、主机与系统调用', () => {
        const cause = Object.assign(new Error('getaddrinfo ENOTFOUND hf-mirror.com'), {
            code: 'ENOTFOUND',
            syscall: 'getaddrinfo',
            hostname: 'hf-mirror.com',
        })
        const error = new TypeError('fetch failed', { cause })
        expect(describeFetchError(error)).toBe('ENOTFOUND hf-mirror.com（getaddrinfo）')
    })

    it('沿嵌套 cause 链取最内层结构化字段', () => {
        const inner = Object.assign(new Error('connect ECONNREFUSED'), {
            code: 'ECONNREFUSED',
            host: '127.0.0.1',
            syscall: 'connect',
        })
        const middle = new Error('socket hang up', { cause: inner })
        const error = new TypeError('fetch failed', { cause: middle })
        expect(describeFetchError(error)).toBe('ECONNREFUSED 127.0.0.1（connect）')
    })

    it('缺少 syscall 时只输出 code 与主机', () => {
        const error = new TypeError('fetch failed', {
            cause: { code: 'CERT_HAS_EXPIRED', hostname: 'huggingface.co' },
        })
        expect(describeFetchError(error)).toBe('CERT_HAS_EXPIRED huggingface.co')
    })

    it('没有 cause 时退回自身 message', () => {
        expect(describeFetchError(new Error('fetch failed'))).toBe('fetch failed')
    })

    it('支持字符串与空值', () => {
        expect(describeFetchError('连接被重置')).toBe('连接被重置')
        expect(describeFetchError(undefined)).toBe('未知网络错误')
        expect(describeFetchError(null)).toBe('未知网络错误')
    })
})

describe('isNetworkFetchError', () => {
    it('识别 fetch failed 与 cause 中的错误码', () => {
        expect(isNetworkFetchError(new Error('fetch failed'))).toBe(true)
        const error = new TypeError('fetch failed', {
            cause: Object.assign(new Error('boom'), { code: 'ETIMEDOUT' }),
        })
        expect(isNetworkFetchError(error)).toBe(true)
    })

    it('HTTP 状态与校验错误不算网络类', () => {
        expect(isNetworkFetchError(new Error('模型下载失败：HTTP 500'))).toBe(false)
        expect(isNetworkFetchError(new Error('模型文件 SHA-256 校验失败'))).toBe(false)
        expect(isNetworkFetchError(undefined)).toBe(false)
    })
})
