chrome.runtime.onMessage.addListener((message) => {
    if (message.action === 'process_video_chunks') {
      downloadAndMergeChunks(message.url, message.filename);
    }
  });
  
  async function downloadAndMergeChunks(targetUrl, targetFilename) {
    try {
      // 探测服务器资源情况并获取确切的字节总长度
      const headRequest = await fetch(targetUrl, { method: 'HEAD' });
      const totalBytes = Number(headRequest.headers.get('content-length'));
      
      // 若平台屏蔽了 HEAD 请求或未返回长度，降级采用单线程直连保障稳定性
      if (!totalBytes || totalBytes === 0) {
        passToBackground(targetUrl, targetFilename);
        return;
      }
  
      // 锚定浏览器物理并发上限，最大化利用信道
      const maxThreads = 6;
      const chunkSize = Math.ceil(totalBytes / maxThreads);
      const chunkPromises = [];
  
      // 划分数据区间，装填并发任务队列
      for (let i = 0; i < maxThreads; i++) {
        const startByte = i * chunkSize;
        const endByte = i === maxThreads - 1 ? totalBytes - 1 : (i + 1) * chunkSize - 1;
        
        const fetchTask = fetch(targetUrl, {
          headers: { 'Range': `bytes=${startByte}-${endByte}` }
        }).then(response => {
          if (!response.ok) throw new Error('分片请求遭到拒绝');
          return response.arrayBuffer();
        });
        
        chunkPromises.push(fetchTask);
      }
  
      // 同时放出所有请求，并等待所有碎片集齐
      const downloadedBuffers = await Promise.all(chunkPromises);
  
      // 将零散的二进制碎片按顺序重组成完整的视频文件
      const videoBlob = new Blob(downloadedBuffers, { type: 'video/mp4' });
      const localBlobUrl = URL.createObjectURL(videoBlob);
  
      // 将合并后的临时对象地址回传给后台控制器以触发落盘下载
      passToBackground(localBlobUrl, targetFilename);
  
    } catch (error) {
      // 面对极其严苛的服务器防盗链策略，平滑回退至常规单通道下载
      passToBackground(targetUrl, targetFilename);
    }
  }
  
  // 封装向后台回传最终下载指令的统一函数
  function passToBackground(downloadUrl, saveFilename) {
    chrome.runtime.sendMessage({
      action: 'execute_local_download',
      blobUrl: downloadUrl,
      filename: saveFilename
    });
  }