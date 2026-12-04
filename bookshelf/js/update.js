/* アプリ更新の検知と安全な適用（ラウンド7: Codex 制作 client-update をモジュール化）。
   リーダー表示中は絶対にリロードしない。本棚が見えている時だけ更新トーストを出す。 */
/* client-update.js
 *
 * アプリ側で次の 2 関数を接続する:
 *   isBookshelfVisible() -> boolean
 *   showUpdateToast({ text, actionLabel, onAction, onDismiss }) -> void
 *
 * 本棚への画面遷移後に updateUI.onScreenChange() を呼ぶ。
 */

export function installUpdateUI({ isBookshelfVisible, showUpdateToast }) {
  if (!("serviceWorker" in navigator)) {
    return { onScreenChange() {} };
  }

  let registration = null;
  let waiting = null;
  let toastShown = false;
  let updateRequested = false;
  let reloadPending = false;
  let reloaded = false;

  function maybeReload() {
    if (!reloadPending || reloaded || !isBookshelfVisible()) return;
    reloaded = true;
    location.reload();
  }

  function maybeShow() {
    maybeReload();
    if (!waiting || toastShown || updateRequested || !isBookshelfVisible()) return;

    toastShown = true;
    showUpdateToast({
      text: "最新版があります",
      actionLabel: "更新",
      onAction() {
        toastShown = false;
        if (!isBookshelfVisible() || !waiting) return;
        updateRequested = true;
        waiting.postMessage({ type: "SKIP_WAITING" });
      },
      onDismiss() {
        toastShown = false;
      },
    });
  }

  function inspectWaiting() {
    waiting = registration?.waiting || null;
    if (waiting && navigator.serviceWorker.controller) maybeShow();
  }

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // 初回インストールや他タブの更新では自動リロードしない。
    if (!updateRequested) return;
    reloadPending = true;
    maybeReload();
  });

  navigator.serviceWorker.register("./sw.js").then(reg => {
    registration = reg;
    inspectWaiting();

    reg.addEventListener("updatefound", () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener("statechange", () => {
        if (worker.state === "installed") inspectWaiting();
      });
    });

    // 復帰時にも更新を確認する。
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        reg.update().catch(() => {});
        inspectWaiting();
      }
    });
  }).catch(error => {
    console.error("Service Worker registration failed:", error);
  });

  return { onScreenChange: maybeShow };
}
