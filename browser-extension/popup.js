const pathInput = document.getElementById('pathInput');
const browseBtn = document.getElementById('browseBtn');
const saveBtn = document.getElementById('saveBtn');

browseBtn.dataset.defaultText = browseBtn.innerText;
saveBtn.dataset.defaultText = saveBtn.innerText;

document.addEventListener('DOMContentLoaded', () => {
  chrome.storage.local.get(['customSavePath'], (result) => {
    if (result.customSavePath) {
      pathInput.value = result.customSavePath;
    }
  });
});

browseBtn.addEventListener('click', async () => {
  setButtonState(browseBtn, '连接中...');
  try {
    const response = await fetch('http://127.0.0.1:5000/select_folder');
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data = await response.json();
    if (data.path) {
      pathInput.value = data.path;
    }
    setButtonState(browseBtn, browseBtn.dataset.defaultText);
  } catch (error) {
    console.error('无法连接本地引擎:', error);
    setButtonState(browseBtn, '引擎离线');
    window.setTimeout(() => setButtonState(browseBtn, browseBtn.dataset.defaultText), 1200);
  }
});

saveBtn.addEventListener('click', () => {
  const path = pathInput.value.trim();
  chrome.storage.local.set({ customSavePath: path }, () => {
    setButtonState(saveBtn, '主阵地已锁定！');
    window.setTimeout(() => setButtonState(saveBtn, saveBtn.dataset.defaultText), 1200);
  });
});

function setButtonState(button, text) {
  button.innerText = text;
}
