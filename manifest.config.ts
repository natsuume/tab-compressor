import { defineManifest } from '@crxjs/vite-plugin';
import pkg from './package.json' with { type: 'json' };

export default defineManifest({
  manifest_version: 3,
  name: 'Tab Volume Balancer',
  description: 'タブ単位のコンプレッサーで配信者の絶叫などの大きすぎる音を抑え、ミキサーで複数タブの音量を揃える',
  version: pkg.version,
  minimum_chrome_version: '116',
  // アイコンの PNG は public/icons/ に置き、public/ からの相対パスで参照する (ビルド後は dist/icons/)。
  // 元の SVG は assets/icons/ にあり、pnpm icons で PNG を作り直す。manifest のアイコンに SVG は使えない。
  icons: {
    16: 'icons/icon-16.png',
    32: 'icons/icon-32.png',
    48: 'icons/icon-48.png',
    128: 'icons/icon-128.png',
  },
  action: {
    default_popup: 'src/popup/popup.html',
    default_title: 'Tab Volume Balancer',
    default_icon: {
      16: 'icons/icon-16.png',
      32: 'icons/icon-32.png',
    },
  },
  background: {
    service_worker: 'src/background/service-worker.ts',
    type: 'module',
  },
  // キーボードショートカット。どちらも既定のキーは設定せず、ユーザーが chrome://extensions/shortcuts で割り当てる。
  // - _execute_action: popup を開く (アイコンのクリックと同じ)
  // - toggle-compressor: popup を開かずにタブのコンプレッサーを ON / OFF する
  //   (src/background/toggle-shortcut-and-menu.ts の TOGGLE_COMMAND_NAME と一致させる)
  // どちらの操作もそのタブに activeTab を付与するので、tabCapture でキャプチャを始められる。
  commands: {
    _execute_action: {},
    'toggle-compressor': {
      description: 'このタブのコンプレッサーを ON / OFF する',
    },
  },
  // webNavigation は、ミキサーの「別ページへ移動したらリセットする」設定で、pushState による
  // ページ内遷移 (history の URL の変更) も検知するために使う。
  // contextMenus は、popup を開かずにタブのコンプレッサーを ON / OFF する右クリックメニューに使う。
  permissions: ['tabCapture', 'offscreen', 'storage', 'activeTab', 'webNavigation', 'contextMenus'],
  web_accessible_resources: [
    {
      resources: ['src/offscreen/offscreen.html'],
      matches: ['<all_urls>'],
    },
  ],
});
