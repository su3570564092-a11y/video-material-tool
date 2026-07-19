(function (root, factory) {
  const api = factory();
  root.DoramiUtils = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function normalizeOpenCount(rawValue, total) {
    const count = Number(rawValue);
    if (!Number.isInteger(total) || total < 1) {
      throw new Error('暂无可打开的视频');
    }
    if (!Number.isInteger(count) || count < 1) {
      throw new Error('打开数量必须是大于 0 的整数');
    }
    return Math.min(count, total);
  }

  function takeVideoIds(videos, count) {
    const ids = [];
    for (const video of videos || []) {
      if (video && video.video_id) {
        ids.push(String(video.video_id));
      }
      if (ids.length >= count) break;
    }
    return ids;
  }

  function shouldCloseTab(hostname, enabled, responseOk) {
    const isDouyin = hostname === 'douyin.com' || hostname.endsWith('.douyin.com');
    return Boolean(enabled && responseOk && isDouyin);
  }

  function selectBestVisibleVideo(videos, viewportWidth, viewportHeight) {
    let bestVideo = null;
    let bestArea = 0;

    for (const video of videos || []) {
      if (!video || typeof video.getBoundingClientRect !== 'function') continue;
      const rect = video.getBoundingClientRect();
      const visibleWidth = Math.max(
        0,
        Math.min(rect.right, viewportWidth) - Math.max(rect.left, 0)
      );
      const visibleHeight = Math.max(
        0,
        Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0)
      );
      const visibleArea = visibleWidth * visibleHeight;
      if (visibleArea > bestArea) {
        bestArea = visibleArea;
        bestVideo = video;
      }
    }

    return bestVideo;
  }

  return {
    normalizeOpenCount,
    takeVideoIds,
    shouldCloseTab,
    selectBestVisibleVideo
  };
});
