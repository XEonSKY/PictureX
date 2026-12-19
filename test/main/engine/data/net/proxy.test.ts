import { afterEach, describe, expect, it } from 'vitest'
import {
    configureNetwork,
    describeProxy,
    redactProxy,
} from '../../../../../src/main/engine/data/net/proxy.ts'

/** 全部模块都开代理的网络设置。 */
const allModules = { models: true, pixiv: true, ai: true, updates: true }

afterEach(() => {
    configureNetwork({
        proxyMode: 'none',
        proxyProtocol: 'http',
        proxyHost: '',
        proxyPort: 10808,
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

    it('describeProxy 返回按三段组合的地址', () => {
        configureNetwork({
            proxyMode: 'global',
            proxyProtocol: 'https',
            proxyHost: '127.0.0.1',
            proxyPort: 10808,
            proxyScope: 'all',
            proxyModules: allModules,
        })
        expect(describeProxy('pixiv')).toBe('https://127.0.0.1:10808')
    })

    it('socks5 协议组合成 socks5:// 地址', () => {
        configureNetwork({
            proxyMode: 'global',
            proxyProtocol: 'socks5',
            proxyHost: '127.0.0.1',
            proxyPort: 1080,
            proxyScope: 'all',
            proxyModules: allModules,
        })
        expect(describeProxy('pixiv')).toBe('socks5://127.0.0.1:1080')
    })
})
