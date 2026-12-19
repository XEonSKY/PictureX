import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    builtInModels,
    getBuiltInManifest,
    mergeModelManifests,
} from '../../../../../src/main/engine/ai/models/catalog.ts'
import { listInstalledModels } from '../../../../../src/main/engine/ai/models/installed.ts'

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('内置模型目录', () => {
    it('无本地清单时列出全部内置模型且均未安装', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-model-catalog-'))
        const list = listInstalledModels(workDir)

        expect(list.items.length).toBe(builtInModels().length)
        expect(list.items.every((item) => item.installed === false)).toBe(true)
        expect(list.items.map((item) => item.kind)).toEqual(
            expect.arrayContaining(['zero-shot', 'generative']),
        )
    })

    it('本地清单按模型 ID 覆盖内置条目', () => {
        const merged = mergeModelManifests(getBuiltInManifest(), {
            version: 2,
            models: [
                {
                    id: 'clip-zero-shot',
                    name: '自定义 CLIP',
                    kind: 'zero-shot',
                    version: '9',
                    device: 'cpu',
                    files: [
                        {
                            id: 'config',
                            filename: 'custom/config.json',
                            size: 1,
                            sha256: '',
                            url: 'https://example.com/config.json',
                        },
                    ],
                },
            ],
        })

        const clip = merged.models.find((model) => model.id === 'clip-zero-shot')
        expect(clip?.name).toBe('自定义 CLIP')
        expect(clip?.files).toHaveLength(1)
        expect(merged.models).toHaveLength(builtInModels().length)
    })
})
