import { defineManifest } from '@crxjs/vite-plugin';
import pkg from './package.json' with { type: 'json' };

export default defineManifest({
  manifest_version: 3,
  name: 'Tab Volume Balancer',
  description: 'タブ単位のコンプレッサーで配信者の絶叫などの大きすぎる音を抑え、ミキサーで複数タブの音量を揃える',
  version: pkg.version,
  minimum_chrome_version: '116',
  action: {
    default_popup: 'src/popup/popup.html',
    default_title: 'Tab Volume Balancer',
  },
  background: {
    service_worker: 'src/background/service-worker.ts',
    type: 'module',
  },
  // webNavigation は、ミキサーの「別ページへ移動したらリセットする」設定で、pushState による
  // ページ内遷移 (history の URL の変更) も検知するために使う。
  permissions: ['tabCapture', 'offscreen', 'storage', 'activeTab', 'webNavigation'],
  web_accessible_resources: [
    {
      resources: ['src/offscreen/offscreen.html'],
      matches: ['<all_urls>'],
    },
  ],
});
