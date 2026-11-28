// Loaded before the app (a plain script, so it runs even if the app's modules fail to load).
// If the app doesn't start — say a file from a newer release was mixed in after the phone's saved
// copy lost one — reload by itself as soon as the new release takes over, and otherwise offer a
// Reload button instead of a blank screen.
window.__mhBooted = false;
if (navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!window.__mhBooted) location.reload();
  });
}
setTimeout(() => {
  if (window.__mhBooted) return;
  const root = document.getElementById('root');
  if (!root || root.childElementCount) return;
  const box = document.createElement('div');
  box.className = 'card stack';
  box.setAttribute('role', 'alert');
  box.style.margin = '24px 16px';
  const p = document.createElement('p');
  p.textContent = 'Med Handoff didn’t start. This can happen while an update is being installed.';
  const btn = document.createElement('button');
  btn.className = 'btn primary big';
  btn.textContent = 'Reload';
  btn.addEventListener('click', async () => {
    try { await (await navigator.serviceWorker?.getRegistration())?.update(); } catch { /* offline */ }
    location.reload();
  });
  box.append(p, btn);
  root.append(box);
}, 8000);
