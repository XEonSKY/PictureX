import { readFileSync } from 'node:fs'

/** 发行标签不匹配或其正式版不是纯 SemVer。 */
export class ReleaseVersionError extends Error {}

/**
 * 校验发行标签对应的应用版本；正式版不能用 +内部构建号或预发行后缀。
 *
 * @param tag 发行标签（v 开头）
 * @param manifest package.json 的版本与主程序入口
 * @param lockVersion package-lock.json 的版本
 * @throws 发行标签或版本不符合约定时抛出 ReleaseVersionError
 */
export function validateReleaseVersion(
    tag: string,
    manifest: { version: string; main: string },
    lockVersion: string,
): void {
    const prerelease = /^v(\d+\.\d+\.\d+-(?:alpha|beta|rc)\.(?:0|[1-9]\d*))$/
    if (manifest.main !== 'dist/out/desktop/main/index.js') {
        if (!/^v\d+\.\d+\.\d+\+\d+$/.test(tag)) {
            throw new ReleaseVersionError(`历史归档标签必须保留 +构建号：${tag}`)
        }
        return
    }
    const tagMatch = prerelease.exec(tag)
    const expectedVersion =
        tagMatch?.[1] ??
        (/^v(0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag) ? tag.slice(1) : null)
    if (expectedVersion === null) {
        throw new ReleaseVersionError(`发行标签必须为 vX.Y.Z 或 vX.Y.Z-{alpha|beta|rc}.N：${tag}`)
    }
    if (manifest.version !== expectedVersion) {
        throw new ReleaseVersionError(`package.json 版本 ${manifest.version} 与标签 ${tag} 不一致`)
    }
    if (lockVersion !== expectedVersion) {
        throw new ReleaseVersionError(`package-lock.json 版本 ${lockVersion} 与标签 ${tag} 不一致`)
    }
    if (
        tagMatch === null &&
        !/^(0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(manifest.version)
    ) {
        throw new ReleaseVersionError(`正式版必须使用纯 X.Y.Z：${manifest.version}`)
    }
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/scripts/check-release-version.ts')) {
    try {
        const manifest: { version: string; main: string } = JSON.parse(
            readFileSync('package.json', 'utf8'),
        )
        const lockJson: { version: string } = JSON.parse(readFileSync('package-lock.json', 'utf8'))
        const tag = process.env['PX_RELEASE_TAG'] ?? ''
        validateReleaseVersion(tag, manifest, lockJson.version)
        console.log(`Release version verified: ${tag}`)
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exit(1)
    }
}
