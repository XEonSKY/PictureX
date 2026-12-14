<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AiDevice, BenchmarkInferenceResult } from '@picturex/contracts'
import { PxButton, PxIcon, PxIconButton, PxSelect, PxStatePanel } from '@xeonsky/app-ui'
import { benchmarkInference, getAiDevice, listModels } from '../lib/engine'
import { t } from '../lib/i18n'
import { describeIpcError } from '../lib/ipc-error'

const props = defineProps<{
    /** Configured inference engine */
    engine: 'auto' | 'cpu' | 'dml'
    /** Configured execution device */
    device: string
}>()

const emit = defineEmits<{
    'update:engine': [value: 'auto' | 'cpu' | 'dml']
    'update:device': [value: string]
}>()

const info = ref<AiDevice | null>(null)
const loading = ref(true)
const error = ref<string | null>(null)
const benchmarking = ref(false)
const benchmark = ref<BenchmarkInferenceResult | null>(null)
const benchmarkError = ref<string | null>(null)
const modelReady = ref(false)
let unsubscribe: (() => void) | undefined

/** 引擎展示名兜底，探测结果里没有该引擎时仍能显示可读名称。 */
const engineLabels: Record<'auto' | 'cpu' | 'dml', string> = {
    auto: 'auto',
    cpu: 'CPU',
    dml: 'DirectML',
}

/**
 * 追加下拉选项。
 *
 * 同一个 value 只保留先出现的一项，避免重复 value 让 AntdvNext 回显到错误的选项。
 *
 * @param options 目标选项列表
 * @param option 待追加选项
 * @returns 无
 */
function addOption(
    options: { label: string; value: string }[],
    option: { label: string; value: string },
): void {
    if (!options.some((item) => item.value === option.value)) {
        options.push(option)
    }
}

/** Engine options: auto plus currently available engines. */
const engineOptions = computed(() => {
    const options: { label: string; value: string }[] = []
    addOption(options, { label: t('ai.engine.auto'), value: 'auto' })
    const engines = info.value?.engines ?? []
    for (const item of engines) {
        if (item.available) {
            addOption(options, { label: item.label, value: item.id })
        }
    }
    // 已配置但当前不可用的引擎仍要留在列表里，否则下拉框会显示为空白。
    const configured = engines.find((item) => item.id === props.engine)
    addOption(options, {
        label: configured?.label ?? engineLabels[props.engine],
        value: props.engine,
    })
    return options
})

/** 引擎下拉的当前值；配置值不在选项内时回退自动，避免下拉空白。 */
const selectedEngine = computed(() =>
    engineOptions.value.some((option) => option.value === props.engine) ? props.engine : 'auto',
)

/** Execution devices for the selected engine. */
const deviceOptions = computed(() => {
    const options: { label: string; value: string }[] = []
    addOption(options, { label: t('ai.device.auto'), value: 'auto' })
    const engines = info.value?.engines ?? []
    // auto 跟随实际生效引擎，显式引擎只看自己，保证下拉随引擎变化
    const selected = props.engine === 'auto' ? info.value?.active : props.engine
    for (const engine of engines) {
        if (engine.id !== selected) {
            continue
        }
        for (const item of engine.devices) {
            if (item.available) {
                addOption(options, { label: item.label, value: item.id })
            }
        }
    }
    // 已配置但当前不可用的设备同理：留在列表里，避免下拉框变空。
    const configured = engines
        .flatMap((engine) => engine.devices)
        .find((item) => item.id === props.device)
    addOption(options, {
        label: configured?.label ?? props.device,
        value: props.device,
    })
    return options
})

/** 设备下拉的当前值；配置值不在选项内时回退自动，避免下拉空白。 */
const selectedDevice = computed(() =>
    deviceOptions.value.some((option) => option.value === props.device) ? props.device : 'auto',
)

/** Active engine and device label. */
const activeLabel = computed(() => {
    if (!info.value) {
        return ''
    }
    const engine = info.value.engines.find((item) => item.id === info.value?.active)
    const device = engine?.devices.find((item) => item.id === info.value?.activeDevice)
    return `${engine?.label ?? info.value.active} · ${device?.label ?? info.value.activeDevice}`
})

