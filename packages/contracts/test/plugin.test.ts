import { describe, expect, it } from 'vitest'
import {
    pluginManifestSchema,
    pluginSettingsFormSchema,
    resolvePluginSettings,
} from '../src/plugin.ts'

describe('插件 manifest', () => {
    it('补齐默认字段', () => {
        const manifest = pluginManifestSchema.parse({
            id: 'hello',
            name: 'Hello',
            version: '1.0.0',
            apiVersion: 1,
        })
        expect(manifest.activation).toEqual({ onStartup: true })
        expect(manifest.permissions).toEqual({ engine: [], renderer: [] })
        expect(manifest.bundled).toBe(false)
    })

    it('拒绝非法标识', () => {
        const result = pluginManifestSchema.safeParse({
            id: 'Hello Plugin',
            name: 'Hello',
            version: '1.0.0',
            apiVersion: 1,
        })
        expect(result.success).toBe(false)
    })

    it('保留权限声明', () => {
        const manifest = pluginManifestSchema.parse({
            id: 'hello',
            name: 'Hello',
            version: '1.0.0',
            apiVersion: 1,
            permissions: {
                engine: ['routes', 'net:fetch:api.example.com'],
                renderer: ['notify'],
            },
        })
        expect(manifest.permissions.engine).toEqual(['routes', 'net:fetch:api.example.com'])
        expect(manifest.permissions.renderer).toEqual(['notify'])
    })
})

describe('插件设置表单', () => {
    /** 一份覆盖四类控件的表单。 */
    const form = {
        title: '示例设置',
        fields: [
            { key: 'enabled', type: 'boolean' as const, title: '启用', default: true },
            {
                key: 'retries',
                type: 'number' as const,
                title: '重试',
                minimum: 0,
                maximum: 5,
                default: 2,
            },
            {
                key: 'mode',
                type: 'select' as const,
                title: '模式',
                options: [
                    { value: 'fast', label: '快' },
                    { value: 'slow', label: '慢' },
                ],
                default: 'fast',
            },
            { key: 'token', type: 'string' as const, title: '令牌', maxLength: 8, secret: true },
        ],
    }

    it('按默认值补全并丢弃未声明的键', () => {
        const result = resolvePluginSettings(form, { enabled: false, extra: '脏数据' })
        expect(result.problems).toEqual([])
        expect(result.values).toEqual({ enabled: false, retries: 2, mode: 'fast' })
    })

    it('拒绝越界数字与非法选项', () => {
        const result = resolvePluginSettings(form, { retries: 99, mode: 'invalid' })
        expect(result.problems).toHaveLength(2)
        expect(result.values.retries).toBeUndefined()
        expect(result.values.mode).toBeUndefined()
    })

    it('校验文本长度与类型', () => {
        expect(resolvePluginSettings(form, { token: '123456789' }).problems).toHaveLength(1)
        expect(resolvePluginSettings(form, { token: 123 }).problems).toHaveLength(1)
        expect(resolvePluginSettings(form, { token: 'abc' }).values.token).toBe('abc')
    })

    it('表单字段最多 64 个', () => {
        const fields = Array.from({ length: 65 }, (_, index) => ({
            key: `key${index}`,
            type: 'string' as const,
            title: `字段${index}`,
        }))
        expect(pluginSettingsFormSchema.safeParse({ fields }).success).toBe(false)
    })
})
