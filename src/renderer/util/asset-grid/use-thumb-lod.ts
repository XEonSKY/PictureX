import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import type { AssetLayout } from '../asset-layout'
import { warmThumbnails } from '../engine'
import { pickThumbUrl, type ThumbLodSize } from '../thumbnail-lod'
import { resolveThumbSizeGroup, strictTierFor } from './thumb-groups'
import type { PositionedAsset } from './types'

/** 缩略图解析输入。 */
export interface ThumbLodOptions {
    /** 当前布局 */
    layout: () => AssetLayout
    /** 宿主相册 id；为空表示跨相册（图库页），按每个瓦片自己的相册分组 */
    albumId: () => string
    /** 瓦片显示宽度（CSS 像素） */
    tileWidth: () => number
    /** 是否强制最小档：矩阵缩放 ≤50% 且未开启严格清晰度时为真 */
    forceTiny: () => boolean
    /** 严格清晰度：档位不得小于显示像素，小图只作临时降级 */
    strict: () => boolean
    /** 全局缩略图版本号 */
    revision: () => number
    /** 视口内的瓦片 */
    visible: () => readonly PositionedAsset[]
    /** 滚动位置 */
    scrollTop: Ref<number>
    /** 视口高度 */
    viewportHeight: Ref<number>
    /** 是否滚动中 */
    scrolling: Ref<boolean>
    /** 是否正在调整窗口 */
    resizing: Ref<boolean>
    /** 设备像素比 */
    devicePixelRatio: Ref<number>
    /** 预热生成了新缩略图 */
    onWarmed: () => void
}

/** 缩略图解析结果。 */
export interface ThumbLodState {
    /** 读取某张资产应使用的缩略图地址 */
    srcFor: (item: AssetSummary) => string | null
    /** 升级版本号，供模板 memo 依赖 */
    upgradeTick: Ref<number>
}

/** 视口预热防抖时长：滚动途中的中间状态不产生请求。 */
const warmDebounceMs = 250

/** 每组（相册 + 档位）单次预热的资产上限。 */
const warmBatchLimit = 32

/** 单轮预热的瓦片总数上限：覆盖 1440p 下的整屏加一行缓冲。 */
const warmRoundLimit = 96

/** 非严格模式下停留多久后开始升级高清。 */
const upgradeIdleMs = 900

/** 严格模式下首屏补齐真实档位的等待时长：图片先出来，紧接着换成清晰的。 */
const refineDelayMs = 200

/** 非严格模式单轮升级最多处理的瓦片数。 */
const upgradeBatchLimit = 12

/** 严格模式单轮补齐最多处理的瓦片数：整屏一次补齐，避免一屏里一半糊一半清。 */
const refineBatchLimit = 40

/** 一条待预热任务：同一相册、同一档位的一批序号。 */
interface WarmTask {
    /** 目标相册 */
    readonly albumId: string
    /** 缩略图档位 */
    readonly size: ThumbLodSize
    /** 资产序号 */
    readonly seqs: number[]
}

/**
 * 维护视口缩略图的档位选择、预热与停留升级。
 *
 * 三种布局共用这一套策略：档位只由「瓦片宽度 × 设备像素比」决定，布局差异体现在
 * 各自传入的宽度上。滚动时不换档，停稳后才预热；停稳更久才按需升级高清。
 *
 * @param options 布局、几何与滚动状态
 * @returns 缩略图地址解析与升级版本号
 */
