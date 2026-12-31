<script setup lang="ts">
import { ref } from 'vue'
import PxButton from '../design-system/components/PxButton.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxPageHeader from '../design-system/components/PxPageHeader.vue'
import { t } from '../util/i18n'
import { resetScrollTop, useNavHome } from '../util/use-nav-home'

/**
 * 开源许可证页面。
 *
 * 从设置「关于与系统」进入，集中展示 Electron 与其它开源项目的许可证信息；
 * 关于页不再重复许可证正文，避免两处内容不同步。
 */
const emit = defineEmits<{
    /** 返回设置页 */
    back: []
}>()

/** 许可证页整页滚动容器：侧栏回到首页时复位到顶部。 */
const pageRef = ref<HTMLElement | null>(null)

// 侧栏点击时若仍停在许可证页，同样回到页面顶部。
useNavHome({
    view: 'license',
    reset: () => resetScrollTop(() => pageRef.value),
})

/** 许可证条目。 */
interface LicenseEntry {
    /** 项目名 */
    name: string
    /** 版本或适用组件 */
    component: string
    /** SPDX 标识与链接 */
    license: string
    /** 链接 */
    url: string
}

/** 运行时与主要依赖。 */
const entries: LicenseEntry[] = [
    {
        name: 'Electron',
        component: t('license.entry.desktop'),
        license: 'MIT',
        url: 'https://github.com/electron/electron/blob/main/LICENSE',
    },
    {
        name: 'Chromium',
        component: t('license.entry.renderer'),
        license: 'BSD-3-Clause and third-party licenses',
        url: 'https://chromium.googlesource.com/chromium/src/+/main/LICENSE',
    },
    {
        name: 'Node.js',
        component: t('license.entry.main'),
        license: 'MIT',
        url: 'https://github.com/nodejs/node/blob/main/LICENSE',
    },
    {
        name: 'Vue.js',
        component: t('license.entry.framework'),
        license: 'MIT',
        url: 'https://github.com/vuejs/core/blob/main/LICENSE',
    },
    {
        name: 'Antdv Next',
        component: t('license.entry.components'),
        license: 'MIT',
        url: 'https://github.com/antdv-next/antdv-next',
    },
    {
        name: 'pino',
        component: t('license.entry.logging'),
        license: 'MIT',
        url: 'https://github.com/pinojs/pino/blob/main/LICENSE',
    },
    {
        name: 'FFmpeg',
        component: t('license.entry.video'),
        license: 'LGPL-2.1-or-later (dynamic linking)',
        url: 'https://ffmpeg.org/legal.html',
    },
    {
        name: 'HarmonyOS Sans',
        component: t('license.entry.font'),
        license: 'SIL Open Font License 1.1',
        url: 'https://developer.harmonyos.com/cn/docs/design/font-0000001157868583',
    },
]

/** MIT 许可证正文。 */
const mitText = `MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`
</script>

<template>
    <section ref="pageRef" class="license px-page-scroll">
        <PxPageHeader :title="t('license.title')" :subtitle="t('license.subtitle')">
            <template #actions>
                <PxButton size="small" @click="emit('back')">
                    <PxIcon name="back" :size="14" />
                    {{ t('common.back') }}
                </PxButton>
            </template>
        </PxPageHeader>

        <article class="license__panel px-panel">
            <p class="license__statement">{{ t('license.statement') }}</p>
            <p class="license__note">{{ t('license.note') }}</p>
        </article>

        <article class="license__panel px-panel">
            <h2 class="license__heading">{{ t('license.components') }}</h2>
            <ul class="license__list">
                <li v-for="entry in entries" :key="entry.name" class="license__row">
                    <span class="license__name">{{ entry.name }}</span>
                    <span class="license__component">{{ entry.component }}</span>
                    <a class="license__link" :href="entry.url" target="_blank" rel="noreferrer">{{
                        entry.license
                    }}</a>
                </li>
            </ul>
        </article>

        <article class="license__panel px-panel">
            <h2 class="license__heading">{{ t('license.mitTitle') }}</h2>
            <pre class="license__text px-selectable">{{ mitText }}</pre>
        </article>

        <article class="license__panel px-panel">
            <h2 class="license__heading">{{ t('license.thirdParty') }}</h2>
            <p class="license__note">{{ t('license.thirdPartyNote') }}</p>
            <ul class="license__list">
                <li class="license__row license__row--plain">
                    <span class="license__name">Chromium / Node.js / V8</span>
                    <span class="license__component">{{ t('license.runtimeNotice') }}</span>
                </li>
                <li class="license__row license__row--plain">
                    <span class="license__name">FFmpeg</span>
                    <span class="license__component">{{ t('license.ffmpegNotice') }}</span>
                </li>
            </ul>
        </article>
    </section>
</template>

<style scoped>
.license {
    gap: var(--px-page-gap);
}

.license__panel {
    gap: var(--px-space-12);
    padding: var(--px-space-16);
}

.license__statement {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-16);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-relaxed);
}

.license__note {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}

.license__heading {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-medium);
}

.license__list {
    display: flex;
    margin: 0;
    padding: 0;
    flex-direction: column;
    gap: var(--px-space-4);
    list-style: none;
}

.license__row {
    display: grid;
    grid-template-columns: minmax(120px, 180px) minmax(0, 1fr) auto;
    align-items: baseline;
    gap: var(--px-space-12);
    padding-block: var(--px-space-8);
    border-block-end: 1px solid var(--px-color-border-subtle);
}

.license__row:last-child {
    border-block-end: 0;
}

.license__row--plain {
    grid-template-columns: minmax(120px, 180px) minmax(0, 1fr);
}

.license__name {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
}

.license__component {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.license__link {
    color: var(--px-color-brand);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-decoration: none;
}

.license__link:hover {
    text-decoration: underline;
}

.license__text {
    margin: 0;
    padding: var(--px-space-12);
    overflow-x: auto;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-family: ui-monospace, 'Cascadia Mono', Consolas, 'SFMono-Regular', monospace;
    font-size: var(--px-font-size-12);
    line-height: 1.6;
    white-space: pre-wrap;
}

@media (max-width: 599px) {
    .license__row,
    .license__row--plain {
        grid-template-columns: minmax(0, 1fr);
        gap: var(--px-space-2);
    }
}
</style>
