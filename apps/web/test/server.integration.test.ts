import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Web 模式 HTTP 集成测试。
 *
 * 真实启动 apps/web/server.ts（引擎 + HTTP + SSE），验证鉴权、CSRF、安全头、
 * 插件静态资源与未知 API 的行为；数据目录与端口都在测试内临时分配。
 */

const webRoot = resolve(import.meta.dirname, '..')
const testToken = 'integration-token-0123456789'
const port = 19000 + Math.floor(Math.random() * 2000)
let dataDir = ''
let child: ChildProcess | undefined

/**
 * 拼接本机 URL。
 *
 * @param path 请求路径
 * @returns 完整地址
 */
function localURL(path: string): string {
    return 'http://127.0.0.1:' + String(port) + path
}

/**
 * 轮询等待服务可响应。
 *
 * @param deadlineMs 最长等待毫秒
 * @returns 无
 * @throws {Error} 超时未就绪时抛出
 */
async function waitForServer(deadlineMs: number): Promise<void> {
    const startedAt = Date.now()
    while (Date.now() - startedAt < deadlineMs) {
        try {
            await fetch(localURL('/'), { signal: AbortSignal.timeout(1000) })
            return
        } catch {
            await new Promise((resolveWait) => setTimeout(() => resolveWait(null), 150))
        }
    }
    throw new Error('Web 服务未在超时内启动')
}

/**
 * 发送引擎请求。
 *
 * @param headers 额外请求头
 * @param body 请求体
 * @returns 响应
 */
function engineRequest(headers: Record<string, string> = {}, body = '{}'): Promise<Response> {
    return fetch(localURL('/api/engine'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
    })
}

beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-web-'))
    child = spawn('bun server.ts', {
        cwd: webRoot,
        shell: true,
        env: {
            ...process.env,
            PX_WEB_PORT: String(port),
            PX_WEB_HOST: '127.0.0.1',
            PX_DATA_DIR: dataDir,
            PX_WEB_TOKEN: testToken,
        },
        stdio: 'ignore',
    })
    await waitForServer(60_000)
}, 90_000)

afterAll(async () => {
    // shell 启动时 child 是 cmd.exe，必须连子进程树一起结束，否则数据库文件仍被占用。
    if (child?.pid !== undefined) {
        if (process.platform === 'win32') {
            spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        } else {
            child.kill('SIGKILL')
        }
    }
    for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
            if (dataDir !== '') {
                rmSync(dataDir, { recursive: true, force: true })
            }
            break
        } catch {
            await new Promise((resolveWait) => setTimeout(() => resolveWait(null), 200))
        }
    }
})

describe('Web 模式 HTTP 防护', () => {
    it('无令牌拒绝引擎请求', async () => {
        const response = await engineRequest()
        expect(response.status).toBe(401)
    })

    it('带令牌的 JSON 请求可以到达引擎', async () => {
        const envelope = JSON.stringify({
            id: 'it-1',
            method: 'GET',
            path: '/health',
            params: {},
            query: {},
            body: null,
        })
        const response = await engineRequest({ 'x-px-web-token': testToken }, envelope)
        expect(response.status).toBe(200)
        const payload = (await response.json()) as { ok: boolean }
        expect(payload.ok).toBe(true)
    })

    it('拒绝跨源请求', async () => {
        const response = await engineRequest({
            'x-px-web-token': testToken,
            origin: 'http://evil.example',
        })
        expect(response.status).toBe(403)
    })

    it('拒绝非 JSON 内容类型', async () => {
        const response = await fetch(localURL('/api/engine'), {
            method: 'POST',
            headers: { 'content-type': 'text/plain', 'x-px-web-token': testToken },
            body: '{}',
        })
        expect(response.status).toBe(415)
    })

    it('页面响应带安全头并下发令牌 Cookie', async () => {
        const response = await fetch(localURL('/'))
        expect(response.status).toBe(200)
        expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
        expect(response.headers.get('x-content-type-options')).toBe('nosniff')
        expect(response.headers.get('referrer-policy')).toBe('no-referrer')
        expect(response.headers.get('set-cookie')).toContain('px_web_token=')
        // 令牌不能被页面脚本读取：同源插件或被注入的代码拿不到引擎令牌。
        expect(response.headers.get('set-cookie')).toContain('HttpOnly')
    })

    it('浏览器凭 Cookie 即可访问引擎，页面拿不到令牌本身', async () => {
        const envelope = JSON.stringify({
            id: 'it-cookie',
            method: 'GET',
            path: '/health',
            params: {},
            query: {},
            body: null,
        })
        // 只带 Cookie、不带请求头：浏览器路径就是这样工作的。
        const response = await fetch(localURL('/api/engine'), {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie: 'px_web_token=' + testToken },
            body: envelope,
        })
        expect(response.status).toBe(200)
        const payload = (await response.json()) as { ok: boolean }
        expect(payload.ok).toBe(true)

        // 令牌不再通过任何接口回传给页面脚本。
        const session = await fetch(localURL('/api/session'), {
            headers: { cookie: 'px_web_token=' + testToken },
        })
        expect(session.status).toBe(405)
    })

    it('SSE 只接受 Cookie 鉴权，URL 里的令牌无效', async () => {
        const anonymous = await fetch(localURL('/api/events'))
        expect(anonymous.status).toBe(401)
        // 令牌不再允许出现在 URL：避免进浏览器历史、代理日志与 Referer。
        const inUrl = await fetch(localURL('/api/events?token=' + testToken))
        expect(inUrl.status).toBe(401)
        const authorized = await fetch(localURL('/api/events'), {
            headers: { cookie: 'px_web_token=' + testToken },
        })
        expect(authorized.status).toBe(200)
        await authorized.body?.cancel()
    })

    it('未知 API 返回 405 而不是前端页面', async () => {
        const response = await fetch(localURL('/api/nope'), {
            method: 'GET',
            headers: { 'x-px-web-token': testToken },
        })
        expect(response.status).toBe(405)
    })

    it('插件静态资源拒绝目录穿越', async () => {
        const response = await fetch(localURL('/__plugins/..%2F..%2Fweb-token'))
        expect(response.status).toBe(403)
    })

    it('未签名的媒体地址被拒绝', async () => {
        const response = await fetch(localURL('/api/media?url=pxcache%3Aprofile%2Favatar%2Fabc'))
        expect(response.status).toBe(403)
    })

    it('拒绝跨源页面发起的媒体请求', async () => {
        const response = await fetch(localURL('/api/media?url=pxcache%3Aprofile%2Favatar%2Fabc'), {
            headers: { origin: 'http://evil.example' },
        })
        expect(response.status).toBe(403)
    })
})
