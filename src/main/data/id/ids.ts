import { randomBytes } from 'node:crypto'

/** 相册 ID 正则。 */
const albumPattern = /^[0-9a-f]{12}$/

/** 本机 ID 正则。 */
const machinePattern = /^[0-9a-f]{8}$/

/** 全局资产 ID 正则。 */
const assetPattern = /^[0-9a-f]{8}-[0-9a-f]{12}-[0-9a-f]{8}$/

/**
 * 生成 12 位相册 ID。
 * @returns 相册 ID
 */
/**
 * 公开接口。
 * @public
 */
export function generateAlbumId(): string {
    return randomBytes(6).toString('hex')
}

/**
 * 生成 8 位本机 ID。
 * @returns 本机 ID
 */
export function generateMachineId(): string {
    return randomBytes(4).toString('hex')
}

/**
 * 把序号格式化为 8 位十六进制。
 * @param seq 序号，范围 1–4294967295
 * @returns 8 位小写十六进制
 * @throws {RangeError} 序号超出范围时抛出
 */
export function formatSeq(seq: number): string {
    if (!Number.isInteger(seq) || seq < 1 || seq > 0xffffffff) {
        throw new RangeError('序号超出范围')
    }
    return seq.toString(16).padStart(8, '0')
}

/**
 * 拼装全局资产 ID。
 * @param machineId 本机 ID
 * @param albumId 相册 ID
 * @param seq 序号
 * @returns 全局资产 ID
 * @throws {TypeError} 任一 ID 格式不合法时抛出
 */
/**
 * 公开接口。
 * @public
 */
export function createAssetId(machineId: string, albumId: string, seq: number): string {
    if (!isMachineId(machineId) || !isAlbumId(albumId)) {
        throw new TypeError('ID 格式不合法')
    }
    return `${machineId}-${albumId}-${formatSeq(seq)}`
}

/**
 * 解析全局资产 ID。
 * @param value 全局资产 ID
 * @returns 三段 ID；格式非法返回 null
 */
/**
 * 公开接口。
 * @public
 */
export function parseAssetId(
    value: string,
): { machineId: string; albumId: string; seq: number } | null {
    if (!assetPattern.test(value)) {
        return null
    }
    const [machineId, albumId, seqHex] = value.split('-')
    if (!machineId || !albumId || !seqHex) {
        return null
    }
    return { machineId, albumId, seq: Number.parseInt(seqHex, 16) }
}

/**
 * 判断相册 ID 是否合法。
 * @param value 候选值
 * @returns 是否合法
 */
export function isAlbumId(value: string): boolean {
    return albumPattern.test(value)
}

/**
 * 判断本机 ID 是否合法。
 * @param value 候选值
 * @returns 是否合法
 */
export function isMachineId(value: string): boolean {
    return machinePattern.test(value)
}

/**
 * 判断全局资产 ID 是否合法。
 * @param value 候选值
 * @returns 是否合法
 */
/**
 * 公开接口。
 * @public
 */
export function isAssetId(value: string): boolean {
    return assetPattern.test(value)
}
