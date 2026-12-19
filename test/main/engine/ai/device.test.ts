import { describe, expect, it } from 'vitest'
import type { InferenceProbe } from '../../../../src/main/engine/ai/device.ts'
import {
    filterPhysicalGpus,
    isVirtualGpu,
    resolveInferenceTarget,
    toRuntimeDevice,
} from '../../../../src/main/engine/ai/device.ts'

/**
 * 构造探测结果。
 *
 * @param gpus 显卡列表
 * @param cpu CPU 型号
 * @returns 探测结果
 */
function probeOf(gpus: string[], cpu = 'AMD Ryzen 9 7950X'): InferenceProbe {
    const engines: InferenceProbe['engines'] = [
        {
            id: 'cpu',
            label: 'CPU',
            available: true,
            devices: [{ id: 'cpu', label: cpu, available: true }],
        },
    ]
    // Windows 上只要有物理显卡就能走 DirectML。
    if (gpus.length > 0) {
        engines.push({
            id: 'dml',
            label: 'DirectML',
            available: true,
            devices: gpus.map((gpu, index) => ({
                id: `gpu:${String(index)}`,
                label: gpu,
                available: true,
            })),
        })
    }
    return { cpu, gpus, engines }
}

describe('推理目标解析', () => {
    it('有显卡时自动模式走 DirectML', () => {
        const probe = probeOf(['NVIDIA GeForce RTX 4070'])
        expect(resolveInferenceTarget(probe, 'auto', 'auto')).toMatchObject({
            engine: 'dml',
            device: 'gpu:0',
            fallback: false,
        })
    })

    it('Intel 核显同样走 DirectML', () => {
        const probe = probeOf(['Intel Arc Graphics'], 'Intel Core Ultra 7 155H')
        expect(resolveInferenceTarget(probe, 'auto', 'auto')).toMatchObject({
            engine: 'dml',
            device: 'gpu:0',
        })
    })

    it('没有显卡时退到 CPU', () => {
        const probe = probeOf([], 'Intel Core i7-12700H')
        expect(resolveInferenceTarget(probe, 'auto', 'auto')).toMatchObject({
            engine: 'cpu',
            device: 'cpu',
            fallback: false,
        })
    })

    it('配置已下线的引擎时回退自动并标记', () => {
        const probe = probeOf(['NVIDIA GeForce RTX 4070'])
        // 旧配置里可能是 cuda / openvino，枚举已收敛，这里用不存在的引擎名模拟。
        const target = resolveInferenceTarget(probe, 'cuda' as never, 'auto')
        expect(target.engine).toBe('dml')
        expect(target.fallback).toBe(true)
    })

    it('请求的设备不可用时回退到可用设备并标记', () => {
        const probe = probeOf([], 'AMD Ryzen 9 7950X')
        const target = resolveInferenceTarget(probe, 'dml', 'gpu:3')
        expect(target.engine).toBe('cpu')
        expect(target.fallback).toBe(true)
    })
})

describe('运行时设备映射', () => {
    it('DirectML 原样传给运行时', () => {
        expect(toRuntimeDevice('dml', 'gpu:0')).toEqual({ device: 'dml', fallback: false })
    })

    it('CPU 引擎只在设备不是 cpu 时标记降级', () => {
        expect(toRuntimeDevice('cpu', 'cpu')).toEqual({ device: 'cpu', fallback: false })
        expect(toRuntimeDevice('cpu', 'gpu:0')).toEqual({ device: 'cpu', fallback: true })
    })

    it('自动模式默认按 CPU 执行', () => {
        expect(toRuntimeDevice('auto', 'auto')).toEqual({ device: 'cpu', fallback: true })
    })
})

describe('显卡适配器过滤', () => {
    it('排除虚拟与软件渲染适配器', () => {
        const names = [
            'NVIDIA GeForce RTX 4070',
            'Microsoft Basic Render Driver',
            'Intel(R) Arc(TM) Graphics',
            'Microsoft WARP',
            'VMware SVGA 3D',
            'VirtualBox Graphics Adapter',
            'Parsec Virtual Display Adapter',
            'Microsoft Hyper-V Video',
        ]
        expect(filterPhysicalGpus(names)).toEqual([
            'NVIDIA GeForce RTX 4070',
            'Intel(R) Arc(TM) Graphics',
        ])
    })

    it('名称匹配不区分大小写', () => {
        const names = [
            'microsoft basic render driver',
            'MICROSOFT WARP',
            'llvmpipe (LLVM 17.0, 256 bits)',
            'SwiftShader Device (Subzero)',
            'QEMU Virtual GPU',
            'AMD Radeon RX 7900 XTX',
        ]
        expect(filterPhysicalGpus(names)).toEqual(['AMD Radeon RX 7900 XTX'])
    })

    it('全部为虚拟适配器时返回空列表', () => {
        expect(isVirtualGpu('Microsoft Basic Render Driver')).toBe(true)
        expect(filterPhysicalGpus(['Microsoft Basic Render Driver', 'Microsoft WARP'])).toEqual([])
    })

    it('保留物理显卡列表顺序', () => {
        expect(filterPhysicalGpus(['Intel UHD Graphics 770', 'NVIDIA RTX 3060'])).toEqual([
            'Intel UHD Graphics 770',
            'NVIDIA RTX 3060',
        ])
    })
})
