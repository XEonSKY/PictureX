import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AppError } from '@picturex/contracts'
import { loadSharp } from '@picturex/core/media/image'
import { loadSettings } from '@picturex/core/settings'
import { probeInference, resolveInferenceTarget, toRuntimeDevice } from './device'
import { findInstalledModelDir } from './models/installed'
import { createZeroShotClassifier } from './tagging'

/** 测速请求。 */
export interface BenchmarkInput {
    /** 数据目录 */
    readonly dataDir: string
    /** 指定引擎，默认使用设置 */
    readonly engine?: 'auto' | 'cpu' | 'dml'
    /** 指定执行设备，默认使用设置 */
    readonly device?: string
    /** 测量次数 */
    readonly images?: number
}

/** 测速结果。 */
export interface BenchmarkResult {
    /** 实际引擎 */
    readonly engine: 'auto' | 'cpu' | 'dml'
    /** 实际执行设备 */
    readonly device: string
    /** 测量张数 */
    readonly images: number
    /** 单张平均耗时 */
    readonly latencyMs: number
    /** 每秒张数 */
    readonly imagesPerSecond: number
    /** 设备是否发生降级 */
    readonly fallback: boolean
}

/**
 * 用已安装的零样本模型测量推理速度。
 *
 * 先执行一次预热，再按指定次数计时；缺少模型时返回 CONFLICT。
 *
 * @param input 测速参数
 * @returns 测速结果
 * @throws {AppError} 零样本模型未安装时抛 CONFLICT
 */
export async function benchmarkInference(input: BenchmarkInput): Promise<BenchmarkResult> {
    const modelDir = findInstalledModelDir(input.dataDir, 'zero-shot')
    if (!modelDir) {
        throw new AppError('CONFLICT', '未安装零样本模型')
    }

    const settings = loadSettings(input.dataDir)
    const probe = await probeInference()
    const target = resolveInferenceTarget(
        probe,
        input.engine ?? settings.inferenceEngine,
        input.device ?? settings.inferenceDevice,
    )
    const runtime = toRuntimeDevice(target.engine, target.device)
    const classifier = createZeroShotClassifier(modelDir, runtime.device)

    const workDir = join(input.dataDir, 'tmp')
    mkdirSync(workDir, { recursive: true })
    const imagePath = join(workDir, `bench-${randomUUID()}.png`)
    const sharp = await loadSharp()
    const buffer = await sharp({
        create: { width: 224, height: 224, channels: 3, background: { r: 120, g: 140, b: 160 } },
    })
        .png()
        .toBuffer()
    writeFileSync(imagePath, buffer)

    try {
        await classifier(imagePath)
        const images = input.images ?? 3
        const started = performance.now()
        for (let index = 0; index < images; index += 1) {
            await classifier(imagePath)
        }
        const elapsed = performance.now() - started
        const latencyMs = elapsed / images
        return {
            engine: target.engine,
            device: target.device,
            images,
            latencyMs,
            imagesPerSecond: latencyMs > 0 ? 1000 / latencyMs : 0,
            fallback: target.fallback || runtime.fallback,
        }
    } catch (error) {
        // 运行时错误（设备不支持、模型文件损坏等）要给出可读原因，
        // 否则会被路由降级成没有信息的“内部错误”。
        const reason = error instanceof Error ? error.message : String(error)
        throw new AppError('UNAVAILABLE', `推理测速失败：${reason}`)
    } finally {
        rmSync(imagePath, { force: true })
    }
}
