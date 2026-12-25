import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const captured = vi.hoisted(() => ({
    handler: null as ((request: Request) => Promise<Response>) | null,
}))

// app 协议测试只需捕获 protocol.handle 注册的处理器。
vi.mock('electron', () => ({
    protocol: {
        handle: (_scheme: string, handler: (request: Request) => Promise<Response>) => {
            captured.handler = handler
        },
    },
}))

const { registerAppProtocol } = await import('../../../src/main/protocols/app')

/** 临时目录，逐用例清理。 */
let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('app 协议路径守卫', () => {
    it('渲染根带末尾分隔符时仍能提供入口与静态资源', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-app-protocol-'))
        writeFileSync(join(workDir, 'index.html'), '<!doctype html>')

        registerAppProtocol(`${workDir}${sep}`)
        const handler = captured.handler
        if (handler === null) {
            throw new Error('app 协议处理器未注册')
        }
        const response = await handler(new Request('app://shell/'))

        expect(response.status).toBe(200)
        expect(await response.text()).toBe('<!doctype html>')
        expect(response.headers.get('content-security-policy')).toContain("default-src 'self'")
    })

    it('拒绝编码后的目录穿越路径', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-app-protocol-'))
        const rendererRoot = join(workDir, 'renderer')
        mkdirSync(rendererRoot)
        writeFileSync(join(rendererRoot, 'index.html'), '<!doctype html>')
        writeFileSync(join(workDir, 'secret.txt'), 'secret')

        registerAppProtocol(rendererRoot)
        const handler = captured.handler
        if (handler === null) {
            throw new Error('app 协议处理器未注册')
        }
        const response = await handler(new Request('app://shell/..%2Fsecret.txt'))

        expect(response.status).toBe(403)
    })
})
