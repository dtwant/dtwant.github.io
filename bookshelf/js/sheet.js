/* 汎用ボトムシート。backdrop クリック / × / Esc で閉じる。
   options.dismissible === false の時は閉じる手段を無効化する（初回の読み手選択など、
   選択完了まで閉じられては困る場面用）。 */
export function openSheet(html, label, options = {}) {
  const dismissible = options.dismissible !== false;
  const root = document.getElementById("sheetRoot");
  root.innerHTML = "";
  const backdrop = document.createElement("div");
  backdrop.className = "sheet-backdrop";
  const sheet = document.createElement("div");
  sheet.className = "sheet";
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  if (label) sheet.setAttribute("aria-label", label);
  sheet.innerHTML = (dismissible ? `<button type="button" class="sheet-close" aria-label="閉じる">×</button>` : "") + html;
  root.append(backdrop, sheet);
  const close = () => {
    root.innerHTML = "";
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => { if (e.key === "Escape" && dismissible) close(); };
  document.addEventListener("keydown", onKey);
  if (dismissible) {
    backdrop.addEventListener("click", close);
    sheet.querySelector(".sheet-close").addEventListener("click", close);
  }
  const first = sheet.querySelector("textarea, input, button:not(.sheet-close)");
  if (first) first.focus();
  return { el: sheet, close };
}

export function toast(message, ms = 3200) {
  // リーダー表示中は、紙面の上に浮くピルにせず、上部バーの直下に帯として出す（ラウンド6）。
  // 紙面をまたぐ浮遊部品を置かないための配置変更で、意味（短い通知・自動で消える）は変えない。
  // ただしシートが開いている間は帯が背景幕の裏に潜るため、通常のピル（前面）で出す（Neon r6 指摘）。
  const reader = document.getElementById("reader");
  const sheetOpen = !!document.querySelector("#sheetRoot .sheet");
  if (reader && !reader.hidden && !sheetOpen) {
    reader.querySelectorAll(".toast-reader").forEach((n) => n.remove());
    const el = document.createElement("div");
    el.className = "toast toast-reader";
    el.setAttribute("role", "status");
    el.textContent = message;
    reader.appendChild(el);
    setTimeout(() => { if (el.parentNode) el.remove(); }, ms);
    return;
  }
  const root = document.getElementById("toastRoot");
  root.innerHTML = "";
  const el = document.createElement("div");
  el.className = "toast";
  el.setAttribute("role", "status");
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => { if (el.parentNode) el.remove(); }, ms);
}
