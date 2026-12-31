<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type {
    AlbumSummary,
    PixivConnectionMode,
    PixivConnectionTest,
    PixivStatus,
    Settings,
} from '../../../contracts'
import PxButton from '../../../design-system/components/PxButton.vue'
import PxDialog from '../../../design-system/components/PxDialog.vue'
import PxInput from '../../../design-system/components/PxInput.vue'
import PxSelect from '../../../design-system/components/PxSelect.vue'
import PxStatePanel from '../../../design-system/components/PxStatePanel.vue'
import PxSwitch from '../../../design-system/components/PxSwitch.vue'
import { listAlbums } from '../../../util/api/albums'
import {
    getPixivStatus,
    loginPixiv,
    loginPixivCode,
    logoutPixiv,
    setPixivConnection,
    testPixivConnection,
} from '../../api/pixiv'
import { getSettings, saveSettings } from '../../../util/api/settings'
import { t } from '../../../util/i18n'
import DirectoryField from '../../../components/DirectoryField.vue'
import SettingsPixivMaintenance from './SettingsPixivMaintenance.vue'
import SettingsRow from '../../../components/settings/SettingsRow.vue'
import SettingsSection from '../../../components/settings/SettingsSection.vue'
import SettingsTextField from '../../../components/settings/SettingsTextField.vue'
import { describeIpcError } from '../../../util/ipc-error'

/** 组件属性：Pixiv 登录与连接方式分区。 */
const props = defineProps<{
    /** 引擎是否就绪。 */
    ready: boolean
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 最新连接方式，同步回设置草稿。 */
    'connection-change': [connection: PixivConnectionMode]
    /**
     * 下载与收藏字段落盘后的整份设置。
     *
     * 父级据此把草稿对齐到已保存值，避免设置页稍后的自动保存用旧值把这里改回去。
     */
    'settings-sync': [settings: Settings]
}>()

/** 最新 Pixiv 状态；首次加载完成前为 null。 */
const status = ref<PixivStatus | null>(null)
/** 状态加载中。 */
const loading = ref(true)
/** 状态加载错误。 */
const loadError = ref<string | null>(null)
/** 是否已完成一次成功的状态加载。 */
const loaded = ref(false)
/** 刷新令牌输入。 */
const token = ref('')
/** 当前选择的连接方式。 */
const connection = ref<PixivConnectionMode>('proxy')
/** 连接测试进行中。 */
const testing = ref(false)
/** 连接方式持久化进行中。 */
const saving = ref(false)
/** 登录或退出进行中。 */
const submitting = ref(false)
/** 应用内 OAuth 授权窗口进行中。 */
const authorizing = ref(false)
/** 连接测试结果。 */
const testResult = ref<PixivConnectionTest | null>(null)
/** 连接更新的成功提示。 */
const notice = ref<string | null>(null)
/** 连接方式持久化错误。 */
const connectionError = ref<string | null>(null)
/** 登录或退出错误。 */
const formError = ref<string | null>(null)
/** 退出登录确认框。 */
const logoutOpen = ref(false)
/** 网络代理的当前状态，用于展示 Pixiv 与代理的联动结果。 */
const network = ref<Pick<Settings, 'proxyMode' | 'proxyScope'> | null>(null)

/**
 * 联动说明：Pixiv 连接方式会改写网络代理的模块开关，这里回显实际结果。
 *
 * @returns 说明文案与语气；无法判断时为 null
 */
const linkedNote = computed<{ text: string; tone: 'ok' | 'warn' } | null>(() => {
    const proxy = network.value
    if (!proxy) {
        return null
    }
    if (connection.value !== 'proxy') {
        return { text: t('pixiv.connectionLinked.direct'), tone: 'ok' }
    }
    if (proxy.proxyMode === 'none') {
        return { text: t('pixiv.connectionLinked.conflict'), tone: 'warn' }
    }
    return { text: t('pixiv.connectionLinked.proxy'), tone: 'ok' }
})

/**
 * 读取完整设置：联动说明与网络卡片共用同一份事实，下载与收藏字段也由此初始化。
 *
 * @returns 无
 */
