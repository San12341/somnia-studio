import React from 'react'
import { IconDownload } from '@tabler/icons-react'
import { isHttpAssetUrl } from './homeComposerModel'
import { BROKEN_MEDIA_PLACEHOLDER, useMediaSource, useVideoPoster } from './useMediaSource'
import { downloadUrl } from '../utils/download'
import { toast } from '../ui/toast'

type MediaAsset = { type: string | null; url: string; thumbnailUrl?: string | null; title?: string | null }

export const MEDIA_EXPIRY_HINT = '媒体链接限时有效，请尽快下载保存'

function HomeImage({ asset }: { asset: MediaAsset }): JSX.Element {
  const image = useMediaSource(asset.url, BROKEN_MEDIA_PLACEHOLDER)
  return (
    <a href={asset.url} target="_blank" rel="noreferrer">
      <img src={image.source} alt={asset.title || '生成图像'} loading="lazy" onError={image.onError} />
    </a>
  )
}

function HomeVideo({ asset }: { asset: MediaAsset }): JSX.Element {
  const poster = useVideoPoster(asset.thumbnailUrl)
  return <video src={asset.url} poster={poster} preload="metadata" controls playsInline />
}

function downloadLabel(type: string | null): string {
  return type === 'video' ? '下载视频' : '下载图片'
}

export function HomeMedia({ assets }: { assets: readonly MediaAsset[] }): JSX.Element | null {
  const viewable = assets.filter((asset) => isHttpAssetUrl(asset.url))
  if (!viewable.length) return null
  const hasDownloadable = viewable.some((asset) => asset.type === 'image' || asset.type === 'video')
  return (
    <div className="somnia-media">
      {viewable.map((asset) => {
        const downloadable = asset.type === 'image' || asset.type === 'video'
        return (
          <div key={asset.url} className="somnia-media__item">
            {asset.type === 'video' ? <HomeVideo asset={asset} /> : null}
            {asset.type === 'audio' ? <audio src={asset.url} preload="none" controls /> : null}
            {asset.type === 'image' ? <HomeImage asset={asset} /> : null}
            {downloadable ? (
              <button
                type="button"
                className="somnia-media__download"
                aria-label={downloadLabel(asset.type)}
                onClick={() => {
                  void downloadUrl({ url: asset.url }).catch((reason: unknown) => {
                    toast(reason instanceof Error ? reason.message : '下载失败，请稍后重试', 'error')
                  })
                }}
              >
                <IconDownload size={14} stroke={1.9} aria-hidden="true" />下载
              </button>
            ) : null}
          </div>
        )
      })}
      {hasDownloadable ? <p className="somnia-media__hint">{MEDIA_EXPIRY_HINT}</p> : null}
    </div>
  )
}
