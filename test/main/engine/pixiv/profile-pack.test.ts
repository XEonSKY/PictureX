import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import {
    PROFILE_AVATAR_SIZE,
    PROFILE_COVER_MAX_SIZE,
    encodeProfileImage,
    enforceProfileQuota,
    flushProfileIndex,
    probeProfileImage,
    profileImageDir,
    profilePackStats,
    profilePackPath,
    putProfileImage,
    readProfileImage,
    removeProfileImages,
} from '../../../../src/main/engine/pixiv/profile-pack.ts'

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 读取某个种类的索引条目。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @returns 索引条目表
 */
function readIndexItems(profileDir: string, kind: 'avatar' | 'cover'): Record<string, unknown> {
    const db = new DatabaseSync(join(profileDir, 'profile-index.db'))
    try {
        const row = db.prepare('SELECT value FROM profile_index WHERE kind = ?').get(kind) as
            { value: string } | undefined
        return row === undefined
            ? {}
            : (JSON.parse(row.value) as { items: Record<string, unknown> }).items
    } finally {
        db.close()
    }
}

/**
 * 创建临时数据目录。
 *
 * @returns 数据目录
 */
function createDataDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-profile-pack-'))
    return workDir
}

/**
 * 生成一张真实 PNG。
 *
 * @param width 宽
 * @param height 高
 * @returns PNG 字节
 */
async function png(width: number, height: number): Promise<Buffer> {
    return sharp({
        create: {
            width,
            height,
            channels: 3,
            background: { r: 20, g: 120, b: 200 },
        },
    })
        .png()
        .toBuffer()
}

/**
 * 编码并写入一张资料图片。
 *
 * @param profileDir 资料目录
 * @param kind 种类
 * @param key 缓存键
 * @param now 抓取/访问时间
 * @param size 输入边长
 * @returns 编码结果
 */
async function put(
    profileDir: string,
    kind: 'avatar' | 'cover',
    key: string,
    now: number,
    size = 320,
): Promise<{ data: Buffer; width: number; height: number }> {
    const encoded = await encodeProfileImage(kind, await png(size, size))
    await putProfileImage({
        profileDir,
        kind,
        key,
        data: encoded.data,
        width: encoded.width,
        height: encoded.height,
        fetchedAt: now,
        lastAccess: now,
    })
    return encoded
}

describe('资料图片 pack：追加与 CRC', () => {
    it('追加两张后都能按索引读回，索引记录尺寸/字节/时间', async () => {
        const dataDir = createDataDir()
        const profileDir = profileImageDir(dataDir)
        const first = await put(profileDir, 'avatar', 'a1', 1000)
        const second = await put(profileDir, 'avatar', 'a2', 2000)

        expect((await readProfileImage(profileDir, 'avatar', 'a1'))?.equals(first.data)).toBe(true)
        expect((await readProfileImage(profileDir, 'avatar', 'a2'))?.equals(second.data)).toBe(true)
        const item = probeProfileImage(profileDir, 'avatar', 'a1')
        expect(item).toMatchObject({ width: 128, height: 128, fetchedAt: 1000, lastAccess: 1000 })
        expect(item?.bytes).toBe(first.data.length)
        const stats = profilePackStats(profileDir, 'avatar')
        expect(stats.entries).toBe(2)
        expect(stats.bytes).toBe(first.data.length + second.data.length)
        // 索引在每次写入后立即落盘（SQLite），桌面主进程的 pxcache 才能马上读到。
        const index = readIndexItems(profileDir, 'avatar')
        expect(Object.keys(index).sort()).toEqual(['a1', 'a2'])
    })

    it('CRC 损坏时读取返回 null，由调用方回退远程', async () => {
        const dataDir = createDataDir()
        const profileDir = profileImageDir(dataDir)
        await put(profileDir, 'cover', 'c1', 1000)
        await put(profileDir, 'cover', 'c2', 2000)
        const item = probeProfileImage(profileDir, 'cover', 'c1')
        expect(item).not.toBeNull()
        const packPath = profilePackPath(profileDir, 'cover')
        const bytes = readFileSync(packPath)
        const offset = item?.offset ?? 0
        bytes[offset] = (bytes[offset] ?? 0) ^ 0xff
        writeFileSync(packPath, bytes)

        expect(await readProfileImage(profileDir, 'cover', 'c1')).toBeNull()
        // 另一条未损坏的条目仍可读。
        expect(await readProfileImage(profileDir, 'cover', 'c2')).not.toBeNull()
    })
})

