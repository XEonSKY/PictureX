import { execFile } from 'node:child_process'
import { cpus, platform } from 'node:os'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** 推理探测日志输出；引擎启动时注入，缺省静默。 */
let inferenceWarn: (message: string) => void = () => {}

/**
 * 配置推理探测的日志输出。
 *
 * @param warn 警告输出函数
 * @returns 无
 */
export function configureInferenceLogging(warn: (message: string) => void): void {
    inferenceWarn = warn
}

/** 推理引擎标识。 */
export type InferenceEngineId = 'auto' | 'cpu' | 'dml'

/** 引擎执行设备。 */
interface InferenceExecutionDevice {
    /** 设备标识，如 cpu、gpu:0、npu */
    readonly id: string
    /** 展示名 */
    readonly label: string
    /** 当前是否可用 */
    readonly available: boolean
}

/** 推理引擎信息。 */
interface InferenceEngineInfo {
    /** 引擎标识 */
    readonly id: InferenceEngineId
    /** 展示名 */
    readonly label: string
    /** 当前是否可用 */
    readonly available: boolean
    /** 可选执行设备 */
    readonly devices: InferenceExecutionDevice[]
}

/** 硬件探测结果。 */
export interface InferenceProbe {
    /** CPU 型号 */
    readonly cpu: string
    /** 显卡型号列表 */
    readonly gpus: string[]
    /** 推理引擎列表（不含 auto） */
    readonly engines: InferenceEngineInfo[]
}

/** 解析后的推理目标。 */
export interface InferenceTarget {
    /** 生效引擎 */
    readonly engine: InferenceEngineId
    /** 生效执行设备 */
    readonly device: string
    /** 配置不可用而回退到自动时返回 true */
    readonly fallback: boolean
}

let probeCache: Promise<InferenceProbe> | undefined

/**
 * 读取推理运行时实际支持的执行后端。
 *
 * transformers.js 的 Node 运行时是 onnxruntime-node，能否跑某个执行提供程序（EP）
 * 取决于随包发布的二进制是否编译了它：官方 npm 包只有 cpu / dml / webgpu，
 * 也不含 OpenVINO。这里以运行时的真实能力为准，只作为诊断信息展示。
 *
 * @returns 执行后端标识列表；运行时不可用时为空数组
 */
export async function runtimeBackends(): Promise<string[]> {
    try {
        const ort = (await import('onnxruntime-node')) as {
            listSupportedBackends?: () => { name?: string }[]
        }
        const backends = ort.listSupportedBackends?.() ?? []
        return backends
            .map((backend) => (typeof backend.name === 'string' ? backend.name : ''))
            .filter((name) => name !== '')
    } catch {
        return []
    }
}

/*
 * OpenVINO 暂不作为可选项。
 *
 * 现状（已核实）：ORT 仓库内置的 OpenVINO EP 已弃用，官方改为独立插件 EP
 * （onnxruntime-ep-openvino）；但当前 onnxruntime-node 的原生 addon 没有
 * registerExecutionProviderLibrary / getEpDevices / AppendExecutionProvider_V2，
 * Node 绑定无法加载插件 EP。因此推理引擎只提供 DirectML 与 CPU，
 * 待官方 Node 绑定补齐插件 EP 接口后再评估接入。
 */

/**
 * 读取 CPU 型号。
 *
 * @returns CPU 型号，未知时返回 `unknown`
 */
function cpuModel(): string {
    const model = cpus()[0]?.model?.trim()
    return model && model.length > 0 ? model : 'unknown'
}

/**
 * 执行系统命令并返回标准输出。
 *
 * @param file 可执行文件
 * @param args 参数
 * @returns 标准输出，失败时返回空字符串
 */
async function commandOutput(file: string, args: readonly string[]): Promise<string> {
    try {
        const { stdout } = await run(file, [...args], { timeout: 4000, windowsHide: true })
        return stdout
    } catch {
        return ''
    }
}

/** 虚拟或软件渲染适配器的名称关键字，统一小写后按子串匹配。 */
const virtualGpuPatterns = [
    'microsoft basic render driver',
    'microsoft basic display adapter',
    'warp',
    'hyper-v',
    'remote display',
    'parsec',
    'virtualbox',
    'vmware',
    'qemu',
    'llvmpipe',
    'swiftshader',
    'virtual display',
]

/** 是否已输出过排除日志，保证每个进程只记录一次。 */
let virtualGpuLogged = false

/**
 * 判断显卡名称是否属于虚拟或软件渲染适配器。
 *
 * 这类适配器没有真实算力，混进探测结果会让 DirectML 选中一个并不存在的「显卡」，
 * 因此按名称关键字排除，匹配不区分大小写。
 *
 * @param name 显卡名称
 * @returns 是否属于虚拟或软件渲染适配器
 */
export function isVirtualGpu(name: string): boolean {
    const lower = name.toLowerCase()
    return virtualGpuPatterns.some((pattern) => lower.includes(pattern))
}

/**
 * 过滤虚拟或软件渲染适配器，只保留物理显卡。
 *
 * 被排除的名称只在进程内写一次日志，便于排查「为什么没识别到显卡」。
 *
 * @param names 原始显卡名称列表
 * @returns 物理显卡名称列表，保持原有顺序
 */
export function filterPhysicalGpus(names: readonly string[]): string[] {
    const kept: string[] = []
    const excluded: string[] = []
    for (const name of names) {
        if (isVirtualGpu(name)) {
            excluded.push(name)
        } else {
            kept.push(name)
        }
    }
    if (excluded.length > 0 && !virtualGpuLogged) {
        virtualGpuLogged = true
        inferenceWarn('已排除虚拟/软件显卡适配器：' + excluded.join('、'))
    }
    return kept
}

