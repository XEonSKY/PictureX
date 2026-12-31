import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveFfmpegCandidates } from '../../../../../src/main/data/media/ffmpeg.ts'

describe('ffmpeg 候选路径', () => {
    it('按覆盖 → 安装目录 bin → 开发目录 → PATH 排序并去重', () => {
        const candidates = resolveFfmpegCandidates({
            override: 'D:/tools/ffmpeg.exe',
            execDir: 'C:/Program Files/PictureX',
            buildRoot: 'E:/Workspace/PictureX',
            platform: 'win32',
            arch: 'x64',
            pathEntries: ['C:/Tools', '', 'C:/Tools'],
        })
        expect(candidates).toEqual([
            'D:/tools/ffmpeg.exe',
            join('C:/Program Files/PictureX', 'bin', 'ffmpeg.exe'),
            join('E:/Workspace/PictureX', 'build', 'ffmpeg', 'win32-x64', 'bin', 'ffmpeg.exe'),
            join('C:/Tools', 'ffmpeg.exe'),
        ])
    })

    it('Linux 使用无扩展名二进制与平台目录', () => {
        const candidates = resolveFfmpegCandidates({
            override: '',
            execDir: '/opt/PictureX',
            buildRoot: '/repo',
            platform: 'linux',
            arch: 'x64',
            pathEntries: ['/usr/local/bin'],
        })
        expect(candidates).toEqual([
            join('/opt/PictureX', 'bin', 'ffmpeg'),
            join('/repo', 'build', 'ffmpeg', 'linux-x64', 'bin', 'ffmpeg'),
            join('/usr/local/bin', 'ffmpeg'),
        ])
    })
})