async function loadSettings(): Promise<void> {
    try {
        const settings = await getSettings()
        network.value = { proxyMode: settings.proxyMode, proxyScope: settings.proxyScope }
        download.value = pickDownload(settings)
    } catch {
        // 读不到设置不影响 Pixiv 卡片的登录与连接功能，联动说明与下载区块直接隐藏。
        network.value = null
        download.value = null
    }
}

/** 是否已配置账号。 */
const configured = computed(() => status.value?.configured === true)

/** 下载与收藏区块涉及的设置字段子集。 */
type PixivDownloadSettings = Pick<
    Settings,
    | 'pixivDownloadTargetMode'
    | 'pixivDownloadAlbumId'
    | 'pixivDownloadDir'
    | 'pixivUgoiraToGif'
    | 'pixivAutoBookmarkAfterDownload'
    | 'pixivShowR18'
    | 'pixivBlurSensitive'
    | 'pixivHiddenTags'
    | 'pixivHiddenAuthors'
    | 'pixivHideAiWorks'
    | 'pixivImageHost'
>

/** 下载与收藏设置的本地副本；读取设置失败时为 null。 */
const download = ref<PixivDownloadSettings | null>(null)
/** 可选相册列表，供默认下载相册下拉使用。 */
const albums = ref<AlbumSummary[]>([])
/** 相册列表加载错误。 */
const albumsError = ref<string | null>(null)
/** 下载设置持久化进行中。 */
const downloadSaving = ref(false)
/** 下载设置持久化错误。 */
const downloadError = ref<string | null>(null)

/**
 * 写入队列：设置是读改写整份配置，并发写入会互相覆盖，因此串行执行。
 */
let saveQueue: Promise<void> = Promise.resolve()

/**
 * 从完整设置里挑出下载与收藏字段。
 *
 * @param settings 完整设置
 * @returns 下载与收藏字段子集
 */
function pickDownload(settings: Settings): PixivDownloadSettings {
    return {
        pixivDownloadTargetMode: settings.pixivDownloadTargetMode,
        pixivDownloadAlbumId: settings.pixivDownloadAlbumId,
        pixivDownloadDir: settings.pixivDownloadDir,
        pixivUgoiraToGif: settings.pixivUgoiraToGif,
        pixivAutoBookmarkAfterDownload: settings.pixivAutoBookmarkAfterDownload,
        pixivShowR18: settings.pixivShowR18,
        pixivBlurSensitive: settings.pixivBlurSensitive,
        pixivHiddenTags: settings.pixivHiddenTags,
        pixivHiddenAuthors: settings.pixivHiddenAuthors,
        pixivHideAiWorks: settings.pixivHideAiWorks,
        pixivImageHost: settings.pixivImageHost,
    }
}

/**
 * 读取可选相册列表。
 *
 * @returns 无
 */
async function loadAlbums(): Promise<void> {
    albumsError.value = null
    try {
        albums.value = (await listAlbums()).items
    } catch (caught) {
        albums.value = []
        albumsError.value = describeIpcError(caught, t('common.error'))
    }
}

/** 默认下载相册下拉选项；空值表示尚未选择。 */
const albumOptions = computed(() => [
    { label: t('settings.pixivDownloadAlbumNone'), value: '' },
    ...albums.value.map((album) => ({ label: album.name, value: String(album.id) })),
])

/** 下载位置模式：每次询问 / 固定文件夹 / 固定相册。 */
type DownloadTargetMode = Settings['pixivDownloadTargetMode']

/** 默认下载位置模式选项。 */
const targetModeOptions = computed(() => [
    { label: t('settings.pixivDownloadTargetAsk'), value: 'ask' },
    { label: t('settings.pixivDownloadTargetFolder'), value: 'folder' },
    { label: t('settings.pixivDownloadTargetAlbum'), value: 'album' },
])

/** 当前下载位置模式。 */
const targetMode = computed<DownloadTargetMode>({
    get: () => download.value?.pixivDownloadTargetMode ?? 'ask',
    set: (value: DownloadTargetMode) => {
        applyDownloadPatch({ pixivDownloadTargetMode: value })
    },
})

