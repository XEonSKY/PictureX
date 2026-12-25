import { describe, expect, it } from 'vitest'
import { validateReleaseVersion } from '../../scripts/check-release-version'

const manifest = { version: '0.3.0', main: 'dist/out/desktop/main/index.js' }

describe('release version gate', () => {
    it.each(['v0.3.0', 'v1.0.0', 'v1.2.3-rc.4', 'v1.2.3-beta.2'])(
        '接受与清单一致的 %s 标签',
        (tag) => {
            const version = tag.slice(1)
            expect(() =>
                validateReleaseVersion(tag, { ...manifest, version }, version),
            ).not.toThrow()
        },
    )

    it('拒绝给正式版标签或清单添加构建号', () => {
        for (const version of ['0.3.0+139', '0.3.0-rc.1', '0.3.1']) {
            expect(() =>
                validateReleaseVersion('v0.3.0', { ...manifest, version }, version),
            ).toThrow()
        }
        expect(() => validateReleaseVersion('v0.3.0+139', manifest, '0.3.0')).toThrow()
        expect(() => validateReleaseVersion('v0.3.0-r2', manifest, '0.3.0')).toThrow()
    })

    it('要求锁文件与清单版本一致', () => {
        expect(() => validateReleaseVersion('v0.3.0', manifest, '0.3.0-rc.3')).toThrow()
    })

    it('压缩前的归档提交仍可由相同标签校验', () => {
        expect(() =>
            validateReleaseVersion(
                'v0.2.0+138',
                { ...manifest, main: 'apps/desktop/dist/main/index.js' },
                '0.2.0',
            ),
        ).not.toThrow()
    })
})
