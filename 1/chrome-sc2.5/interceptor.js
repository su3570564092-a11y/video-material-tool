// ============================================================
// 网络拦截器 — 运行于 MAIN world（页面上下文）
// 通过 manifest.json 中 world: "MAIN" 声明注入，绕过 CSP 限制
// 职责：hook fetch/XHR/JSON.parse，捕获 compass_api 响应中的
//       视频元数据，通过 postMessage 发送给 ISOLATED world 的 content.js
// ============================================================
(function () {
  if (window.__DORAMI_INTERCEPTOR_ACTIVE__) return;
  window.__DORAMI_INTERCEPTOR_ACTIVE__ = true;

  // ---------- URL 优先级系统 ----------
  // API 提取的 URL 为高优先级，播放器原始请求的 URL 为低优先级
  // 低优先级不会覆盖高优先级，避免第一次点击使用到 403 的 URL
  var __urlPriority = 0;  // 0=无, 1=低(播放器原始请求), 2=高(API提取)

  function dispatchVideoUrl(url, priority) {
    if (!url || url.startsWith('blob:')) return;
    // 低优先级不覆盖高优先级
    if (priority < __urlPriority) return;
    __urlPriority = priority;
    window.postMessage({ type: 'DORAMI_VIDEO_URL', url: url }, '*');
  }

  // ---------- 工具函数 ----------

  function extractAllVideoUrls(obj, results) {
    if (!results) results = [];
    if (!obj || typeof obj !== 'object') return results;
    // 匹配 play_addr.url_list (来自 API 响应: video.play_addr 或 bit_rate[].play_addr)
    if (obj.play_addr && Array.isArray(obj.play_addr.url_list) && obj.play_addr.url_list.length > 0) {
      var urlList = obj.play_addr.url_list;
      // 跳过第1个URL（通常返回403），优先使用第2个及之后的CDN直链
      for (var idx = 1; idx < urlList.length; idx++) {
        if (urlList[idx] && !urlList[idx].startsWith('blob:') && urlList[idx].startsWith('http')) {
          results.push(urlList[idx]);
          break;
        }
      }
      // 如果只有1个URL，也要兜底
      if (results.length === 0 && urlList[0] && !urlList[0].startsWith('blob:') && urlList[0].startsWith('http')) {
        results.push(urlList[0]);
      }
    }
    for (var key in obj) {
      if (obj.hasOwnProperty(key)) {
        extractAllVideoUrls(obj[key], results);
      }
    }
    return results;
  }

  function dispatchMeta(payload) {
    window.postMessage(payload, '*');
    if (window !== window.top) {
      try { window.top.postMessage(payload, '*'); } catch (e) { }
    }
    document.dispatchEvent(new CustomEvent('DORAMI_VIDEO_META_EVENT', { detail: JSON.stringify(payload) }));
  }

  // ---------- 从 JSON 对象中递归提取视频元信息 ----------
  // 适配 compass_api 响应结构: data[].base_info.video_base_info

  function extractVideoMeta(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      obj.forEach(extractVideoMeta);
      return;
    }
    if (obj.base_info && obj.base_info.video_base_info && obj.base_info.video_base_info.video_id) {
      var vInfo = obj.base_info.video_base_info;
      var aInfo = vInfo.author_info || {};
      var videoUrl = vInfo.video_url || '';
      // 过滤非真实 URL（如 "aigc"）
      if (videoUrl && !videoUrl.startsWith('http')) {
        videoUrl = '';
      }
      dispatchMeta({
        type: 'DORAMI_VIDEO_META',
        video_id: vInfo.video_id,
        title: vInfo.video_title,
        image: vInfo.video_image,
        publish_time: vInfo.publish_time,
        author_id: aInfo.author_id,
        video_url: videoUrl
      });
    }
    for (var key in obj) {
      if (obj.hasOwnProperty(key)) {
        extractVideoMeta(obj[key]);
      }
    }
  }

  // ---------- 统一处理拦截到的响应数据 ----------

  /**
   * 从 JSON 对象中提取 aweme_id + play_addr URL 配对
   * 确保每个 URL 绑定到对应的视频 ID，避免下载到错误的视频
   */
  function extractVideoUrlPairs(obj, results) {
    if (!results) results = [];
    if (!obj || typeof obj !== 'object') return results;
    if (Array.isArray(obj)) {
      obj.forEach(function(item) { extractVideoUrlPairs(item, results); });
      return results;
    }
    // 匹配含 aweme_id + video 的对象（aweme detail 结构）
    if (obj.aweme_id && obj.video) {
      var urls = extractAllVideoUrls(obj.video);
      if (urls.length > 0) {
        results.push({ aweme_id: obj.aweme_id, url: urls[urls.length - 1] });
      }
    }
    // 递归子对象（但跳过已处理的 video 字段避免重复）
    for (var key in obj) {
      if (obj.hasOwnProperty(key) && key !== 'video') {
        extractVideoUrlPairs(obj[key], results);
      }
    }
    return results;
  }

  function processResponseData(data) {
    try {
      extractVideoMeta(data);

      // 提取 aweme_id + URL 配对，按视频 ID 精确投递
      var pairs = extractVideoUrlPairs(data);
      if (pairs.length > 0) {
        pairs.forEach(function(pair) {
          window.postMessage({
            type: 'DORAMI_VIDEO_URL_KEYED',
            url: pair.url,
            aweme_id: pair.aweme_id
          }, '*');
        });

        // 同时更新通用 latestDouyinUrl（仅用当前页面匹配的 ID，或最后一个作为兜底）
        var currentId = extractAwemeIdFromUrl ? extractAwemeIdFromUrl() : null;
        var matched = currentId ? pairs.find(function(p) { return p.aweme_id === currentId; }) : null;
        var bestPair = matched || pairs[pairs.length - 1];
        dispatchVideoUrl(bestPair.url, 2);
      } else {
        // 兜底：旧逻辑，无法配对时直接提取所有 URL
        var urls = extractAllVideoUrls(data);
        if (urls && urls.length > 0) {
          dispatchVideoUrl(urls[urls.length - 1], 2);
        }
      }
    } catch (e) { }
  }

  // ---------- 从原始文本中用正则提取（兼容 SSR / 内联 JSON） ----------

  function extractFromText(text) {
    if (!text || typeof text !== 'string') return;

    // 提取 video_base_info 中的元数据（compass_api 场景）
    if (text.includes('video_base_info')) {
      var parts = text.split('"video_base_info"');
      for (var i = 1; i < parts.length; i++) {
        var chunk = parts[i].substring(0, 2000);
        var idMatch = chunk.match(/"video_id"\s*:\s*"(\d+)"/);
        if (!idMatch) continue;
        var titleMatch = chunk.match(/"video_title"\s*:\s*"([^"]+)"/);
        var imgMatch = chunk.match(/"video_image"\s*:\s*"([^"]+)"/);
        var timeMatch = chunk.match(/"publish_time"\s*:\s*(\d+)/);
        var authorMatch = chunk.match(/"author_id"\s*:\s*"(\d+)"/);
        var urlMatch = chunk.match(/"video_url"\s*:\s*"(https?:\/\/[^"]+)"/);

        dispatchMeta({
          type: 'DORAMI_VIDEO_META',
          video_id: idMatch[1],
          title: titleMatch ? titleMatch[1] : '未知标题',
          image: imgMatch ? imgMatch[1] : '',
          publish_time: timeMatch ? parseInt(timeMatch[1]) : 0,
          author_id: authorMatch ? authorMatch[1] : '',
          video_url: urlMatch ? urlMatch[1] : ''
        });
      }
    }

    // 从原始文本中提取 play_addr.url_list 中的 douyinvod CDN 直链
    // 这是处理 blob: URL 场景的关键：播放器使用 MSE 产生 blob，
    // 但 API 响应文本中仍然包含可下载的 MP4 直链
    if (text.includes('play_addr') && text.includes('url_list')) {
      // 匹配 douyinvod.com 的直链（跳过被转义的URL）
      var vodUrlPattern = /https?:\\?\/\\?\/[^"]*douyinvod\.com[^"]*/g;
      var vodMatches = text.match(vodUrlPattern);
      if (vodMatches && vodMatches.length > 0) {
        // 清理转义字符，取第2个URL（跳过第1个403）
        var cleanUrls = vodMatches.map(function(u) {
          return u.replace(/\\u0026/g, '&').replace(/\\\//g, '/');
        }).filter(function(u) { return u.startsWith('http'); });

        // 优先使用第2个及之后的URL
        var targetUrl = cleanUrls.length > 1 ? cleanUrls[1] : cleanUrls[0];
        if (targetUrl) {
          dispatchVideoUrl(targetUrl, 2);  // 高优先级：从 API 文本中提取
        }
      }
    }
  }

  // ---------- Hook: window.fetch ----------

  var originalFetch = window.fetch;
  window.fetch = async function () {
    var args = arguments;
    var url = '';
    if (typeof args[0] === 'string') {
      url = args[0];
    } else if (args[0] && args[0].url) {
      url = args[0].url;
    } else if (args[0]) {
      url = args[0].toString();
    }

    if (url && url.includes('douyinvod.com') && !url.includes('.m3u8')) {
      dispatchVideoUrl(url, 1);  // 低优先级：播放器原始请求
    }

    var response = await originalFetch.apply(this, args);

    if (url && (url.includes('/aweme/v1/web/') || url.includes('/compass_api/'))) {
      response.clone().text().then(function (text) {
        extractFromText(text);
        try {
          processResponseData(JSON.parse(text));
        } catch (e) { }
      }).catch(function () { });
    }
    return response;
  };

  // ---------- Hook: XMLHttpRequest ----------

  var originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, reqUrl) {
    var url = (reqUrl && reqUrl.toString) ? reqUrl.toString() : '';
    this._doramiUrl = url;
    if (url && url.includes('douyinvod.com') && !url.includes('.m3u8')) {
      dispatchVideoUrl(url, 1);  // 低优先级：播放器原始请求
    }
    return originalOpen.apply(this, arguments);
  };

  var originalXHRSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', function () {
      var url = this.responseURL || this._doramiUrl || '';
      if (url && (url.includes('/aweme/v1/web/') || url.includes('/compass_api/'))) {
        try {
          var text = this.responseText;
          if (text) extractFromText(text);
        } catch (e) { }
        try {
          var data = null;
          try { data = JSON.parse(this.responseText); } catch (e) { if (this.responseType === 'json') data = this.response; }
          if (data) processResponseData(data);
        } catch (e) { }
      }
    });
    return originalXHRSend.apply(this, arguments);
  };

  // ---------- Hook: JSON.parse（捕获框架内部解析） ----------

  var originalJSONParse = JSON.parse;
  JSON.parse = function (text, reviver) {
    if (typeof text === 'string') extractFromText(text);
    return originalJSONParse.call(this, text, reviver);
  };

  // ---------- 扫描 SSR 内联 <script> 标签 ----------

  function scanHTMLForJSON() {
    var scripts = document.querySelectorAll('script');
    scripts.forEach(function (script) { extractFromText(script.textContent); });
  }
  window.setTimeout(scanHTMLForJSON, 1500);
  window.setTimeout(scanHTMLForJSON, 4000);

  // ---------- 主动请求 detail API 获取直链（解决 blob 场景） ----------
  // 当视频使用 MSE 播放（blob: URL）时，play_addr 直链仍存在于 API 响应中
  // 直接发起请求获取，不依赖被动拦截

  var __detailFetched = {};

  function extractAwemeIdFromUrl() {
    var path = window.location.pathname + window.location.search;
    var vMatch = path.match(/\/video\/(\d+)/);
    if (vMatch) return vMatch[1];
    var mMatch = path.match(/modal_id=(\d+)/);
    if (mMatch) return mMatch[1];
    var aMatch = path.match(/aweme_id=(\d+)/);
    if (aMatch) return aMatch[1];
    return null;
  }

  function proactiveFetchDetailApi() {
    if (!window.location.hostname.includes('douyin.com')) return;
    var awemeId = extractAwemeIdFromUrl();
    if (!awemeId || __detailFetched[awemeId]) return;
    __detailFetched[awemeId] = true;

    var detailUrl = 'https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=' + awemeId
      + '&aid=6383&device_platform=web&cookie_enabled=true';

    console.log('[DORAMI] 主动请求 detail API:', awemeId);
    originalFetch(detailUrl, {
      method: 'GET',
      credentials: 'include',
      headers: { 'Referer': 'https://www.douyin.com/' }
    }).then(function(resp) {
      return resp.text();
    }).then(function(text) {
      try {
        var data = originalJSONParse(text);
        if (data && data.aweme_detail) {
          var detail = data.aweme_detail;
          var urls = extractAllVideoUrls(detail);
          if (urls && urls.length > 0) {
            var bestUrl = urls[urls.length - 1];
            console.log('[DORAMI] ✅ 从 detail API 提取到直链:', bestUrl.substring(0, 80) + '...');
            dispatchVideoUrl(bestUrl, 2);  // 高优先级：API 提取
          } else {
            console.log('[DORAMI] ⚠️ detail API 响应中未找到 play_addr');
          }
          // 同时处理元数据
          processResponseData(data);
        }
      } catch (e) {
        console.log('[DORAMI] detail API 解析失败:', e.message);
        // 尝试从原始文本提取
        extractFromText(text);
      }
    }).catch(function(e) {
      console.log('[DORAMI] detail API 请求失败:', e.message);
    });
  }

  // 页面加载后延迟主动请求（等待 cookie/token 就绪）
  window.setTimeout(proactiveFetchDetailApi, 2000);
  window.setTimeout(proactiveFetchDetailApi, 5000);

  // 监听 URL 变化（SPA 路由切换时重新请求）
  var __lastHref = window.location.href;
  window.setInterval(function() {
    if (window.location.href !== __lastHref) {
      __lastHref = window.location.href;
      __urlPriority = 0;  // 切换视频时重置优先级
      window.setTimeout(proactiveFetchDetailApi, 1500);
    }
  }, 1000);

  console.log('[DORAMI] 网络拦截器已在 MAIN world 中激活');
})();