/** 当前模式是否已配置可用位置。 */
const targetReady = computed<boolean>(() => {
    const current = download.value
    if (!current) {
        return false
    }
    if (current.pixivDownloadTargetMode === 'ask') {
        return true
    }
    if (current.pixivDownloadTargetMode === 'folder') {
        return current.pixivDownloadDir.trim() !== ''
    }
    return current.pixivDownloadAlbumId !== null
})

/**
 * 切换默认下载位置模式。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onTargetModeChange(value: string): void {
    const next: DownloadTargetMode = value === 'folder' || value === 'album' ? value : 'ask'
    if (next === targetMode.value) {
        return
    }
    targetMode.value = next
}

/** 「动图转 GIF」开关。 */
const ugoiraToGif = computed<boolean>({
    get: () => download.value?.pixivUgoiraToGif ?? true,
    set: (value: boolean) => {
        applyDownloadPatch({ pixivUgoiraToGif: value })
    },
})

/** 「下载后自动收藏」开关。 */
const autoBookmark = computed<boolean>({
    get: () => download.value?.pixivAutoBookmarkAfterDownload ?? false,
    set: (value: boolean) => {
        applyDownloadPatch({ pixivAutoBookmarkAfterDownload: value })
    },
})

/** 「显示 R-18 作品」开关。 */
const showR18 = computed<boolean>({
    get: () => download.value?.pixivShowR18 ?? true,
    set: (value: boolean) => {
        applyDownloadPatch({ pixivShowR18: value })
    },
})

/** 「模糊敏感内容封面」开关。 */
const blurSensitive = computed<boolean>({
    get: () => download.value?.pixivBlurSensitive ?? true,
    set: (value: boolean) => {
        applyDownloadPatch({ pixivBlurSensitive: value })
    },
})

/**
 * 把逗号/换行分隔的输入拆成去空、去重的列表。
 *
 * @param value 输入文本
 * @returns 列表
 */
function splitList(value: string): string[] {
    const seen = new Set<string>()
    const items: string[] = []
    for (const part of value.split(/[,，\n]/)) {
        const text = part.trim()
        const key = text.toLowerCase()
        if (text.length === 0 || seen.has(key)) {
            continue
        }
        seen.add(key)
        items.push(text)
    }
    return items
}

/** 「屏蔽标签」输入：逗号分隔。 */
const hiddenTagsText = computed<string>({
    get: () => (download.value?.pixivHiddenTags ?? []).join(', '),
    set: (value: string) => {
        applyDownloadPatch({ pixivHiddenTags: splitList(value) })
    },
})

/** 「屏蔽作者」输入：逗号分隔的上游作者 ID。 */
const hiddenAuthorsText = computed<string>({
    get: () => (download.value?.pixivHiddenAuthors ?? []).join(', '),
    set: (value: string) => {
        applyDownloadPatch({ pixivHiddenAuthors: splitList(value) })
    },
})

/** 「隐藏 AI 作品」开关。 */
const hideAiWorks = computed<boolean>({
    get: () => download.value?.pixivHideAiWorks ?? false,
    set: (value: boolean) => {
        applyDownloadPatch({ pixivHideAiWorks: value })
    },
})

/** 自定义图片图床；空值表示只走官方 i.pximg.net。 */
const imageHost = computed<string>({
    get: () => download.value?.pixivImageHost ?? '',
    set: (value: string) => {
        applyDownloadPatch({ pixivImageHost: value })
    },
})

/**
 * 提交下载设置补丁：先更新本地副本，再排队持久化，失败时回读服务端值。
 *
 * @param patch 下载与收藏字段补丁
 * @returns 无
 */
function applyDownloadPatch(patch: Partial<PixivDownloadSettings>): void {
    if (!download.value) {
        return
    }
    download.value = { ...download.value, ...patch }
    saveQueue = saveQueue.then(() => persistDownload(patch))
}

/**
 * 把补丁并入最新配置后整份写回，避免覆盖其它分区刚改过的字段。
 *
 * @param patch 下载与收藏字段补丁
 * @returns 无
 */