/**
 * 探测显卡型号。
 *
 * 结果会剔除虚拟与软件渲染适配器，只保留可用于推理的物理显卡。
 *
 * @returns 显卡名称列表，探测失败时为空数组
 */
async function detectGpus(): Promise<string[]> {
    const os = platform()
    let names: string[] = []
    if (os === 'win32') {
        const output = await commandOutput('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name',
        ])
        names = output
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
    } else if (os === 'linux') {
        const output = await commandOutput('lspci', [])
        names = output
            .split(/\r?\n/)
            .filter((line) =>
                /VGA compatible controller|3D controller|Display controller/i.test(line),
            )
            .map((line) => line.split(': ').slice(1).join(': ').trim())
            .filter((line) => line.length > 0)
    } else if (os === 'darwin') {
        const output = await commandOutput('system_profiler', ['SPDisplaysDataType'])
        names = output
            .split(/\r?\n/)
            .map((line) => /Chipset Model:\s*(.+)$/.exec(line)?.[1]?.trim() ?? '')
            .filter((line) => line.length > 0)
    }
    return filterPhysicalGpus(names)
}

/**
 * 创建 GPU 执行设备列表。
 *
 * @param gpus 目标显卡
 * @returns 设备列表
 */
function gpuDevices(gpus: readonly string[]): InferenceExecutionDevice[] {
    return gpus.map((gpu, index) => ({
        id: `gpu:${String(index)}`,
        label: `${gpu} (GPU ${String(index)})`,
        available: true,
    }))
}

/**
 * 构建推理引擎列表。
 *
 * @param cpu CPU 型号
 * @param gpus 显卡列表
 * @returns 引擎列表
 */
function buildEngines(cpu: string, gpus: readonly string[]): InferenceEngineInfo[] {
    const os = platform()

    const engines: InferenceEngineInfo[] = [
        {
            id: 'cpu',
            label: 'CPU',
            available: true,
            devices: [{ id: 'cpu', label: cpu, available: true }],
        },
    ]

    // transformers.js 的 Node 运行时只接受 cpu / dml / webgpu，
    // 不提供 cuda 设备名，因此 N 卡统一走 DirectML。
    if (os === 'win32' && gpus.length > 0) {
        // DirectML 覆盖任意支持 DX12 的显卡，包括核显与 AMD。
        engines.push({
            id: 'dml',
            label: 'DirectML',
            available: true,
            devices: gpuDevices(gpus),
        })
    }

    return engines
}

/**
 * 探测推理硬件与可用引擎。
 *
 * 结果进程内缓存；显卡探测依赖系统命令，失败时按 CPU 处理。
 *
 * @param force 是否跳过缓存
 * @returns 探测结果
 */
export function probeInference(force = false): Promise<InferenceProbe> {
    if (!force && probeCache) {
        return probeCache
    }
    probeCache = (async () => {
        const cpu = cpuModel()
        const gpus = await detectGpus()
        return { cpu, gpus, engines: buildEngines(cpu, gpus) }
    })()
    return probeCache
}

/**
 * 按自动优先级选择引擎：有显卡且能走 DirectML 就用 DirectML，否则 CPU。
 *
 * @param probe 探测结果
 * @returns 引擎标识
 */
function autoEngine(probe: InferenceProbe): InferenceEngineId {
    if (probe.engines.some((engine) => engine.id === 'dml' && engine.available)) {
        return 'dml'
    }
    return 'cpu'
}

/**
 * 解析最终生效的引擎与执行设备。
 *
 * @param probe 探测结果
 * @param configured 配置的引擎
 * @param configuredDevice 配置的执行设备
 * @returns 解析结果
 */
export function resolveInferenceTarget(
    probe: InferenceProbe,
    configured: InferenceEngineId,
    configuredDevice: string,
): InferenceTarget {
    const fallbackEngine = autoEngine(probe)
    let engine: InferenceEngineId = configured
    let fallback = false

    if (configured !== 'auto') {
        const info = probe.engines.find((item) => item.id === configured)
        if (!info || !info.available) {
            engine = fallbackEngine
            fallback = true
        }
    } else {
        engine = fallbackEngine
    }

    const info = probe.engines.find((item) => item.id === engine)
    const devices = info?.devices ?? [{ id: 'cpu', label: 'CPU', available: true }]
    const requested = devices.find((item) => item.id === configuredDevice && item.available)
    const device = requested?.id ?? devices.find((item) => item.available)?.id ?? 'cpu'

    if (configuredDevice !== 'auto' && configuredDevice !== device) {
        fallback = true
    }

    return { engine, device, fallback }
}

/**
 * 把引擎与执行设备映射为推理运行时的设备参数。
 *
 * transformers.js 的 Node 运行时只接受 cpu / dml / webgpu，因此这里只有两种落点：
 * dml 用 DirectML，其余一律 CPU；请求的设备与实际不符时通过 fallback 告知调用方。
 *
 * @param engine 生效引擎
 * @param device 执行设备
 * @returns 运行时设备名与是否降级
 */
export function toRuntimeDevice(
    engine: InferenceEngineId,
    device: string,
): { device: string; fallback: boolean } {
    if (engine === 'dml') {
        return { device: 'dml', fallback: false }
    }
    if (engine === 'cpu') {
        return { device: 'cpu', fallback: device !== 'cpu' }
    }
    // auto 或无可用 GPU：统一按 CPU 执行。
    return { device: 'cpu', fallback: true }
}
