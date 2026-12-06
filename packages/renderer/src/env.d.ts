import type { PictureXApi } from '@picturex/contracts'

declare global {
    interface Window {
        readonly picturex: PictureXApi
    }
}

export {}