async function persistDownload(patch: Partial<PixivDownloadSettings>): Promise<void> {
    downloadSaving.value = true
    downloadError.value = null
    try {
        const saved = await saveSettings({ ...(await getSettings()), ...patch })
        download.value = pickDownload(saved)
        emit('settings-sync', saved)
    } catch (caught) {
        downloadError.value = describeIpcError(caught, t('common.error'))
        try {
            // 保存失败时回读服务端值，避免界面停在未落盘的乐观状态。
            download.value = pickDownload(await getSettings())
        } catch {
            // 回读也失败时保留本地值，由错误提示告知用户保存未生效。
        }
    } finally {
        downloadSaving.value = false
    }
}

/**
 * 应用默认下载相册；空字符串表示不指定。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onAlbumChange(value: string): void {
    const albumId = value === '' ? 0 : Number(value)
    applyDownloadPatch({
        pixivDownloadAlbumId: Number.isInteger(albumId) && albumId > 0 ? albumId : null,
    })
}

/**
 * 选择默认下载文件夹。
 *
 * @returns 无
 */
async function pickDownloadDir(): Promise<void> {
    try {
        const directory = await window.picturex.app.pickDirectory()
        if (!directory) {
            return
        }
        applyDownloadPatch({ pixivDownloadDir: directory })
    } catch (caught) {
        downloadError.value = describeIpcError(caught, t('common.error'))
    }
}

/** 已登录账号昵称。 */
const accountName = computed(() => status.value?.userName ?? null)
/** 是否有连接相关操作在执行。 */
const busy = computed(() => testing.value || saving.value || submitting.value)

/** 连接方式选项。 */
const connectionOptions = computed(() => [
    { label: t('pixiv.connection.enhanced'), value: 'enhanced' },
    { label: t('pixiv.connection.direct'), value: 'direct' },
    { label: t('pixiv.connection.proxy'), value: 'proxy' },
])

/** 连接测试结果文案；未测试时为 null。 */
const testMessage = computed(() => {
    const result = testResult.value
    if (!result) {
        return null
    }
    if (result.ok) {
        return t('pixiv.connectionOk', { ms: result.latencyMs })
    }
    return result.error
        ? `${t('pixiv.connectionFailed')}: ${result.error}`
        : t('pixiv.connectionFailed')
})

/**
 * 应用状态快照，并把连接方式同步到设置草稿。
 *
 * @param next 最新状态
 * @returns 无
 */
function applyStatus(next: PixivStatus): void {
    status.value = next
    connection.value = next.connection
    emit('connection-change', next.connection)
}

/**
 * 读取 Pixiv 状态。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    loading.value = true
    loadError.value = null
    try {
        applyStatus(await getPixivStatus())
        await Promise.all([loadSettings(), loadAlbums()])
        loaded.value = true
    } catch (caught) {
        loadError.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/**
 * 判断下拉框原始值是否为连接方式。
 *
 * @param value 下拉框原始值
 * @returns 是否为连接方式
 */
function isConnectionMode(value: string): value is PixivConnectionMode {
    return value === 'proxy' || value === 'direct' || value === 'enhanced'
}

/**
 * 应用连接方式；已登录时立即持久化。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onConnectionChange(value: string): void {
    if (!isConnectionMode(value) || value === connection.value) {
        return
    }
    connection.value = value
    testResult.value = null
    notice.value = null
    connectionError.value = null
    formError.value = null
    if (configured.value) {
        void saveConnection()
    }
}

/**
 * 持久化连接方式，失败时回滚。
 *
 * @returns 无
 */
async function saveConnection(): Promise<void> {
    if (saving.value) {
        return
    }
    const previous = status.value?.connection ?? 'proxy'
    saving.value = true
    notice.value = null
    connectionError.value = null
    try {
        applyStatus(await setPixivConnection(connection.value))
        // 引擎会按联动规则改写代理设置，重新读取才能显示真实结果。
        await loadSettings()
        notice.value = t('pixiv.connectionChanged')
    } catch (caught) {
        connection.value = previous
        connectionError.value = describeIpcError(caught, t('pixiv.connectionFailed'))
    } finally {
        saving.value = false
    }
}

/**
 * 测试当前连接方式并展示延迟或错误。
 *
 * @returns 无
 */
async function testConnection(): Promise<void> {
    if (testing.value) {
        return
    }
    testing.value = true
    testResult.value = null
    try {
        testResult.value = await testPixivConnection(connection.value)
    } catch (caught) {
        testResult.value = {
            ok: false,
            connection: connection.value,
            latencyMs: 0,
            error: describeIpcError(caught, t('pixiv.connectionFailed')),
        }
    } finally {
        testing.value = false
    }
}

