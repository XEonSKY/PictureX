import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { resolveInsideRoot } from '../../../src/main/util/path-guard.ts'

let root = ''
let outside = ''

beforeAll(async () => {
    // Windows CI 的临时目录可能带 8.3 短名，先取真实路径再比较。
    root = await realpath(await mkdtemp(join(tmpdir(), 'px-path-guard-')))
    outside = await realpath(await mkdtemp(join(tmpdir(), 'px-path-outside-')))
    await mkdir(join(root, 'media'))
    await writeFile(join(root, 'media', 'a.jpg'), 'a')
    await writeFile(join(outside, 'b.jpg'), 'b')
})

afterAll(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
})

describe('resolveInsideRoot', () => {
    it('返回根目录内文件的真实路径', async () => {
        const result = await resolveInsideRoot(root, join(root, 'media', 'a.jpg'))
        expect(result).toBe(resolve(root, 'media', 'a.jpg'))
    })

    it('拒绝根目录之外的路径', async () => {
        expect(await resolveInsideRoot(root, join(outside, 'b.jpg'))).toBeNull()
    })

    it('拒绝不存在的目标', async () => {
        expect(await resolveInsideRoot(root, join(root, 'missing.jpg'))).toBeNull()
    })
})
