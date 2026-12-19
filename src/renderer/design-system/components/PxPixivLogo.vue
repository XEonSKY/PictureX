<script setup lang="ts">
/**
 * Pixiv 品牌标识（2025 版）。
 *
 * 取官方字标里的「p」字形单独作为方形图标：单色、纯色填充，颜色由 CSS 的 color 决定
 * （默认取品牌色 Token），因此在深浅主题、徽标、导航与工具栏上都能就地变色，
 * 不再固定「蓝底白字」的两种颜色。
 */
withDefaults(
    defineProps<{
        /** 边长（像素） */
        size?: number
        /**
         * 覆盖填充色。
         *
         * 缺省用品牌色 Token；传 `currentColor` 时跟随所在文字颜色，
         * 需要与相邻图标同色时用它。
         */
        color?: string
    }>(),
    { size: 16, color: '' },
)

/** 官方字标中的「p」字形路径，视口已归一化为正方形。 */
const glyph =
    'M0.000662555 28.4229C0.000662555 28.7417 0.258914 29 0.577781 29H4.04428C4.36315 29 4.6214 28.7417 4.6214 28.4229V25.2702C6.08945 26.1706 7.81639 26.6896 9.66456 26.6896C15.002 26.6896 19.3285 22.3631 19.3285 17.0257C19.3285 11.6883 15.002 7.36182 9.66456 7.36182C7.39397 7.36182 5.30839 8.14667 3.65848 9.4575L2.48088 7.62701C2.37481 7.46158 2.19169 7.36182 1.99532 7.36182H0.577149C0.258282 7.36182 3.05176e-05 7.62007 3.05176e-05 7.93894V28.4229H0.000662555ZM9.66519 22.0682C6.87999 22.0682 4.62203 19.8103 4.62203 17.0251C4.62203 14.2399 6.87999 11.9819 9.66519 11.9819C12.4504 11.9819 14.7084 14.2399 14.7084 17.0251C14.7084 19.8103 12.4504 22.0682 9.66519 22.0682Z'
</script>

<template>
    <svg
        class="pixiv-logo"
        :style="color ? { color } : undefined"
        :width="size"
        :height="size"
        viewBox="-1.082 6.28 23.8 23.8"
        aria-hidden="true"
        focusable="false"
    >
        <!-- 字形比视口窄 2.3，水平居中后左右留白一致。 -->
        <path class="pixiv-logo__glyph" transform="translate(1.155 0)" :d="glyph" />
    </svg>
</template>

<style scoped>
/* 单色方块图标：默认品牌蓝，父级覆盖 color 即可变色。 */
.pixiv-logo {
    display: inline-block;
    flex: 0 0 auto;
    color: var(--px-color-pixiv-brand);
    vertical-align: middle;
}

.pixiv-logo__glyph {
    fill: currentColor;
}
</style>