/** Load inference engine information. */
async function load(): Promise<void> {
    loading.value = true
    error.value = null
    try {
        info.value = await getAiDevice()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/** Check whether the zero-shot model is installed. */
async function loadModelState(): Promise<void> {
    try {
        const list = await listModels()
        modelReady.value = list.items.some((model) => model.kind === 'zero-shot' && model.installed)
    } catch {
        modelReady.value = false
    }
}

/**
 * Switch engine and reset the execution device.
 *
 * @param value Engine id
 * @returns Nothing
 */
function selectEngine(value: string): void {
    if (value === 'auto' || value === 'cpu' || value === 'dml') {
        emit('update:engine', value)
        emit('update:device', 'auto')
    }
}

/**
 * Benchmark the current engine.
 *
 * @returns Nothing
 */
async function runBenchmark(): Promise<void> {
    benchmarking.value = true
    benchmark.value = null
    benchmarkError.value = null
    try {
        // 面板停留期间模型可能被删除，这里按缺失处理而不是抛错。
        await loadModelState()
        if (!modelReady.value) {
            return
        }
        benchmark.value = await benchmarkInference({
            engine: props.engine,
            device: props.device,
            images: 3,
        })
    } catch (caught) {
        benchmarkError.value = describeIpcError(caught, t('common.error'))
    } finally {
        benchmarking.value = false
    }
}

watch(
    () => [props.engine, props.device],
    () => {
        benchmark.value = null
        benchmarkError.value = null
        void load()
    },
)

onMounted(() => {
    void load()
    void loadModelState()
    // 下载完成后刷新可用性，否则按钮会一直停在禁用态。
    unsubscribe = window.picturex.engine.onEvent((event) => {
        if (event.type === 'task.status' && event.status === 'completed') {
            void loadModelState()
        }
    })
})

onBeforeUnmount(() => {
    unsubscribe?.()
})
</script>

<template>
    <section class="engine px-panel">
        <header class="engine__header">
            <h2 class="engine__title">{{ t('ai.engine') }}</h2>
            <PxIconButton :label="t('common.refresh')" :loading="loading" @click="load">
                <PxIcon name="refresh" :size="16" />
            </PxIconButton>
        </header>

        <PxStatePanel
            v-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />
        <PxStatePanel v-else-if="loading && !info" tone="loading" :title="t('common.loading')" />

        <template v-else>
            <div class="engine__field">
                <span class="engine__label">{{ t('ai.engine') }}</span>
                <PxSelect
                    class="engine__select"
                    :model-value="selectedEngine"
                    :options="engineOptions"
                    @update:model-value="selectEngine"
                />
            </div>

            <div class="engine__field">
                <span class="engine__label">{{ t('ai.device') }}</span>
                <PxSelect
                    class="engine__select"
                    :model-value="selectedDevice"
                    :options="deviceOptions"
                    @update:model-value="emit('update:device', $event)"
                />
            </div>

            <p class="engine__active">
                {{ t('ai.deviceActive', { device: activeLabel }) }}
            </p>
            <p v-if="info?.fallback" class="engine__warning">{{ t('ai.fallback') }}</p>
            <p class="engine__hint">
                {{
                    t('ai.runtimeBackends', { backends: (info?.backends ?? []).join(' / ') || '—' })
                }}
            </p>
            <p class="engine__hardware">
                {{
                    t('ai.hardware', {
                        cpu: info?.hardware.cpu ?? '',
                        gpu: info?.hardware.gpus.join(' / ') || t('ai.noGpu'),
                    })
                }}
            </p>

            <div class="engine__benchmark">
                <PxButton :loading="benchmarking" :disabled="!modelReady" @click="runBenchmark">
                    {{ t('ai.benchmark') }}
                </PxButton>
                <span v-if="!modelReady" class="engine__hint">
                    {{ t('ai.benchmarkNeedModel') }}
                </span>
                <span v-else-if="benchmark" class="engine__result" role="status">
                    {{
                        t('ai.benchmarkResult', {
                            fps: benchmark.imagesPerSecond.toFixed(1),
                            latency: benchmark.latencyMs.toFixed(0),
                        })
                    }}
                </span>
                <span v-else-if="benchmarkError" class="engine__error" role="alert">
                    {{ benchmarkError }}
                </span>
            </div>
        </template>
    </section>
</template>

<style scoped>
.engine {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.engine__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.engine__title {
    margin: 0;
    font-size: var(--px-font-size-16);
    font-weight: 500;
}

.engine__field {
    display: grid;
    max-width: 560px;
    grid-template-columns: 160px minmax(0, 1fr);
    align-items: center;
    gap: var(--px-space-12);
}

.engine__label {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
}

.engine__select {
    width: 100%;
    min-width: 0;
}

.engine__active {
    margin: 0;
    color: var(--px-color-brand);
    font-size: var(--px-font-size-12);
}

.engine__warning,
.engine__error {
    margin: 0;
    font-size: var(--px-font-size-12);
}

.engine__warning {
    color: var(--px-color-warning-fg);
}

.engine__error {
    color: var(--px-color-danger-fg);
}

.engine__hint {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.engine__hardware {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.engine__benchmark {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.engine__result {
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}

@media (max-width: 599px) {
    .engine__field {
        grid-template-columns: 1fr;
        gap: var(--px-space-4);
    }
}
</style>
