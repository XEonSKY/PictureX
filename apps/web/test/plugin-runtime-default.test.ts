import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import Vue from '@picturex/plugin-sdk'
import * as sdk from '@picturex/plugin-sdk'
import { PLUGIN_RUNTIME_FILE } from '../src/lib/web-inline-script'

const repoRoot = resolve(import.meta.dirname, '../../..')
const runtimeEntry = resolve(repoRoot, 'dist/out/web/assets', PLUGIN_RUNTIME_FILE)

describe('插件 SDK 的默认导出', () => {
    it('默认导出就是 Vue 命名空间，`import Vue from …` 不会拿到 undefined', () => {
        expect(Vue).toBeTruthy()
        expect(typeof (Vue as { createApp?: unknown }).createApp).toBe('function')
        expect(typeof (Vue as { defineComponent?: unknown }).defineComponent).toBe('function')
        // 命名导出同时仍然可用。
        expect(typeof sdk.defineRendererPlugin).toBe('function')
        expect(sdk.PxButton).toBeTruthy()
    })

    it('运行时入口产物转发默认导出（构建后校验）', () => {
        if (!existsSync(runtimeEntry)) {
            // 未构建时只校验源码约定。
            return
        }
        const text = readFileSync(runtimeEntry, 'utf8')
        // `export *` 不转发默认导出，入口必须显式转发，否则插件拿不到 Vue。
        expect(/\bas default\b/.test(text)).toBe(true)
    })
})
