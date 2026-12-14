import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PLUGIN_RUNTIME_FILE } from '../src/lib/web-inline-script'

const webRoot = resolve(import.meta.dirname, '..')
const repoRoot = resolve(webRoot, '../..')

/**
 * 读取构建产物里的 import map 目标路径。
 *
 * @returns import map 中所有 import 目标
 */
function importMapTargets(): string[] {
    const html = readFileSync(resolve(webRoot, 'index.html'), 'utf8')
    const match = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html)
    const parsed = JSON.parse(match?.[1] ?? '{}') as { imports?: Record<string, string> }
    return [...new Set(Object.values(parsed.imports ?? {}))]
}

describe('外部插件运行时的构建约定', () => {
    it('import map 目标名固定，不随构建哈希变化', () => {
        for (const target of importMapTargets()) {
            expect(target).toBe(`/assets/${PLUGIN_RUNTIME_FILE}`)
            // 名字里不允许出现哈希占位。
            expect(target).not.toContain('[hash]')
        }
    })

    it('桌面与 Web 的构建配置都把这个文件钉成固定入口名', () => {
        for (const config of [
            resolve(webRoot, 'vite.config.ts'),
            resolve(webRoot, '../desktop/electron.vite.config.ts'),
        ]) {
            const text = readFileSync(config, 'utf8')
            expect(text).toContain("'plugin-sdk-entry'")
            expect(text).toContain("'assets/plugin-sdk-entry.js'")
        }
    })

    it('构建产物存在时，目标文件确实生成', () => {
        const built = resolve(repoRoot, 'dist/out/web/assets', PLUGIN_RUNTIME_FILE)
        if (!existsSync(resolve(repoRoot, 'dist/out/web'))) {
            // 未构建时跳过，只校验配置约定。
            return
        }
        expect(existsSync(built)).toBe(true)
    })
})
