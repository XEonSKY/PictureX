import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 扫描文案引用时需要跳过的文件名。 */
const localeFileNames = new Set(['locale-messages.zh-CN.ts', 'locale-messages.en-US.ts'])

/**
 * 判断文案键是否在源码、测试或脚本中被引用。
 *
 * 静态字面量直接命中；动态拼接（模板字符串或字符串加法）收集前缀并按前缀匹配，
 * 避免把 `tasks.type.${type}`、`settings.keybindings.key.${key}` 一类合法键误判为未使用。
 *
 * @param repoRoot 仓库根目录
 * @param keys 待检查的文案键
 * @returns 未在非文案文件中出现的键
 */
export function findUnusedLocaleKeys(repoRoot: string, keys: readonly string[]): string[] {
    const files: string[] = []
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (
                entry.name === 'node_modules' ||
                entry.name === 'dist' ||
                entry.name === '.agents'
            ) {
                continue
            }
            const full = join(dir, entry.name)
            if (entry.isDirectory()) {
                walk(full)
            } else if (/\.(ts|vue|json|md)$/.test(entry.name) && !localeFileNames.has(entry.name)) {
                files.push(full)
            }
        }
    }
    for (const root of ['src', 'test', 'scripts']) {
        walk(join(repoRoot, root))
    }
    const text = files.map((file) => readFileSync(file, 'utf8')).join('\n')
    const dynamicPrefixes = new Set<string>()
    for (const match of text.matchAll(/`([A-Za-z][\w.-]*\.)\$\{/g)) {
        dynamicPrefixes.add(match[1] ?? '')
    }
    for (const match of text.matchAll(/['"]([A-Za-z][\w.-]*\.)['"]\s*\+/g)) {
        dynamicPrefixes.add(match[1] ?? '')
    }
    return keys.filter((key) => {
        if (text.includes(`'${key}'`) || text.includes(`"${key}"`) || text.includes(`\`${key}\``)) {
            return false
        }
        for (const prefix of dynamicPrefixes) {
            if (prefix.length > 0 && key.startsWith(prefix)) {
                return false
            }
        }
        return true
    })
}
