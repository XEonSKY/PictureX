<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { KeybindingActionId, KeybindingsSettings } from '../../contracts'
import {
    KEYBINDINGS_MAX_STEP_PX,
    KEYBINDINGS_MIN_STEP_PX,
    defaultKeybindingKeys,
    defaultKeybindings,
    resolveKeybindingKey,
    keybindingActionIds,
    normalizeKeybindingKey,
} from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxDialog from '../../design-system/components/PxDialog.vue'
import PxSlider from '../../design-system/components/PxSlider.vue'
import PxSwitch from '../../design-system/components/PxSwitch.vue'
import { hasMessage, t } from '../../util/i18n'
import { keybindingLabel, scopeOf } from '../../util/keybindings'
import SettingsRow from './SettingsRow.vue'
import SettingsSection from './SettingsSection.vue'

/** 组件属性：按键绑定分区的设置值。 */
const props = defineProps<{
    /** 当前按键绑定设置。 */
    keybindings: KeybindingsSettings
}>()

/** 组件事件：向父页面回传按键绑定字段补丁。 */
const emit = defineEmits<{
    /** 回传按键绑定字段补丁。 */
    change: [patch: Partial<KeybindingsSettings>]
}>()

/** 捕获态中被按下的修饰键；键位只记录主键，修饰键不单独成键。 */
const MODIFIER_KEYS: ReadonlySet<string> = new Set(['Control', 'Shift', 'Alt', 'Meta', 'CapsLock'])

/** 动作列表，顺序沿用契约里的白名单顺序。 */
const actions = keybindingActionIds

/** 当前处于「按下新键」捕获态的动作 id；null 表示未捕获。 */
const capturing = ref<string | null>(null)

/** 「恢复默认」二次确认是否打开。 */
const restoreOpen = ref(false)

/** 被拒绝的按键尝试：记录尝试绑定的动作与目标键，用于提示与冲突高亮。 */
const conflict = ref<{ actionId: string; key: string; owner: string } | null>(null)

/**
 * 取某个动作当前生效的键。
 *
 * @param actionId 动作 id
 * @returns 当前键名
 */
function keyOf(actionId: string): string {
    return resolveKeybindingKey(props.keybindings.overrides, actionId as KeybindingActionId)
}

/**
 * 取某个动作当前生效键的可读文案。
 *
 * @param actionId 动作 id
 * @returns 键名文案
 */
function labelOf(actionId: string): string {
    return keybindingLabel(keyOf(actionId))
}

/**
 * 判断某个动作的键是否被用户改过。
 *
 * @param actionId 动作 id
 * @returns 被改过时为 true
 */
function isOverridden(actionId: string): boolean {
    return actionId in props.keybindings.overrides
}

/**
 * 在当前键位表里查找占用某个键的另一个动作。
 *
 * @param actionId 发起绑定的动作 id
 * @param key 规范化后的键名
 * @returns 占用该键的动作 id；无冲突时为 null
 */
function findOwner(actionId: string, key: string): string | null {
    const scope = scopeOf(actionId)
    for (const other of actions) {
        // 只在同一作用域内判断冲突：视频的快退与查看器的上一张默认同为 ←，并不冲突。
        if (other === actionId || scopeOf(other) !== scope) {
            continue
        }
        if (keyOf(other) === key) {
            return other
        }
    }
    return null
}

/**
 * 进入「按下新键」捕获态。
 *
 * @param actionId 目标动作 id
 * @returns 无
 */
function beginCapture(actionId: string): void {
    conflict.value = null
    capturing.value = capturing.value === actionId ? null : actionId
}

/**
 * 写入一个动作的绑定；绑定到默认键时直接删除覆盖项。
 *
 * @param actionId 动作 id
 * @param key 规范化后的键名
 * @returns 无
 */