/**
 * 打开系统浏览器，用 OAuth PKCE 登录。
 *
 * @returns 无
 */
async function authorizeLogin(): Promise<void> {
    if (authorizing.value) {
        return
    }
    authorizing.value = true
    formError.value = null
    try {
        const result = await window.picturex.app.authorizePixiv()
        if (!result) {
            formError.value = t('pixiv.authorizeCanceled')
            return
        }
        applyStatus(await loginPixivCode(result.code, result.verifier, connection.value))
        testResult.value = null
        notice.value = null
        connectionError.value = null
        token.value = ''
    } catch (caught) {
        formError.value = describeIpcError(caught, t('pixiv.loginFailed'))
    } finally {
        authorizing.value = false
    }
}

/**
 * 取消等待中的浏览器授权。
 *
 * @returns 无
 */
async function cancelAuthorize(): Promise<void> {
    await window.picturex.app.cancelPixivAuthorize()
}

/**
 * 用刷新令牌登录。
 *
 * @returns 无
 */
async function submitLogin(): Promise<void> {
    if (!token.value.trim()) {
        formError.value = t('pixiv.loginFailed')
        return
    }
    submitting.value = true
    formError.value = null
    try {
        applyStatus(await loginPixiv(token.value.trim(), connection.value))
        testResult.value = null
        notice.value = null
        connectionError.value = null
        token.value = ''
    } catch (caught) {
        formError.value = describeIpcError(caught, t('pixiv.loginFailed'))
    } finally {
        submitting.value = false
    }
}

/**
 * 退出登录并清除本地凭据。
 *
 * @returns 无
 */
async function submitLogout(): Promise<void> {
    if (submitting.value) {
        return
    }
    submitting.value = true
    formError.value = null
    try {
        applyStatus(await logoutPixiv())
        logoutOpen.value = false
        testResult.value = null
        notice.value = null
        connectionError.value = null
        token.value = ''
    } catch (caught) {
        formError.value = describeIpcError(caught, t('common.error'))
    } finally {
        submitting.value = false
    }
}

watch(
    () => props.ready,
    (ready) => {
        if (ready && !loaded.value) {
            void load()
        }
    },
    { immediate: true },
)
</script>