describe('资料图片 pack：LRU 重写与删除', () => {
    it('按 lastAccess 淘汰最旧条目并重写 pack，保留条目仍可读', async () => {
        const dataDir = createDataDir()
        const profileDir = profileImageDir(dataDir)
        const first = await put(profileDir, 'cover', 'old', 1000)
        const second = await put(profileDir, 'cover', 'mid', 2000)
        const third = await put(profileDir, 'cover', 'new', 3000)
        const quota = second.data.length + third.data.length
        const removed = await enforceProfileQuota(profileDir, 'cover', quota)
        // 低水位滞后淘汰：至少淘汰最旧条目，并把占用压到配额线以下。
        expect(removed).toBeGreaterThanOrEqual(1)
        expect(await readProfileImage(profileDir, 'cover', 'old')).toBeNull()
        expect((await readProfileImage(profileDir, 'cover', 'new'))?.equals(third.data)).toBe(true)
        expect(profilePackStats(profileDir, 'cover').bytes).toBeLessThanOrEqual(quota)
        // 重写后的偏移仍能通过 CRC 校验。
        expect(probeProfileImage(profileDir, 'cover', 'new')).not.toBeNull()
        expect(first.data.length).toBeGreaterThan(0)
    })

    it('按缓存键删除单条，不影响其它条目', async () => {
        const dataDir = createDataDir()
        const profileDir = profileImageDir(dataDir)
        const first = await put(profileDir, 'avatar', 'k1', 1000)
        const second = await put(profileDir, 'avatar', 'k2', 2000)
        expect(await removeProfileImages(profileDir, 'avatar', ['k1'])).toBe(1)
        expect(await readProfileImage(profileDir, 'avatar', 'k1')).toBeNull()
        expect((await readProfileImage(profileDir, 'avatar', 'k2'))?.equals(second.data)).toBe(true)
        expect(first.data.length).toBeGreaterThan(0)
    })
})

describe('资料图片 pack：并发写入', () => {
    it('多张并发写入合并索引，所有条目都可读', async () => {
        const dataDir = createDataDir()
        const profileDir = profileImageDir(dataDir)
        const keys = Array.from({ length: 8 }, (_item, index) => `c${String(index)}`)
        await Promise.all(
            keys.map(async (key, index) => {
                await put(profileDir, 'avatar', key, 1000 + index, 200 + index * 10)
            }),
        )
        flushProfileIndex(profileDir, 'avatar')
        expect(profilePackStats(profileDir, 'avatar').entries).toBe(8)
        for (const key of keys) {
            expect(await readProfileImage(profileDir, 'avatar', key)).not.toBeNull()
        }
        const index = readIndexItems(profileDir, 'avatar')
        expect(Object.keys(index)).toHaveLength(8)
    })
})

describe('资料图片 pack：跨进程索引', () => {
    it('另一个进程补写索引后，本进程能读到新条目', async () => {
        const dataDir = createDataDir()
        const profileDir = profileImageDir(dataDir)
        const first = await put(profileDir, 'avatar', 'a1', 1000)
        // 先读一次，让本进程缓存住旧索引。
        expect((await readProfileImage(profileDir, 'avatar', 'a1'))?.equals(first.data)).toBe(true)

        // 模拟引擎进程追加一条：直接改索引库，绕过本进程的索引快照。
        const db = new DatabaseSync(join(profileDir, 'profile-index.db'))
        try {
            const row = db
                .prepare('SELECT value FROM profile_index WHERE kind = ?')
                .get('avatar') as {
                value: string
            }
            const parsed = JSON.parse(row.value) as {
                version: number
                items: Record<string, unknown>
            }
            parsed.items['a2'] = parsed.items['a1']
            db.prepare('UPDATE profile_index SET value = ?, updated_at = ? WHERE kind = ?').run(
                JSON.stringify(parsed),
                Date.now(),
                'avatar',
            )
        } finally {
            db.close()
        }

        expect(probeProfileImage(profileDir, 'avatar', 'a2')).not.toBeNull()
        expect((await readProfileImage(profileDir, 'avatar', 'a2'))?.equals(first.data)).toBe(true)
    })
})

describe('头像/封面编码尺寸', () => {
    it('头像 1:1 居中裁剪为 128×128 WebP', async () => {
        const encoded = await encodeProfileImage('avatar', await png(640, 320))
        expect(encoded.width).toBe(PROFILE_AVATAR_SIZE)
        expect(encoded.height).toBe(PROFILE_AVATAR_SIZE)
        const metadata = await sharp(encoded.data).metadata()
        expect(metadata.format).toBe('webp')
    })

    it('封面保持比例缩到最大边 512 且不放大', async () => {
        const large = await encodeProfileImage('cover', await png(900, 300))
        expect(large.width).toBe(PROFILE_COVER_MAX_SIZE)
        expect(large.height).toBe(171)
        const small = await encodeProfileImage('cover', await png(100, 80))
        expect(small.width).toBe(100)
        expect(small.height).toBe(80)
        expect((await sharp(small.data).metadata()).format).toBe('webp')
    })
})