function writeBinding(actionId: string, key: string): void {
    const overrides = { ...props.keybindings.overrides }
    if (key === defaultKeybindingKeys[actionId as KeybindingActionId]) {
        delete overrides[actionId]
    } else {
        overrides[actionId] = key
    }
    emit('change', { overrides })
}

/**
 * 捕获态下的按键处理：同键冲突直接拒绝并提示，不写入。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onCaptureKey(event: KeyboardEvent): void {
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape') {
        capturing.value = null
        return
    }
    const actionId = capturing.value
    if (actionId === null) {
        return
    }
    if (MODIFIER_KEYS.has(event.key)) {
        return
    }
    const key = normalizeKeybindingKey(event.key === ' ' ? 'Space' : event.key)
    if (key === null) {
        return
    }
    const owner = findOwner(actionId, key)
    if (owner !== null) {
        conflict.value = { actionId, key, owner }
        return
    }
    conflict.value = null
    capturing.value = null
    writeBinding(actionId, key)
}

/**
 * 清除某个动作的覆盖项，回到默认键。
 *
 * @param actionId 动作 id
 * @returns 无
 */
function resetBinding(actionId: string): void {
    if (!isOverridden(actionId)) {
        return
    }
    const overrides = { ...props.keybindings.overrides }
    delete overrides[actionId]
    conflict.value = null
    emit('change', { overrides })
}

/** WSAD 热区开关。 */
const hotzoneEnabled = computed({
    get: () => props.keybindings.wsadHotzone.enabled,
    set: (value: boolean) => {
        emit('change', { wsadHotzone: { ...props.keybindings.wsadHotzone, enabled: value } })
    },
})

/** WSAD 热区移动步长。 */
const stepPx = computed({
    get: () => props.keybindings.wsadHotzone.stepPx,
    set: (value: number) => {
        emit('change', { wsadHotzone: { ...props.keybindings.wsadHotzone, stepPx: value } })
    },
})

/** 是否存在任何自定义绑定或热区改动。 */
const dirty = computed<boolean>(
    () =>
        Object.keys(props.keybindings.overrides).length > 0 ||
        props.keybindings.wsadHotzone.enabled !== defaultKeybindings.wsadHotzone.enabled ||
        props.keybindings.wsadHotzone.stepPx !== defaultKeybindings.wsadHotzone.stepPx,
)

/**
 * 动作的中文/英文标签。
 *
 * 键位动作随契约演进，界面可能先于文案拿到新 id；
 * 查不到时直接显示 id，避免把键名当作缺失文案刷出告警。
 *
 * @param actionId 动作 id
 * @returns 可展示的标签
 */
function actionLabel(actionId: string): string {
    const key = `settings.keybindings.action.${actionId}`
    return hasMessage(key) ? t(key) : actionId
}

/** 冲突提示文案；无冲突时不渲染。 */
const conflictText = computed<string>(() =>
    conflict.value === null
        ? ''
        : t('settings.keybindings.conflict', {
              action: actionLabel(conflict.value.actionId),
              owner: actionLabel(conflict.value.owner),
          }),
)

/** 捕获态提示文案。 */
const captureHint = computed<string>(() => t('settings.keybindings.capturing'))

/** 开启捕获态时抢占键盘事件；离开分区或完成绑定后释放。 */
function useGlobalCapture(): void {
    window.addEventListener('keydown', onCaptureKey, true)
}

watch(capturing, (value) => {
    window.removeEventListener('keydown', onCaptureKey, true)
    if (value !== null) {
        useGlobalCapture()
    }
})

/** 执行恢复默认：清空覆盖项并把热区退回契约默认值。 */
function restoreDefaults(): void {
    restoreOpen.value = false
    capturing.value = null
    conflict.value = null
    emit('change', {
        overrides: {},
        wsadHotzone: { ...defaultKeybindings.wsadHotzone },
    })
}

onBeforeUnmount(() => {
    window.removeEventListener('keydown', onCaptureKey, true)
})
</script>