export function useThumbLod(options: ThumbLodOptions): ThumbLodState {
    /** 停留升级后的档位，键为资产 ID。 */
    const upgrades = new Map<string, { tier: ThumbLodSize; version: string }>()

    /** 升级版本计数，同时作为模板的响应式依赖。 */
    const upgradeTick = ref(0)

    /** 当前尺寸组：只由布局、瓦片宽度与像素比决定，整屏共用一档。 */
    const group = computed(() =>
        resolveThumbSizeGroup({
            layout: options.layout(),
            cssWidth: options.tileWidth(),
            devicePixelRatio: options.devicePixelRatio.value,
            forceTiny: options.forceTiny(),
        }),
    )

    /** 是否处于严格清晰度：档位必须覆盖显示像素，小图只是临时降级。 */
    const strict = computed(() => options.strict())

    /** 基础档位：进入可见区就请求。 */
    const baseTier = computed(() =>
        strict.value
            ? strictTierFor(options.tileWidth(), options.devicePixelRatio.value)
            : group.value.base,
    )

    /**
     * 需要「补一次真实档位」的目标。
     *
     * 严格模式下目标就是基础档：首次请求可能被协议降级成更小的图，等这一档真正生成后
     * 再加一次版本号重新取，画面才会变成真清晰的。非严格模式走「停留升级」。
     */
    const refineTier = computed(() => (strict.value ? baseTier.value : group.value.idle))

    /** 是否需要补档。 */
    const needsRefine = computed(() => strict.value || refineTier.value > baseTier.value)

    /** 本实例已请求过的相册、档位与序号组合，来回滚动不再重复请求。 */
    const warmedKeys = new Set<string>()

    /** 预热键上限：长时间浏览十万级图库时按插入顺序淘汰旧相册的键。 */
    const warmKeyLimit = 20_000

    /** 升级档位记录上限：只需要覆盖当前可见与近邻瓦片。 */
    const upgradeLimit = 4_000

    /**
     * 记录一个已预热的组合，超过上限时淘汰最早写入的键。
     *
     * @param key 预热去重键
     * @returns 无
     */
    function rememberWarmKey(key: string): void {
        warmedKeys.add(key)
        while (warmedKeys.size > warmKeyLimit) {
            const oldest = warmedKeys.values().next().value
            if (oldest === undefined) {
                return
            }
            warmedKeys.delete(oldest)
        }
    }

    /**
     * 按可见集合裁剪升级记录：不可见的瓦片不需要保留高清版本。
     *
     * @param visibleIds 当前可见瓦片的资产 ID
     * @returns 无
     */
    function trimUpgrades(visibleIds: ReadonlySet<string>): void {
        for (const id of upgrades.keys()) {
            if (!visibleIds.has(id)) {
                upgrades.delete(id)
            }
        }
        // 可见集合本身异常大时再按插入顺序兜底淘汰，避免记录无限增长。
        while (upgrades.size > upgradeLimit) {
            const oldest = upgrades.keys().next().value
            if (oldest === undefined) {
                return
            }
            upgrades.delete(oldest)
        }
    }

    /** 是否有预热请求在执行。 */
    let warming = false

    /** 预热进行中又收到视口变化时，结束后补跑一轮。 */
    let warmPending = false

    /** 预热防抖计时器。 */
    let warmTimer: number | null = null

    /** 升级请求进行中标记。 */
    let upgrading = false

    /** 升级调度计时器。 */
    let upgradeTimer: number | null = null

    /**
     * 生成档位与序号组合的去重键。
     *
     * @param albumId 相册 id
     * @param size 档位
     * @param seq 资产序号
     * @returns 去重键
     */
    function warmKey(albumId: string, size: ThumbLodSize, seq: number): string {
        return `${albumId}:${String(size)}:${String(seq)}`
    }

    /**
     * 读取某张资产当前应使用的档位。
     *
     * @param item 资产摘要
     * @returns 档位
     */
    function tierFor(item: AssetSummary): ThumbLodSize {
        const upgrade = upgrades.get(item.id)
        if (!upgrade || upgrade.tier < baseTier.value) {
            return baseTier.value
        }
        return upgrade.tier
    }

    /**
     * 解析缩略图地址。
     *
     * 只有两种情况附加版本号：整册缩略图失效（`rv`）与停留升级换档（`v`）。
     * 绝不为逐张预热换 query——同一张图换地址等于让浏览器重新请求，表现就是闪一下。
     *
     * @param item 资产摘要
     * @returns 缩略图地址
     */
    function srcFor(item: AssetSummary): string | null {
        void upgradeTick.value
        const url = pickThumbUrl(item, tierFor(item))
        if (!url) {
            return null
        }
        const parts: string[] = []
        const revision = options.revision()
        if (revision > 0) {
            parts.push(`rv=${String(revision)}`)
        }
        const upgrade = upgrades.get(item.id)
        if (upgrade) {
            parts.push(`v=${upgrade.version}`)
        }
        return parts.length === 0 ? url : `${url}&${parts.join('&')}`
    }

    /**
     * 收集当前视口内尚未预热的任务，按「相册 + 档位」分组。
     *
     * @returns 预热任务
     */
    function collectWarmPlan(): WarmTask[] {
        const buckets = new Map<string, WarmTask>()
        let planned = 0
        const size = baseTier.value
        for (const entry of options.visible()) {
            if (planned >= warmRoundLimit) {
                break
            }
            const albumId = options.albumId() !== '' ? options.albumId() : entry.item.albumId
            if (albumId === '') {
                continue
            }
            const key = warmKey(albumId, size, entry.item.seq)
            if (warmedKeys.has(key)) {
                continue
            }
            const groupKey = `${albumId}:${String(size)}`
            const bucket = buckets.get(groupKey)
            if (!bucket) {
                buckets.set(groupKey, { albumId, size, seqs: [entry.item.seq] })
                planned += 1
                continue
            }
            if (bucket.seqs.length < warmBatchLimit) {
                bucket.seqs.push(entry.item.seq)
                planned += 1
            }
        }
        return [...buckets.values()]
    }

    /**
     * 执行一轮视口预热。
     *
     * @returns 无
     */
    async function runWarm(): Promise<void> {
        if (warming) {
            warmPending = true
            return
        }
        const plan = collectWarmPlan()
        if (plan.length === 0) {
            return
        }
        warming = true
        let queued = 0
        try {
            for (const task of plan) {
                try {
                    const result = await warmThumbnails(task.albumId, task.size, task.seqs)
                    queued += result.queued
                    for (const seq of task.seqs) {
                        rememberWarmKey(warmKey(task.albumId, task.size, seq))
                    }
                } catch {
                    // 单组预热失败不阻塞其它组，也不影响列表渲染
                }
            }
        } finally {
            warming = false
        }
        if (queued > 0) {
            options.onWarmed()
        }
        if (warmPending) {
            warmPending = false
            void runWarm()
        }
    }

    /**
     * 防抖调度一轮视口预热。
     *
     * @returns 无
     */
    function scheduleWarm(): void {
        if (warmTimer !== null) {
            window.clearTimeout(warmTimer)
        }
        warmTimer = window.setTimeout(() => {
            warmTimer = null
            if (options.scrolling.value) {
                scheduleWarm()
                return
            }
            void runWarm()
        }, warmDebounceMs)
    }

    /**
     * 执行一轮停留升级：把视口内可见瓦片换成更高清档位。
     *
     * @returns 无
     */
    async function runUpgrade(): Promise<void> {
        if (upgrading || options.scrolling.value || options.resizing.value) {
            return
        }
        if (!needsRefine.value) {
            return
        }
        const target = refineTier.value
        const top = options.scrollTop.value
        const bottom = top + options.viewportHeight.value
        const buckets = new Map<string, WarmTask>()
        const batchLimit = strict.value ? refineBatchLimit : upgradeBatchLimit
        let planned = 0
        for (const entry of options.visible()) {
            if (planned >= batchLimit) {
                break
            }
            if (entry.y + entry.height <= top || entry.y >= bottom) {
                continue
            }
            const existingUpgrade = upgrades.get(entry.item.id)
            if (existingUpgrade && existingUpgrade.tier >= target) {
                continue
            }
            const albumId = options.albumId() !== '' ? options.albumId() : entry.item.albumId
            if (albumId === '') {
                continue
            }
            const groupKey = `${albumId}:${String(target)}`
            const bucket = buckets.get(groupKey)
            if (bucket) {
                bucket.seqs.push(entry.item.seq)
            } else {
                buckets.set(groupKey, { albumId, size: target, seqs: [entry.item.seq] })
            }
            planned += 1
        }
        if (buckets.size === 0) {
            return
        }
        upgrading = true
        try {
            let upgradedAny = false
            for (const task of buckets.values()) {
                let generatedSeqs: readonly number[] = []
                try {
                    const result = await warmThumbnails(task.albumId, task.size, task.seqs)
                    generatedSeqs = result.generatedSeqs ?? []
                } catch {
                    // 升级失败保持原档位
                    continue
                }
                // 严格模式下基础档已经等于目标档：只对「这一轮真正新生成」的序号换一次地址，
                // 其余瓦片地址不变，避免把已显示的同一张图再请求一遍。
                if (strict.value && generatedSeqs.length === 0) {
                    continue
                }
                const version = 'u' + String(Date.now())
                const seqSet = new Set(strict.value ? generatedSeqs : task.seqs)
                for (const entry of options.visible()) {
                    if (entry.item.albumId === task.albumId && seqSet.has(entry.item.seq)) {
                        upgrades.set(entry.item.id, { tier: task.size, version })
                    }
                }
                upgradedAny = true
            }
            // 所有 bucket 合并为一次全局 tick，避免逐 bucket 触发整屏瓦片重算。
            if (upgradedAny) {
                upgradeTick.value += 1
            }
        } finally {
            upgrading = false
        }
    }

    /**
     * 调度一轮停留升级。
     *
     * @returns 无
     */
    function scheduleUpgrade(): void {
        if (upgradeTimer !== null) {
            window.clearTimeout(upgradeTimer)
        }
        upgradeTimer = window.setTimeout(
            () => {
                upgradeTimer = null
                void runUpgrade()
            },
            strict.value ? refineDelayMs : upgradeIdleMs,
        )
    }

    /** 仅在非滚动/非缩放状态下裁剪不可见瓦片的升级记录，避免滚动帧每帧分配集合。 */
    function trimVisibleUpgrades(): void {
        if (options.scrolling.value || options.resizing.value) {
            return
        }
        trimUpgrades(new Set(options.visible().map((entry) => entry.item.id)))
    }

    // 基础档位变化（窗口尺寸/缩放/严格模式切换）后，丢弃低于新基准的旧升级记录，
    // 否则旧档位会一直压过新基准且阻止重新升级。
    watch(baseTier, (tier) => {
        let changed = false
        for (const [id, upgrade] of upgrades) {
            if (upgrade.tier < tier) {
                upgrades.delete(id)
                changed = true
            }
        }
        if (changed) {
            upgradeTick.value += 1
        }
        scheduleWarm()
        scheduleUpgrade()
    })

    watch(options.visible, (entries) => {
        if (!options.scrolling.value && !options.resizing.value) {
            // 列表或视口变化后回收不可见瓦片的升级记录，长会话内存不会随浏览线性增长。
            trimUpgrades(new Set(entries.map((entry) => entry.item.id)))
        }
        scheduleWarm()
        // 严格清晰度：一屏图片刚出来就开始补齐真实档位，不必等停留。
        if (strict.value) {
            scheduleUpgrade()
        }
    })

    watch(
        () => [options.scrolling.value, options.resizing.value, options.layout()] as const,
        ([isScrolling, isResizing]) => {
            if (isScrolling || isResizing) {
                return
            }
            trimVisibleUpgrades()
            scheduleUpgrade()
        },
    )

    onBeforeUnmount(() => {
        if (warmTimer !== null) {
            window.clearTimeout(warmTimer)
            warmTimer = null
        }
        if (upgradeTimer !== null) {
            window.clearTimeout(upgradeTimer)
            upgradeTimer = null
        }
        warmedKeys.clear()
        upgrades.clear()
    })

    return { srcFor, upgradeTick }
}
