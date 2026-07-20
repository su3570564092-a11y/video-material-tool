(() => {
  const BTN_OFFSET_KEY = `dlBtnOffset_${window.location.hostname}`;
  const PANEL_TOP_KEY = `panelTop_${window.location.hostname}`;
  const PANEL_LEFT_KEY = `panelLeft_${window.location.hostname}`;
  const DEFAULT_BTN_OFFSET = { dx: 10, dy: 10 };
  const DRAG_THRESHOLD = 6;
  const PROGRESS_POLL_MS = 800;

  const state = {
    videoOffset: { ...DEFAULT_BTN_OFFSET },
    currentActiveVideo: null,
    globalDownloadBtn: null,
    progressTimer: null,
    rafId: null,
    lastVideoScanAt: 0,
    videoObserver: null,
    domObserver: null,
    videoVisibility: new Map(),
    flashTimer: null,
    buttonDrag: {
      active: false,
      moved: false,
      startX: 0,
      startY: 0,
      initialDx: 0,
      initialDy: 0,
      suppressNextClick: false
    },
    latestDouyinUrl: '',
    videoIdMap: new Map(),
    recognizedVideos: []
  };

  bootstrap();

  function bootstrap() {
    injectNetworkInterceptor();
    chrome.storage.local.get([BTN_OFFSET_KEY], (result) => {
      const savedOffset = result[BTN_OFFSET_KEY];
      if (savedOffset && Number.isFinite(savedOffset.dx) && Number.isFinite(savedOffset.dy)) {
        state.videoOffset = savedOffset;
      }

      const initUI = () => {
        if (window !== window.top) return;
        if (!document.body) {
          window.setTimeout(initUI, 100);
          return;
        }
        injectFloatingPanel();
        injectVideoListPanel();
        initSingleDownloadButton();
        initAutoTracker();
        startSyncLoop();
        refreshProgress();
        window.setInterval(injectInlineButtons, 1000);
      };

      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initUI);
        // Fallback in case DOMContentLoaded was missed
        window.setTimeout(initUI, 3000);
      } else {
        initUI();
      }
    });
  }

  function injectNetworkInterceptor() {
    // 拦截器代码已移至 interceptor.js，由 manifest.json 以 world: "MAIN" 直接注入页面上下文
    // 此处仅保留 ISOLATED world 侧的消息桥接监听

    const handleMeta = (d) => {
      if (d.title) state.videoIdMap.set(d.title.trim(), d.video_id);
      if (d.image) {
        try {
          const u = new URL(d.image);
          state.videoIdMap.set(u.pathname, d.video_id);
        } catch (e) {
          state.videoIdMap.set(d.image.split('?')[0], d.video_id);
        }
      }
      // 同时存储 video_url 以便下载时直接使用
      if (d.video_url) {
        state.videoIdMap.set('url_' + d.video_id, d.video_url);
      }
      if (d.publish_time) {
        const dt = new Date(d.publish_time * 1000);
        const timeStr = `${String(dt.getMonth() + 1).padStart(2, '0')}/${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
        if (d.title) {
          state.videoIdMap.set(d.title.trim() + '||' + timeStr, d.video_id);
        }
      }

      if (!state.recognizedVideos.some(v => v.video_id === d.video_id)) {
        state.recognizedVideos.push({
          video_id: d.video_id,
          author_id: d.author_id,
          title: d.title || '未知标题',
          video_url: d.video_url || ''
        });
        refreshVideoList();
      }
    };

    window.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'DORAMI_VIDEO_URL') {
        state.latestDouyinUrl = event.data.url;
      } else if (event.data && event.data.type === 'DORAMI_VIDEO_URL_KEYED') {
        // 按 aweme_id 精确存储 URL，避免下载到错误的视频
        if (event.data.aweme_id && event.data.url) {
          state.videoIdMap.set('url_' + event.data.aweme_id, event.data.url);
        }
        // 同时更新 latestDouyinUrl 作为兜底
        if (event.data.url) {
          state.latestDouyinUrl = event.data.url;
        }
      } else if (event.data && event.data.type === 'DORAMI_VIDEO_META') {
        handleMeta(event.data);
      }
    });

    document.addEventListener('DORAMI_VIDEO_META_EVENT', (event) => {
      try {
        const payload = JSON.parse(event.detail);
        handleMeta(payload);
      } catch (e) { }
    });
  }

  function injectFloatingPanel() {
    if (document.getElementById('dorami-floating-panel')) {
      return;
    }

    const panel = document.createElement('div');
    panel.id = 'dorami-floating-panel';
    panel.style.cssText = `
      position: fixed;
      width: 280px;
      background: #ffffff;
      border: 2px solid #ff2a4d;
      border-radius: 8px;
      padding: 15px;
      z-index: 9999999;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
      font-family: sans-serif;
    `;

    const defaultTop = `${Math.max(window.innerHeight - 480, 20)}px`;
    const defaultLeft = '20px';

    chrome.storage.local.get([PANEL_TOP_KEY, PANEL_LEFT_KEY], (result) => {
      panel.style.top = result[PANEL_TOP_KEY] || defaultTop;
      panel.style.left = result[PANEL_LEFT_KEY] || defaultLeft;
    });

    panel.innerHTML = `
      <div id="dorami-drag-handle" style="cursor: move; margin: -15px -15px 10px -15px; padding: 10px 15px; background: #f8f8f8; border-bottom: 1px solid #eee; border-radius: 6px 6px 0 0; display: flex; justify-content: space-between; align-items: center; user-select: none;">
        <h3 style="margin: 0; font-size: 14px; color: #333; font-weight: bold;">⚡ 极速控制台</h3>
      </div>
      <input type="text" id="floating-subfolder" placeholder="输入子文件夹名称" style="width: 100%; box-sizing: border-box; padding: 8px; margin-bottom: 10px; border: 1px solid #ccc; border-radius: 4px; outline: none;">
      <textarea id="floating-titles" placeholder="在此粘贴文案标题" style="width: 100%; box-sizing: border-box; padding: 8px; height: 100px; border: 1px solid #ccc; border-radius: 4px; resize: none; outline: none;"></textarea>
      <div style="display: flex; align-items: center; gap: 6px; margin-top: 10px;">
        <label for="dorami-render-threads" style="font-size: 12px; color: #555; white-space: nowrap;">剪辑线程</label>
        <input type="number" id="dorami-render-threads" min="1" max="10" value="3" style="width: 54px; box-sizing: border-box; padding: 5px; border: 1px solid #ccc; border-radius: 4px; outline: none;">
        <button type="button" id="dorami-save-render-threads" style="flex: 1; padding: 6px 8px; background: #333; color: #fff; border: none; border-radius: 4px; cursor: pointer; font-size: 12px;">应用</button>
      </div>
      <div id="dorami-render-settings-status" style="min-height: 16px; margin-top: 4px; color: #888; font-size: 11px;">读取线程设置中...</div>
      <label style="display: flex; align-items: center; gap: 6px; margin-top: 6px; color: #555; font-size: 12px; cursor: pointer; user-select: none;">
        <input type="checkbox" id="dorami-auto-close" style="margin: 0;">
        下载入队后关闭抖音页
      </label>
      <div id="progress-container" style="max-height: 200px; overflow-y: auto; margin-top: 10px; font-size: 12px; border-top: 1px dashed #ccc; padding-top: 8px;">
        <div style="color: #888; text-align: center;">引擎待命中...</div>
      </div>
    `;

    // 从 storage 预填子文件夹名称（由跳转动作写入）
    chrome.storage.local.get(['sharedSubfolder'], (result) => {
      if (result.sharedSubfolder) {
        const input = panel.querySelector('#floating-subfolder');
        if (input && !input.value) input.value = result.sharedSubfolder;
      }
    });

    document.body.appendChild(panel);
    setupPanelDrag(panel);
    initializeConsoleSettings(panel);

    // 绑定强制中断任务的点击事件监听器
    const progressContainer = panel.querySelector('#progress-container');
    if (progressContainer) {
      progressContainer.addEventListener('click', (event) => {
        const btn = event.target.closest('.dorami-cancel-btn');
        if (btn && btn.dataset.title) {
          fetch('http://127.0.0.1:5000/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: btn.dataset.title })
          }).catch(() => { });

          const statusSpan = btn.previousElementSibling;
          if (statusSpan) {
            statusSpan.innerText = '🚫 正在撤回...';
            statusSpan.style.color = '#ff9800';
          }
          btn.remove();
        }
      });
    }

    if (!state.progressTimer) {
      state.progressTimer = window.setInterval(refreshProgress, PROGRESS_POLL_MS);
    }
  }

  function initializeConsoleSettings(panel) {
    const threadInput = panel.querySelector('#dorami-render-threads');
    const saveButton = panel.querySelector('#dorami-save-render-threads');
    const status = panel.querySelector('#dorami-render-settings-status');
    const autoCloseInput = panel.querySelector('#dorami-auto-close');

    chrome.storage.local.get(['autoCloseDouyinTab'], (result) => {
      autoCloseInput.checked = result.autoCloseDouyinTab !== false;
    });

    autoCloseInput.addEventListener('change', () => {
      chrome.storage.local.set({ autoCloseDouyinTab: autoCloseInput.checked });
    });

    const showSettingsStatus = (text, color = '#888') => {
      status.textContent = text;
      status.style.color = color;
    };

    fetch('http://127.0.0.1:5000/settings')
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
        return data;
      })
      .then((data) => {
        threadInput.min = String(data.min_render_threads || 1);
        threadInput.max = String(data.max_render_threads || 10);
        threadInput.value = String(data.render_threads || 3);
        showSettingsStatus(`当前 ${threadInput.value} 线程`, '#00a152');
      })
      .catch(() => {
        showSettingsStatus('引擎离线，设置尚未生效', '#d50000');
      });

    saveButton.addEventListener('click', () => {
      const value = Number(threadInput.value);
      const min = Number(threadInput.min) || 1;
      const max = Number(threadInput.max) || 10;
      if (!Number.isInteger(value) || value < min || value > max) {
        showSettingsStatus(`请输入 ${min}-${max} 的整数`, '#d50000');
        return;
      }

      saveButton.disabled = true;
      saveButton.textContent = '保存中';
      fetch('http://127.0.0.1:5000/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ render_threads: value })
      })
        .then(async (response) => {
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
          return data;
        })
        .then((data) => {
          threadInput.value = String(data.render_threads);
          showSettingsStatus(`已生效：${data.render_threads} 线程`, '#00a152');
        })
        .catch((error) => {
          showSettingsStatus(error.message || '保存失败', '#d50000');
        })
        .finally(() => {
          saveButton.disabled = false;
          saveButton.textContent = '应用';
        });
    });
  }

  function refreshProgress() {
    if (document.hidden) {
      return;
    }
    fetch('http://127.0.0.1:5000/progress')
      .then((res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return res.json();
      })
      .then((data) => {
        const container = document.getElementById('progress-container');
        if (!container) {
          return;
        }

        const tasks = Object.entries(data).reverse();
        if (tasks.length === 0) {
          container.innerHTML = '<div style="color: #888; text-align: center;">引擎待命中...</div>';
          return;
        }

        container.innerHTML = tasks.map(([title, status]) => {
          const isFinished = status.includes('完成') || status.includes('失败') || status.includes('异常') || status.includes('失效') || status.includes('取消') || status.includes('撤回');

          const color = status.includes('完成')
            ? '#00c853'
            : isFinished
              ? '#d50000'
              : '#ff9800';

          const cancelHtml = isFinished ? '' : `<span class="dorami-cancel-btn" data-title="${escapeHtml(title)}" style="cursor: pointer; margin-left: 6px; font-size: 12px; user-select: none;" title="强制中断任务">🛑</span>`;

          return `
            <div style="display: flex; justify-content: space-between; margin-bottom: 8px; border-bottom: 1px solid #f0f0f0; padding-bottom: 4px; gap: 10px; align-items: center;">
              <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 55%;" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
              <div style="display: flex; align-items: center; justify-content: flex-end;">
                <span style="color: ${color}; font-weight: bold; white-space: nowrap;">${escapeHtml(status)}</span>
                ${cancelHtml}
              </div>
            </div>
          `;
        }).join('');
      })
      .catch(() => {
        const container = document.getElementById('progress-container');
        if (container) {
          container.innerHTML = '<div style="color: #d50000; text-align: center;">本地引擎未连接</div>';
        }
      });
  }

  function initAutoTracker() {
    state.videoObserver = new IntersectionObserver(handleVideoVisibilityChange, {
      root: null,
      threshold: [0, 0.25, 0.5, 0.75, 1]
    });

    document.addEventListener('play', (event) => {
      if (event.target instanceof HTMLVideoElement) {
        state.currentActiveVideo = event.target;
        setButtonState('下载', '#ff2a4d');
      }
    }, true);

    state.domObserver = new MutationObserver(debounce(ensureTrackedVideos, 250));
    state.domObserver.observe(document.body, { childList: true, subtree: true });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (state.rafId !== null) {
          cancelAnimationFrame(state.rafId);
          state.rafId = null;
        }
        return;
      }
      ensureTrackedVideos();
      startSyncLoop();
      refreshProgress();
    });

    ensureTrackedVideos();
  }

  function ensureTrackedVideos() {
    const videos = document.querySelectorAll('video');
    videos.forEach((video) => {
      if (!video.dataset.doramiObserved) {
        video.dataset.doramiObserved = 'true';
        state.videoObserver.observe(video);
        ['loadedmetadata', 'canplay', 'emptied'].forEach((eventName) => {
          video.addEventListener(eventName, selectCurrentVideo);
        });
      }
    });
    selectCurrentVideo();
  }

  function selectCurrentVideo() {
    const videos = Array.from(document.querySelectorAll('video'))
      .filter((video) => isVideoUsable(video));
    const bestVideo = DoramiUtils.selectBestVisibleVideo(
      videos,
      window.innerWidth,
      window.innerHeight
    );

    if (bestVideo !== state.currentActiveVideo) {
      state.currentActiveVideo = bestVideo;
      if (state.flashTimer) {
        window.clearTimeout(state.flashTimer);
        state.flashTimer = null;
      }
      setButtonState('下载', '#ff2a4d');
    }
  }

  function handleVideoVisibilityChange(entries) {
    entries.forEach((entry) => {
      state.videoVisibility.set(entry.target, entry.isIntersecting ? entry.intersectionRatio : 0);
    });
    selectCurrentVideo();
  }

  function isVideoUsable(video) {
    return video instanceof HTMLVideoElement && document.contains(video);
  }

  function startSyncLoop() {
    if (document.hidden || state.rafId !== null) return;

    const tick = () => {
      if (document.hidden) {
        state.rafId = null;
        return;
      }
      syncButtonPosition();
      state.rafId = requestAnimationFrame(tick);
    };

    state.rafId = requestAnimationFrame(tick);
  }

  function syncButtonPosition() {
    const button = state.globalDownloadBtn;
    let video = state.currentActiveVideo;

    if ((!video || !isVideoUsable(video)) && performance.now() - state.lastVideoScanAt >= 500) {
      state.lastVideoScanAt = performance.now();
      selectCurrentVideo();
      video = state.currentActiveVideo;
    }

    if (!button || !video || !isVideoUsable(video)) {
      if (button) {
        button.style.display = 'none';
      }
      return;
    }

    const rect = video.getBoundingClientRect();
    const isVisible = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;

    if (!isVisible) {
      button.style.display = 'none';
      return;
    }

    button.style.display = 'block';

    if (window.location.hostname.includes('buyin.jinritemai.com')) {
      button.style.top = `${Math.max(0, rect.top - 34) + state.videoOffset.dy}px`;
      button.style.left = `${rect.left + state.videoOffset.dx}px`;
    } else {
      button.style.top = `${rect.top + state.videoOffset.dy}px`;
      button.style.left = `${rect.left + state.videoOffset.dx}px`;
    }
  }

  function initSingleDownloadButton() {
    if (state.globalDownloadBtn) {
      return;
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.innerText = '下载';
    button.style.cssText = `
      position: fixed;
      z-index: 10000000;
      background-color: #ff2a4d;
      color: white;
      border: none;
      padding: 6px 14px;
      border-radius: 4px;
      font-size: 13px;
      font-weight: bold;
      cursor: pointer !important;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.2);
      display: none;
      user-select: none;
      touch-action: none;
      transform: none !important;
      transition: none !important;
      margin: 0 !important;
      min-width: 56px !important;
      min-height: 28px !important;
      box-sizing: border-box !important;
      line-height: initial !important;
      letter-spacing: normal !important;
    `;

    button.addEventListener('dragstart', (event) => event.preventDefault());

    const blockPenetration = (e) => e.stopPropagation();
    ['mouseover', 'mouseout', 'mouseenter', 'mouseleave', 'mousemove', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave', 'pointermove', 'wheel'].forEach(evt => {
      button.addEventListener(evt, blockPenetration);
    });

    document.body.appendChild(button);
    state.globalDownloadBtn = button;

    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();

      if (state.buttonDrag.suppressNextClick) {
        state.buttonDrag.suppressNextClick = false;
        return;
      }

      queueCurrentVideoDownload();
    });

    setupDownloadButtonDrag(button);
  }

  function setupDownloadButtonDrag(button) {
    button.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) {
        return;
      }

      state.buttonDrag.active = true;
      state.buttonDrag.moved = false;
      state.buttonDrag.startX = event.clientX;
      state.buttonDrag.startY = event.clientY;
      state.buttonDrag.initialDx = state.videoOffset.dx;
      state.buttonDrag.initialDy = state.videoOffset.dy;
      button.setPointerCapture(event.pointerId);

      event.preventDefault();
      event.stopPropagation();
    });

    button.addEventListener('pointermove', (event) => {
      if (!state.buttonDrag.active) {
        return;
      }

      const deltaX = event.clientX - state.buttonDrag.startX;
      const deltaY = event.clientY - state.buttonDrag.startY;
      const movedDistance = Math.hypot(deltaX, deltaY);

      if (movedDistance >= DRAG_THRESHOLD) {
        state.buttonDrag.moved = true;
        state.videoOffset.dx = state.buttonDrag.initialDx + deltaX;
        state.videoOffset.dy = state.buttonDrag.initialDy + deltaY;
      }
    });

    const finishDrag = () => {
      if (!state.buttonDrag.active) {
        return;
      }

      if (state.buttonDrag.moved) {
        state.buttonDrag.suppressNextClick = true;
        chrome.storage.local.set({ [BTN_OFFSET_KEY]: state.videoOffset });
        window.setTimeout(() => {
          state.buttonDrag.suppressNextClick = false;
        }, 250);
      }

      state.buttonDrag.active = false;
      state.buttonDrag.moved = false;
    };

    button.addEventListener('pointerup', finishDrag);
    button.addEventListener('pointercancel', finishDrag);
    button.addEventListener('lostpointercapture', finishDrag);
  }

  function queueCurrentVideoDownload() {
    const button = state.globalDownloadBtn;
    const video = state.currentActiveVideo;

    if (!button) {
      flashButton('未找到视频', '#d50000');
      return;
    }

    // 在抖音页面，始终等待一小段时间让 detail API 返回高优先级直链
    // 即使已有 URL，也需要给 API 时间返回更可靠的 URL（避免用到 403 的那个）
    if (window.location.hostname.includes('douyin.com')) {
      const hasUrl = hasDirectDouyinUrl();
      const waitTime = hasUrl ? 2000 : 5000;  // 已有URL等2秒，没有等5秒
      setButtonState('等待加载...', '#ff9800');
      waitForDouyinUrl(waitTime, 300).then((url) => {
        if (url) {
          sendDownloadRequest(url);
        } else if (hasUrl) {
          // 等待超时但之前已有URL，直接用（可能是低优先级但也要试试）
          sendDownloadRequest(getBestDouyinUrl());
        } else {
          // 完全没有URL，降级到页面URL让后端解析
          sendDownloadRequest(window.location.href);
        }
      });
      return;
    }

    const videoUrl = getVideoUrl(video);
    if (!videoUrl) {
      flashButton('未找到视频', '#d50000');
      return;
    }
    sendDownloadRequest(videoUrl);
  }

  function hasDirectDouyinUrl() {
    // 先检查 aweme_id 精确匹配的 URL
    const awemeId = getCurrentAwemeId();
    if (awemeId) {
      const specificUrl = state.videoIdMap.get('url_' + awemeId);
      if (specificUrl && !specificUrl.startsWith('blob:') && specificUrl.startsWith('http')) {
        return true;
      }
    }
    return state.latestDouyinUrl && !state.latestDouyinUrl.startsWith('blob:');
  }

  function getBestDouyinUrl() {
    // 优先返回 aweme_id 精确匹配的 URL
    const awemeId = getCurrentAwemeId();
    if (awemeId) {
      const specificUrl = state.videoIdMap.get('url_' + awemeId);
      if (specificUrl && !specificUrl.startsWith('blob:') && specificUrl.startsWith('http')) {
        return specificUrl;
      }
    }
    return state.latestDouyinUrl;
  }

  function waitForDouyinUrl(timeoutMs, intervalMs) {
    return new Promise((resolve) => {
      const startTime = Date.now();
      const check = () => {
        // 优先检查 aweme_id 精确匹配的 URL
        if (hasDirectDouyinUrl()) {
          resolve(getBestDouyinUrl());
          return;
        }
        // 尝试从RENDER_DATA解析
        const renderUrl = findUrlFromRenderData();
        if (renderUrl && !renderUrl.startsWith('blob:')) {
          resolve(renderUrl);
          return;
        }
        const elapsed = Date.now() - startTime;
        if (elapsed >= timeoutMs) {
          resolve(null);
          return;
        }
        const remaining = Math.ceil((timeoutMs - elapsed) / 1000);
        setButtonState(`等待加载 ${remaining}s`, '#ff9800');
        window.setTimeout(check, intervalMs);
      };
      check();
    });
  }

  function sendDownloadRequest(videoUrl) {
    const uniqueTitle = `罗盘视频_${Date.now()}`;
    const subfolderInput = document.getElementById('floating-subfolder');
    const titlesInput = document.getElementById('floating-titles');
    const userSubfolder = subfolderInput ? subfolderInput.value.trim() : '';
    const userTitles = titlesInput ? titlesInput.value.trim() : '';

    setButtonState('推送中...', '#888');

    chrome.storage.local.get(['customSavePath'], (result) => {
      fetch('http://127.0.0.1:5000/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: videoUrl,
          title: uniqueTitle,
          save_path: result.customSavePath || '',
          subfolder_name: userSubfolder,
          titles_text: userTitles,
          cookie: document.cookie,
          user_agent: navigator.userAgent,
          page_url: window.location.href
        })
      })
        .then((response) => {
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }
          return response.json().catch(() => ({}));
        })
        .then(() => {
          if (titlesInput && userTitles) {
            titlesInput.value = '';
          }
          flashButton('已入队列', '#00c853');
          refreshProgress();
          chrome.storage.local.get(['autoCloseDouyinTab'], (settings) => {
            const enabled = settings.autoCloseDouyinTab !== false;
            if (DoramiUtils.shouldCloseTab(window.location.hostname, enabled, true)) {
              chrome.runtime.sendMessage({ action: 'close_current_tab' });
            }
          });
        })
        .catch(() => {
          flashButton('引擎离线', '#d50000');
        });
    });
  }

  function findUrlFromRenderData() {
    try {
      const pathname = window.location.pathname + window.location.search;
      // 尝试从 URL 匹配视频 ID (如 /video/73... 或 /discover?modal_id=73...)
      let currentId = null;
      const vMatch = pathname.match(new RegExp('/video/(\\d+)'));
      const mMatch = pathname.match(/modal_id=(\d+)/) || pathname.match(/aweme_id=(\d+)/);
      if (vMatch) currentId = vMatch[1];
      else if (mMatch) currentId = mMatch[1];

      const script = document.getElementById('RENDER_DATA');
      if (!script) return null;

      const data = JSON.parse(decodeURIComponent(script.textContent));
      let resultUrl = null;
      let fallbackUrl = null;

      function searchForVideo(obj) {
        if (resultUrl) return;
        if (!obj || typeof obj !== 'object') return;

        if (obj.aweme_id && obj.video && obj.video.bit_rate) {
          const bitRate = obj.video.bit_rate[0];
          if (bitRate && bitRate.play_addr && bitRate.play_addr.url_list) {
            const list = bitRate.play_addr.url_list;
            const target = list.length > 1 ? list[1] : list[0];

            if (currentId && obj.aweme_id === currentId) {
              resultUrl = target;
            }
            if (!currentId) {
              fallbackUrl = target; // 没找到ID时的备选方案
            }
          }
        }

        for (let k in obj) {
          if (obj.hasOwnProperty(k)) {
            searchForVideo(obj[k]);
          }
        }
      }

      searchForVideo(data);
      return resultUrl || fallbackUrl;
    } catch (e) { }
    return null;
  }

  function getCurrentAwemeId() {
    const path = window.location.pathname + window.location.search;
    const vMatch = path.match(/\/video\/(\d+)/);
    if (vMatch) return vMatch[1];
    const mMatch = path.match(/modal_id=(\d+)/);
    if (mMatch) return mMatch[1];
    const aMatch = path.match(/aweme_id=(\d+)/);
    if (aMatch) return aMatch[1];
    return null;
  }

  function getVideoUrl(video) {
    if (window.location.hostname.includes('douyin.com')) {
      // ① 最高优先级：按当前页面的 aweme_id 精确匹配 URL
      const awemeId = getCurrentAwemeId();
      if (awemeId) {
        const specificUrl = state.videoIdMap.get('url_' + awemeId);
        if (specificUrl && !specificUrl.startsWith('blob:') && specificUrl.startsWith('http')) {
          return specificUrl;
        }
      }

      // ② 次优先级：全局最新捕获的 URL（可能不精确，但通常可用）
      if (state.latestDouyinUrl && !state.latestDouyinUrl.startsWith('blob:')) {
        return state.latestDouyinUrl;
      }

      // ③ 从网页源码 RENDER_DATA 解析
      const renderUrl = findUrlFromRenderData();
      if (renderUrl && !renderUrl.startsWith('blob:')) {
        return renderUrl;
      }

      // ④ 从 DOM source 元素提取（跳过第1个403的）
      if (video instanceof HTMLVideoElement) {
        const sources = video.querySelectorAll('source');
        for (let i = 1; i < sources.length; i++) {
          const src = sources[i].src;
          if (src && !src.startsWith('blob:') && src.startsWith('http')) {
            return src;
          }
        }
        if (sources.length > 0 && sources[0].src && !sources[0].src.startsWith('blob:') && sources[0].src.startsWith('http')) {
          return sources[0].src;
        }
      }

      // ⑤ 兜底：发送当前抖音网页地址给后端解析
      return window.location.href;
    }

    if (!(video instanceof HTMLVideoElement)) {
      return '';
    }

    let url = video.currentSrc || video.src || '';
    if (url.startsWith('blob:')) {
      return ''; // 拦截所有的 blob: 链接，因为后端无法下载
    }
    return url;
  }

  function setButtonState(text, backgroundColor) {
    if (!state.globalDownloadBtn) {
      return;
    }
    state.globalDownloadBtn.innerText = text;
    if (backgroundColor) {
      state.globalDownloadBtn.style.backgroundColor = backgroundColor;
    }
  }

  function flashButton(text, backgroundColor) {
    setButtonState(text, backgroundColor);
    if (state.flashTimer) {
      window.clearTimeout(state.flashTimer);
    }
    state.flashTimer = window.setTimeout(() => {
      setButtonState('下载', '#ff2a4d');
      state.flashTimer = null;
    }, 800);
  }

  function setupPanelDrag(panel) {
    let isDragging = false;
    let startX = 0;
    let startY = 0;
    let initialLeft = 0;
    let initialTop = 0;

    const onPointerMove = (event) => {
      if (!isDragging) {
        return;
      }
      panel.style.left = `${initialLeft + (event.clientX - startX)}px`;
      panel.style.top = `${initialTop + (event.clientY - startY)}px`;
    };

    const onPointerUp = () => {
      if (!isDragging) {
        return;
      }
      isDragging = false;
      document.removeEventListener('pointermove', onPointerMove, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      chrome.storage.local.set({
        [PANEL_TOP_KEY]: panel.style.top,
        [PANEL_LEFT_KEY]: panel.style.left
      });
      panel.style.opacity = '1';
    };

    panel.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) {
        return;
      }

      const targetTag = event.target.tagName.toLowerCase();
      if (targetTag === 'input' || targetTag === 'textarea' || targetTag === 'button' || targetTag === 'label') {
        return;
      }
      if (event.target.closest('#progress-container')) {
        return;
      }

      isDragging = true;
      startX = event.clientX;
      startY = event.clientY;
      initialLeft = panel.offsetLeft;
      initialTop = panel.offsetTop;

      panel.style.opacity = '0.9';

      document.addEventListener('pointermove', onPointerMove, true);
      document.addEventListener('pointerup', onPointerUp, true);

      event.preventDefault();
    });

    panel.style.cursor = 'move';
    const inputs = panel.querySelectorAll('input, textarea');
    inputs.forEach(input => input.style.cursor = 'text');
    const progress = panel.querySelector('#progress-container');
    if (progress) progress.style.cursor = 'default';
  }

  function debounce(fn, delay) {
    let timer = 0;
    return (...args) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => fn(...args), delay);
    };
  }

  async function copyTextToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (error) {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.cssText = 'position: fixed; left: -9999px; top: 0; opacity: 0;';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      let copied = false;
      try {
        copied = document.execCommand('copy');
      } catch (fallbackError) {
        copied = false;
      }
      textarea.remove();
      return copied;
    }
  }

  function escapeHtml(value) {
    return String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function injectVideoListPanel() {
    if (document.getElementById('dorami-video-list-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'dorami-video-list-panel';
    panel.style.cssText = `
      position: fixed;
      width: 320px;
      background: #ffffff;
      border: 2px solid #2196f3;
      border-radius: 8px;
      padding: 15px;
      z-index: 9999998;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
      font-family: sans-serif;
    `;

    const defaultTop = '20px';
    const defaultLeft = `${Math.max(window.innerWidth - 350, 20)}px`;

    chrome.storage.local.get(['listPanelTop', 'listPanelLeft'], (result) => {
      panel.style.top = result['listPanelTop'] || defaultTop;
      panel.style.left = result['listPanelLeft'] || defaultLeft;
    });

    panel.innerHTML = `
      <div id="dorami-list-drag-handle" style="cursor: move; margin: -15px -15px 10px -15px; padding: 10px 15px; background: #e3f2fd; border-bottom: 1px solid #bbdefb; border-radius: 6px 6px 0 0; display: flex; justify-content: space-between; align-items: center; user-select: none;">
        <h3 style="margin: 0; font-size: 14px; color: #1565c0; font-weight: bold;">📺 识别列表 (<span id="dorami-video-count">0</span>)</h3>
      </div>
      <input type="text" id="dorami-list-subfolder" placeholder="子文件夹名称（打开视频时自动填写）" style="width: 100%; box-sizing: border-box; padding: 8px; margin-bottom: 10px; border: 1px solid #90caf9; border-radius: 4px; outline: none; font-size: 12px;">
      <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 4px;">
        <label for="dorami-open-count" style="font-size: 12px; color: #555; white-space: nowrap;">打开数量</label>
        <input type="number" id="dorami-open-count" min="1" value="" style="width: 58px; box-sizing: border-box; padding: 5px; border: 1px solid #90caf9; border-radius: 4px; outline: none; font-size: 12px;">
        <button id="dorami-open-all-videos" style="flex: 1; background: #ff2a4d; color: white; border: none; padding: 6px 8px; border-radius: 4px; cursor: pointer; font-size: 12px;">打开视频</button>
      </div>
      <div id="dorami-open-status" style="min-height: 16px; margin-bottom: 6px; color: #888; font-size: 11px;"></div>
      <div id="dorami-video-list-container" style="max-height: 300px; overflow-y: auto; font-size: 12px; border-top: 1px dashed #ccc; padding-top: 8px;">
        <div style="color: #888; text-align: center;">暂无数据...</div>
      </div>
    `;

    document.body.appendChild(panel);

    let isDragging = false;
    let startX = 0, startY = 0, initialLeft = 0, initialTop = 0;
    const onMove = (e) => {
      if (!isDragging) return;
      panel.style.left = `${initialLeft + (e.clientX - startX)}px`;
      panel.style.top = `${initialTop + (e.clientY - startY)}px`;
    };
    const onUp = () => {
      if (!isDragging) return;
      isDragging = false;
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      chrome.storage.local.set({ 'listPanelTop': panel.style.top, 'listPanelLeft': panel.style.left });
      panel.style.opacity = '1';
    };
    panel.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.tagName.toLowerCase() === 'button' || e.target.tagName.toLowerCase() === 'input' || e.target.tagName.toLowerCase() === 'label' || e.target.closest('#dorami-video-list-container')) return;
      isDragging = true;
      startX = e.clientX; startY = e.clientY;
      initialLeft = panel.offsetLeft; initialTop = panel.offsetTop;
      panel.style.opacity = '0.9';
      document.addEventListener('pointermove', onMove, true);
      document.addEventListener('pointerup', onUp, true);
      e.preventDefault();
    });

    // 将识别列表的子文件夹名称写入 storage 并打开视频
    function saveListSubfolderAndOpen(videoId) {
      const subfolderInput = panel.querySelector('#dorami-list-subfolder');
      const subfolderName = subfolderInput ? subfolderInput.value.trim() : '';
      chrome.storage.local.set({ sharedSubfolder: subfolderName });
      window.open(`https://www.douyin.com/video/${videoId}`, '_blank');
    }

    const openCountInput = panel.querySelector('#dorami-open-count');
    const openButton = panel.querySelector('#dorami-open-all-videos');
    const openStatus = panel.querySelector('#dorami-open-status');
    openCountInput.addEventListener('input', () => {
      openCountInput.dataset.userEdited = 'true';
    });

    openButton.addEventListener('click', () => {
      const subfolderInput = panel.querySelector('#dorami-list-subfolder');
      const subfolderName = subfolderInput ? subfolderInput.value.trim() : '';
      let count;
      try {
        count = DoramiUtils.normalizeOpenCount(
          openCountInput.value,
          state.recognizedVideos.length
        );
      } catch (error) {
        openStatus.textContent = error.message;
        openStatus.style.color = '#d50000';
        return;
      }

      const videoIds = DoramiUtils.takeVideoIds(state.recognizedVideos, count);
      const urls = videoIds.map((videoId) => `https://www.douyin.com/video/${videoId}`);
      chrome.storage.local.set({ sharedSubfolder: subfolderName });
      openButton.disabled = true;
      openButton.textContent = '正在打开';
      openStatus.textContent = `将依次打开 ${urls.length} 个视频`;
      openStatus.style.color = '#1565c0';

      chrome.runtime.sendMessage({ action: 'open_video_tabs', urls }, (result) => {
        openButton.disabled = false;
        openButton.textContent = '打开视频';
        if (chrome.runtime.lastError || !result) {
          openStatus.textContent = '插件后台未响应';
          openStatus.style.color = '#d50000';
          return;
        }
        openStatus.textContent = result.failed
          ? `已打开 ${result.opened} 个，失败 ${result.failed} 个`
          : `已打开 ${result.opened} 个`;
        openStatus.style.color = result.failed ? '#d50000' : '#00a152';
      });
    });

    // 事件委托：识别列表内的跳转抖音按钮
    panel.querySelector('#dorami-video-list-container').addEventListener('click', async (e) => {
      const titleElement = e.target.closest('.dorami-copy-title');
      if (titleElement && titleElement.dataset.videoId) {
        const video = state.recognizedVideos.find(
          (item) => String(item.video_id) === titleElement.dataset.videoId
        );
        if (video) {
          const originalText = video.title || '未知标题';
          const copied = await copyTextToClipboard(originalText);
          titleElement.textContent = copied ? '已复制' : '复制失败';
          titleElement.style.color = copied ? '#00a152' : '#d50000';
          window.setTimeout(() => {
            if (titleElement.isConnected) {
              titleElement.textContent = originalText;
              titleElement.style.color = '#222';
            }
          }, 900);
        }
        return;
      }

      const btn = e.target.closest('.dorami-list-jump-btn');
      if (btn && btn.dataset.videoId) {
        e.preventDefault();
        e.stopPropagation();
        saveListSubfolderAndOpen(btn.dataset.videoId);
      }
    });
  }

  function refreshVideoList() {
    const countSpan = document.getElementById('dorami-video-count');
    const container = document.getElementById('dorami-video-list-container');
    if (!container || !countSpan) return;

    countSpan.textContent = state.recognizedVideos.length;
    const openCountInput = document.getElementById('dorami-open-count');
    if (openCountInput) {
      const total = state.recognizedVideos.length;
      openCountInput.max = String(Math.max(1, total));
      const current = Number(openCountInput.value);
      if (openCountInput.dataset.userEdited !== 'true') {
        openCountInput.value = total > 0 ? String(total) : '';
      } else if (total > 0 && current > total) {
        openCountInput.value = String(total);
      }
    }

    if (state.recognizedVideos.length === 0) {
      container.innerHTML = '<div style="color: #888; text-align: center;">暂无数据...</div>';
      return;
    }

    container.innerHTML = state.recognizedVideos.map((v) => {
      return `
        <div style="display: flex; justify-content: space-between; margin-bottom: 8px; border-bottom: 1px solid #f0f0f0; padding-bottom: 4px; gap: 10px; align-items: center;">
          <div style="display: flex; flex-direction: column; overflow: hidden; max-width: 65%;">
             <button type="button" class="dorami-copy-title" data-video-id="${escapeHtml(v.video_id)}" style="display: block; width: 100%; padding: 0; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: none; border: none; color: #222; font: inherit; font-weight: bold; text-align: left; cursor: copy;" title="单击复制：${escapeHtml(v.title)}">${escapeHtml(v.title)}</button>
             <span style="color: #888; font-size: 10px;">ID: ${escapeHtml(v.author_id || v.video_id)}</span>
          </div>
          <div style="display: flex; gap: 4px;">
            <button class="dorami-list-jump-btn" data-video-id="${v.video_id}" style="padding: 2px 6px; font-size: 10px; background: #ff2a4d; color: #fff; border: none; border-radius: 2px; cursor: pointer;">跳转抖音</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function injectInlineButtons() {
    const covers = document.querySelectorAll('.ecom-sp-img-default');
    covers.forEach(cover => {
      const container = cover.closest('[style*="align-items: center; gap: 10px;"]') || (cover.parentElement && cover.parentElement.parentElement);
      if (!container || container.querySelector('.dorami-inline-jump-btn')) return;

      let videoId = null;
      const imgEl = cover.querySelector('img');
      if (imgEl && imgEl.src) {
        try {
          const u = new URL(imgEl.src);
          videoId = state.videoIdMap.get(u.pathname);
        } catch (e) {
          videoId = state.videoIdMap.get(imgEl.src.split('?')[0]);
        }
      }
      if (!videoId) {
        const titleEl = container.querySelector('[class*="biz-typography-title"]');
        if (titleEl) {
          const domTitle = titleEl.textContent.trim();
          videoId = state.videoIdMap.get(domTitle);
          // 兼容网页 UI 截断标题，做子串匹配
          if (!videoId && domTitle.length > 5) {
            for (const [key, id] of state.videoIdMap.entries()) {
              if (key.includes(domTitle) || domTitle.includes(key)) {
                videoId = id;
                break;
              }
            }
          }
        }
      }

      // 只有成功识别到 videoId 才挂载按钮，避免挂载到顶部的商品信息上
      if (!videoId) return;

      const btn = document.createElement('button');
      btn.className = 'dorami-inline-jump-btn';
      btn.innerText = '🔗 跳转抖音';
      btn.style.cssText = 'margin-left: auto; padding: 4px 8px; background: #ff2a4d; color: #fff; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; z-index: 10; white-space: nowrap;';

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        // 商品旁跳转：写入极速控制台的子文件夹名称
        const panelSubfolder = document.getElementById('floating-subfolder');
        if (panelSubfolder) {
          chrome.storage.local.set({ sharedSubfolder: panelSubfolder.value.trim() });
        }
        window.open(`https://www.douyin.com/video/${videoId}`, '_blank');
      }, true);

      container.appendChild(btn);
    });
  }

})();
