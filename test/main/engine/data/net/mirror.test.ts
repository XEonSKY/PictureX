import { beforeEach, describe, expect, it } from 'vitest'
import {
    HF_DEFAULT_MIRROR,
    HF_OFFICIAL,
    alternateBase,
    configureMirror,
    huggingFaceUrl,
    probeSource,
} from '../../../../../src/main/engine/data/net/mirror.ts'

beforeEach(() => {
    configureMirror({ hfMirrorMode: 'mirror' })
})

describe('下载源选择', () => {
    it('默认走镜像', () => {
        configureMirror({ hfMirrorMode: 'mirror' })
        expect(huggingFaceUrl('a/b', 'c.json')).toBe(`${HF_DEFAULT_MIRROR}/a/b/resolve/main/c.json`)
        expect(alternateBase()).toBe(HF_OFFICIAL)
    })

    it('选官方时走官方，回落目标变成镜像', () => {
        configureMirror({ hfMirrorMode: 'official' })
        expect(huggingFaceUrl('a/b', 'c.json')).toBe(`${HF_OFFICIAL}/a/b/resolve/main/c.json`)
        expect(alternateBase()).toBe(HF_DEFAULT_MIRROR)
    })

    it('可以显式指定基地址', () => {
        expect(huggingFaceUrl('a/b', 'c.json', HF_OFFICIAL)).toBe(
            `${HF_OFFICIAL}/a/b/resolve/main/c.json`,
        )
    })
})

describe('probeSource', () => {
    it('可达时返回耗时', async () => {
        const fetchImpl = (async () => new Response(null, { status: 200 })) as typeof fetch
        const result = await probeSource(fetchImpl, HF_DEFAULT_MIRROR)
        expect(result.reachable).toBe(true)
        expect(result.reason).toBe('')
    })

    it('HTTP 失败时把状态码写进原因', async () => {
        const fetchImpl = (async () => new Response(null, { status: 403 })) as typeof fetch
        const result = await probeSource(fetchImpl, HF_OFFICIAL)
        expect(result.reachable).toBe(false)
        expect(result.reason).toBe('HTTP 403')
    })

    it('网络异常时给出结构化原因', async () => {
        const fetchImpl = (async () => {
            throw new TypeError('fetch failed', {
                cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), {
                    code: 'ENOTFOUND',
                    hostname: 'hf-mirror.com',
                    syscall: 'getaddrinfo',
                }),
            })
        }) as typeof fetch
        const result = await probeSource(fetchImpl, HF_DEFAULT_MIRROR)
        expect(result.reachable).toBe(false)
        expect(result.reason).toContain('ENOTFOUND')
    })
})
