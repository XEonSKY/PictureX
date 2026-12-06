import { afterEach, describe, expect, it } from 'vitest'
import { configureNetwork, describeProxy, redactProxy } from '../../src/net/proxy.ts'

/** 全部模块都开代理的网络设置。 */
const allModules = { models: true, pixiv: true, ai: true, updates: true }

afterEach(() => {
    configureNetwork({
        proxyMode: 'none',
        proxyUrl: '',
        proxyScope: 'all',
        proxyModules: allModules,
    })
})

describe('代理地址脱敏', () => {
    it('去掉账号密码但保留主机与端口', () => {
        expect(redactProxy('http://user:pass@127.0.0.1:7890')).toBe(
            'http://***:***@127.0.0.1:7890/',
        )
    })

    it('无凭据的地址原样返回', () => {
        expect(redactProxy('http://127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    })

    it('describeProxy 不输出凭据', () => {
        configureNetwork({
            proxyMode: 'global',
            proxyUrl: 'socks5://alice:secret@10.0.0.2:1080',
            proxyScope: 'all',
            proxyModules: allModules,
        })
        const text = describeProxy('pixiv')
        expect(text).not.toContain('alice')
        expect(text).not.toContain('secret')
    })
})
