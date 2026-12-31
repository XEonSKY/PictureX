import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { generateMachineId, isMachineId } from './ids'
import { userDataDir } from '../util/system-dir'

/** 本机 ID 文件结构。 */
interface MachineRecord {
    readonly id: string
}

/** 进程内机器 ID 缓存：分配热路径不再每次同步读 machine.json。 */
const machineIdCache = new Map<string, string>()

/**
 * 读取或创建本机 ID。
 *
 * 文件损坏时先备份再重建：本机 ID 是导入与同步的前置条件，为了一条坏记录
 * 让整个相册打不开代价太大；旧文件留在旁边，需要排查时仍能找回。
 *
 * @param dataDir 数据目录
 * @returns 8 位本机 ID
 */
export function getOrCreateMachineId(dataDir: string): string {
    const directory = userDataDir(dataDir)
    const path = join(directory, 'machine.json')
    const cached = machineIdCache.get(path)
    if (cached !== undefined) {
        return cached
    }
    mkdirSync(directory, { recursive: true })
    if (existsSync(path)) {
        const record = readMachineRecord(path)
        if (record) {
            machineIdCache.set(path, record)
            return record
        }
        backupBrokenRecord(path)
    }
    const id = generateMachineId()
    const temporary = `${path}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ id }, null, 4)}\n`)
    renameSync(temporary, path)
    machineIdCache.set(path, id)
    return id
}

/**
 * 读取合法的本机 ID 记录。
 *
 * @param path `machine.json` 路径
 * @returns 本机 ID；内容损坏或字段非法时返回 null
 */
function readMachineRecord(path: string): string | null {
    try {
        const record = JSON.parse(readFileSync(path, 'utf8')) as Partial<MachineRecord>
        return typeof record.id === 'string' && isMachineId(record.id) ? record.id : null
    } catch {
        return null
    }
}

/**
 * 备份损坏的本机 ID 文件；备份失败不阻断重建。
 *
 * @param path `machine.json` 路径
 * @returns 无
 */
function backupBrokenRecord(path: string): void {
    try {
        copyFileSync(path, `${path}.corrupt-${String(Date.now())}`)
    } catch {
        // 备份失败时仍然继续重建，否则导入会彻底不可用。
    }
}