<template>
    <SettingsSection :title="t('settings.pixiv')" wide>
        <PxStatePanel v-if="loading" tone="loading" :title="t('common.loading')" />
        <PxStatePanel
            v-else-if="loadError"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="loadError"
            @retry="load"
        />
        <template v-else>
            <SettingsRow
                :label="t('pixiv.connection')"
                :hint="t('pixiv.connection.hint')"
                control="grow"
            >
                <PxSelect
                    :model-value="connection"
                    :options="connectionOptions"
                    :max-width="220"
                    :disabled="busy"
                    @update:model-value="onConnectionChange"
                />
                <PxButton :loading="testing" :disabled="busy" @click="testConnection">
                    {{ t('pixiv.connectionTest') }}
                </PxButton>
            </SettingsRow>
            <p
                v-if="testMessage"
                class="pixiv__message"
                :class="testResult?.ok ? 'pixiv__ok' : 'pixiv__error'"
                :role="testResult?.ok ? 'status' : 'alert'"
            >
                {{ testMessage }}
            </p>
            <p
                v-if="linkedNote"
                class="pixiv__message"
                :class="linkedNote.tone === 'warn' ? 'pixiv__error' : 'pixiv__link'"
                :role="linkedNote.tone === 'warn' ? 'alert' : 'status'"
            >
                {{ linkedNote.text }}
            </p>
            <p v-if="notice" class="pixiv__message pixiv__ok" role="status">{{ notice }}</p>
            <p v-if="connectionError" class="pixiv__message pixiv__error" role="alert">
                {{ connectionError }}
            </p>

            <template v-if="configured">
                <SettingsRow :label="t('settings.pixivAccount')">
                    <span class="pixiv__account">{{ accountName ?? t('pixiv.loggedIn') }}</span>
                </SettingsRow>
                <p
                    v-if="status?.credentialStorage === 'plaintext'"
                    class="pixiv__message pixiv__error"
                    role="alert"
                >
                    {{ t('pixiv.plaintextToken') }}
                </p>
                <p v-if="formError" class="pixiv__message pixiv__error" role="alert">
                    {{ formError }}
                </p>
                <div class="pixiv__actions">
                    <PxButton :loading="authorizing" @click="authorizeLogin">
                        {{ t('pixiv.authorize') }}
                    </PxButton>
                    <PxButton v-if="authorizing" @click="cancelAuthorize">
                        {{ t('pixiv.authorizeCancel') }}
                    </PxButton>
                    <PxButton :loading="submitting" @click="logoutOpen = true">
                        {{ t('pixiv.logout') }}
                    </PxButton>
                </div>
            </template>

            <template v-else>
                <SettingsRow :label="t('pixiv.authorize')" :hint="t('pixiv.authorizeHint')">
                    <PxButton type="primary" :loading="authorizing" @click="authorizeLogin">
                        {{ t('pixiv.authorize') }}
                    </PxButton>
                    <PxButton v-if="authorizing" @click="cancelAuthorize">
                        {{ t('pixiv.authorizeCancel') }}
                    </PxButton>
                </SettingsRow>
                <SettingsRow :label="t('pixiv.tokenOptional')" control="grow">
                    <PxInput
                        v-model="token"
                        class="pixiv__input"
                        type="password"
                        :placeholder="t('pixiv.tokenPlaceholder')"
                        :disabled="submitting"
                    />
                </SettingsRow>
                <p v-if="formError" class="pixiv__message pixiv__error" role="alert">
                    {{ formError }}
                </p>
                <div class="pixiv__actions">
                    <PxButton type="primary" :loading="submitting" @click="submitLogin">
                        {{ t('pixiv.login') }}
                    </PxButton>
                </div>
            </template>
        </template>

        <PxDialog
            :open="logoutOpen"
            :title="t('pixiv.logout')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="submitting"
            @confirm="submitLogout"
            @cancel="logoutOpen = false"
        >
            <p class="pixiv__message">{{ t('pixiv.logoutConfirm') }}</p>
        </PxDialog>
    </SettingsSection>

    <SettingsSection v-if="download" :title="t('settings.pixivDownload')" wide>
        <p v-if="downloadError" class="pixiv__message pixiv__error" role="alert">
            {{ downloadError }}
        </p>

        <SettingsRow
            :label="t('settings.pixivDownloadTarget')"
            :hint="t('settings.pixivDownloadTargetHint')"
            control="grow"
        >
            <PxSelect
                :model-value="targetMode"
                :options="targetModeOptions"
                :max-width="260"
                :disabled="downloadSaving"
                @update:model-value="onTargetModeChange"
            />
        </SettingsRow>

        <template v-if="targetMode === 'album'">
            <SettingsRow
                :label="t('settings.pixivDownloadAlbum')"
                :hint="t('settings.pixivDownloadAlbumHint')"
                control="grow"
            >
                <PxSelect
                    :model-value="
                        download.pixivDownloadAlbumId === null
                            ? ''
                            : String(download.pixivDownloadAlbumId)
                    "
                    :options="albumOptions"
                    :max-width="260"
                    :disabled="downloadSaving"
                    @update:model-value="onAlbumChange"
                />
            </SettingsRow>
            <p v-if="albumsError" class="pixiv__message pixiv__error" role="alert">
                {{ albumsError }}
            </p>
            <p v-if="!targetReady" class="pixiv__message pixiv__link" role="status">
                {{ t('settings.pixivDownloadNeedAlbum') }}
            </p>
        </template>

        <template v-else-if="targetMode === 'folder'">
            <SettingsRow
                :label="t('settings.pixivDownloadDir')"
                :hint="t('settings.pixivDownloadDirHint')"
                control="grow"
            >
                <DirectoryField
                    :model-value="download.pixivDownloadDir"
                    :placeholder="t('settings.pixivDownloadDirEmpty')"
                    :disabled="downloadSaving"
                    :loading="downloadSaving"
                    :enter-button="t('settings.pixivDownloadDirPick')"
                    @update:model-value="applyDownloadPatch({ pixivDownloadDir: $event })"
                    @pick="pickDownloadDir"
                />
            </SettingsRow>
            <p v-if="!targetReady" class="pixiv__message pixiv__link" role="status">
                {{ t('settings.pixivDownloadNeedTarget') }}
            </p>
        </template>

        <p v-else class="pixiv__message pixiv__link" role="status">
            {{ t('settings.pixivDownloadAskHint') }}
        </p>

        <SettingsRow
            :label="t('settings.pixivUgoiraToGif')"
            :hint="t('settings.pixivUgoiraToGifHint')"
        >
            <PxSwitch
                v-model="ugoiraToGif"
                :disabled="downloadSaving"
                :aria-label="t('settings.pixivUgoiraToGif')"
            />
        </SettingsRow>

        <SettingsRow :label="t('settings.pixivShowR18')" :hint="t('settings.pixivShowR18Hint')">
            <PxSwitch
                v-model="showR18"
                :disabled="downloadSaving"
                :aria-label="t('settings.pixivShowR18')"
            />
        </SettingsRow>

        <SettingsRow
            :label="t('settings.pixivBlurSensitive')"
            :hint="t('settings.pixivBlurSensitiveHint')"
        >
            <PxSwitch
                v-model="blurSensitive"
                :disabled="downloadSaving"
                :aria-label="t('settings.pixivBlurSensitive')"
            />
        </SettingsRow>

        <SettingsRow
            :label="t('settings.pixivHiddenTags')"
            :hint="t('settings.pixivHiddenTagsHint')"
        >
            <SettingsTextField
                v-model="hiddenTagsText"
                :placeholder="t('settings.pixivHiddenTagsPlaceholder')"
                :disabled="downloadSaving"
                :max-width="360"
            />
        </SettingsRow>

        <SettingsRow
            :label="t('settings.pixivHiddenAuthors')"
            :hint="t('settings.pixivHiddenAuthorsHint')"
        >
            <SettingsTextField
                v-model="hiddenAuthorsText"
                :placeholder="t('settings.pixivHiddenAuthorsPlaceholder')"
                :disabled="downloadSaving"
                :max-width="360"
            />
        </SettingsRow>

        <SettingsRow
            :label="t('settings.pixivHideAiWorks')"
            :hint="t('settings.pixivHideAiWorksHint')"
        >
            <PxSwitch
                v-model="hideAiWorks"
                :disabled="downloadSaving"
                :aria-label="t('settings.pixivHideAiWorks')"
            />
        </SettingsRow>

        <SettingsRow :label="t('settings.pixivImageHost')" :hint="t('settings.pixivImageHostHint')">
            <SettingsTextField
                v-model="imageHost"
                :placeholder="t('settings.pixivImageHostPlaceholder')"
                :disabled="downloadSaving"
                :max-width="360"
            />
        </SettingsRow>

        <SettingsRow
            :label="t('settings.pixivAutoBookmark')"
            :hint="t('settings.pixivAutoBookmarkHint')"
        >
            <PxSwitch
                v-model="autoBookmark"
                :disabled="downloadSaving"
                :aria-label="t('settings.pixivAutoBookmark')"
            />
        </SettingsRow>
    </SettingsSection>

    <SettingsPixivMaintenance @changed="load" />
</template>

<style scoped>
.pixiv__ok {
    color: var(--px-color-success-fg);
}

.pixiv__error {
    color: var(--px-color-danger-fg);
}

.pixiv__link {
    color: var(--px-color-text-3);
}

.pixiv__message {
    margin: 0;
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.pixiv__account {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-medium);
}

/* 操作行间距由分区正文 gap 提供，不叠外边距，两处设置页密度一致。 */
.pixiv__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.pixiv__input {
    width: 260px;
    min-width: 0;
    max-width: 100%;
}

/* 默认文件夹行：路径占满剩余宽度，按钮按内容宽度贴在右侧。 */
.pixiv__path-row {
    display: flex;
    flex: 1 1 240px;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--px-space-8);
}

.pixiv__path {
    overflow: hidden;
    min-width: 0;
    flex: 1 1 200px;
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
    user-select: text;
}
</style>
