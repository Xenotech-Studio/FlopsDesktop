const statusText = document.getElementById('status');
async function run(start) {
  for (const button of document.querySelectorAll('button')) button.disabled = true;
  try {
    if (start) await window.flopsCore.runtimeStart();
    const state = await window.flopsCore.networkContinue();
    statusText.textContent = state.error || '';
  } catch (error) { statusText.textContent = error.message; }
  finally { for (const button of document.querySelectorAll('button')) button.disabled = false; }
}
document.getElementById('retry').onclick = () => run(false);
document.getElementById('start').onclick = () => run(true);
window.flopsCore.networkGet().then(state => { statusText.textContent = state.error || ''; }).catch(error => { statusText.textContent = error.message; });