<template>
    <SettingsSection :title="t('settings.keybindings.title')">
        <SettingsRow
            v-for="actionId in actions"
            :key="actionId"
            :label="actionLabel(actionId)"
            :hint="conflict?.actionId === actionId ? conflictText : ''"
        >
            <!-- SettingsRow 的控件区就是默认插槽；这里再包一层 #control 会被整块丢弃。 -->
            <div class="bindings__keys">
                <span
                    class="bindings__key"
                    :class="{ 'bindings__key--capturing': capturing === actionId }"
                    aria-live="polite"
                >
                    {{ capturing === actionId ? captureHint : labelOf(actionId) }}
                </span>
                <PxButton type="text" size="small" @click="beginCapture(actionId)">
                    {{
                        capturing === actionId
                            ? t('common.cancel')
                            : t('settings.keybindings.change')
                    }}
                </PxButton>
                <PxButton
                    v-if="isOverridden(actionId)"
                    type="text"
                    size="small"
                    :disabled="capturing === actionId"
                    @click="resetBinding(actionId)"
                >
                    {{ t('settings.keybindings.reset') }}
                </PxButton>
            </div>
        </SettingsRow>
    </SettingsSection>

    <SettingsSection :title="t('settings.keybindings.hotzone')">
        <SettingsRow
            :label="t('settings.keybindings.hotzoneEnabled')"
            :hint="t('settings.keybindings.hotzoneEnabledHint')"
        >
            <PxSwitch
                v-model="hotzoneEnabled"
                :aria-label="t('settings.keybindings.hotzoneEnabled')"
            />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.keybindings.stepPx')"
            :hint="t('settings.keybindings.stepPxHint')"
            :disabled-reason="
                keybindings.wsadHotzone.enabled ? '' : t('settings.keybindings.hotzoneOff')
            "
            control="grow"
        >
            <div class="bindings__slider">
                <PxSlider
                    v-model="stepPx"
                    :min="KEYBINDINGS_MIN_STEP_PX"
                    :max="KEYBINDINGS_MAX_STEP_PX"
                    :step="1"
                    :disabled="!keybindings.wsadHotzone.enabled"
                />
                <span class="bindings__value">{{ stepPx }}</span>
            </div>
        </SettingsRow>
        <div class="bindings__actions">
            <PxButton :disabled="!dirty" @click="restoreOpen = true">
                {{ t('settings.keybindings.restore') }}
            </PxButton>
        </div>
    </SettingsSection>

    <PxDialog
        :open="restoreOpen"
        :title="t('settings.keybindings.restore')"
        :ok-text="t('common.confirm')"
        :cancel-text="t('common.cancel')"
        @confirm="restoreDefaults"
        @cancel="restoreOpen = false"
    >
        <p class="bindings__dialog-text">{{ t('settings.keybindings.restoreConfirm') }}</p>
    </PxDialog>
</template>

<style scoped>
.bindings__keys {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: var(--px-space-8);
}

/* 键帽：等宽字号让不同键名长度对齐，捕获态只换颜色与描边。 */
.bindings__key {
    box-sizing: border-box;
    display: inline-flex;
    min-width: var(--px-space-40);
    height: var(--px-control-h-sm);
    align-items: center;
    justify-content: center;
    padding-inline: var(--px-space-8);
    border: 1px solid var(--px-color-border-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-1);
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
}

.bindings__key--capturing {
    border-color: var(--px-color-brand);
    color: var(--px-color-brand);
}

.bindings__slider {
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    gap: var(--px-space-12);
    min-width: 0;
}

/* 滑杆内部轨道全部绝对定位，没有内在宽度；作为 flex 子项必须显式伸展，否则宽度塌成 0。 */
.bindings__slider :deep(.ant-slider) {
    min-width: 0;
    flex: 1 1 auto;
}

.bindings__value {
    min-width: var(--px-space-40);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    text-align: end;
}

.bindings__actions {
    display: flex;
    justify-content: flex-end;
}

.bindings__dialog-text {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-normal);
}
</style>
