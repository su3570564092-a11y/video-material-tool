const TAB_OPEN_INTERVAL_MS = 1500;

function wait(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function isAllowedDouyinVideoUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:'
      && url.hostname === 'www.douyin.com'
      && /^\/video\/\d+\/?$/.test(url.pathname);
  } catch (error) {
    return false;
  }
}

async function openVideoTabs(urls) {
  const safeUrls = Array.isArray(urls) ? urls.filter(isAllowedDouyinVideoUrl) : [];
  let failed = 0;

  for (let index = 0; index < safeUrls.length; index += 1) {
    try {
      await chrome.tabs.create({ url: safeUrls[index], active: false });
    } catch (error) {
      failed += 1;
    }
    if (index < safeUrls.length - 1) {
      await wait(TAB_OPEN_INTERVAL_MS);
    }
  }

  return { opened: safeUrls.length - failed, failed };
}

// 监听来自内容脚本和离屏文档的通信
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'open_video_tabs') {
      openVideoTabs(message.urls)
        .then(sendResponse)
        .catch((error) => sendResponse({ opened: 0, failed: 0, error: error.message }));
      return true;
    } else if (message.action === 'close_current_tab') {
      if (!sender.tab || typeof sender.tab.id !== 'number') {
        sendResponse({ closed: false });
        return false;
      }
      chrome.tabs.remove(sender.tab.id)
        .then(() => sendResponse({ closed: true }))
        .catch(() => sendResponse({ closed: false }));
      return true;
    } else if (message.action === 'start_chunked_download') {
      // 接收网页指令，启动离屏文档并转发任务
      triggerOffscreenEngine(message.url, message.filename);
    } else if (message.action === 'execute_local_download') {
      // 接收离屏引擎拼合完毕的本地临时链接，唤起浏览器下载行为
      chrome.downloads.download({
        url: message.blobUrl,
        filename: message.filename,
        saveAs: false
      });
    }
  });
  
  // 检查并创建隐藏的离屏文档环境
  async function triggerOffscreenEngine(url, filename) {
    const existingContexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT']
    });
    
    if (existingContexts.length === 0) {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['BLOBS'],
        justification: '处理多线程视频切片与大型 Blob 内存合并'
      });
    }
    
    // 向离屏环境投递切片下载指令
    chrome.runtime.sendMessage({
      action: 'process_video_chunks',
      url: url,
      filename: filename
    });
  }
