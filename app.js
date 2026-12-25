const $ = s => document.querySelector(s);
const queue = [];
const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));

let working = false;
let cancelled = false;
let activeVideo = null;
let sharedAudioCtx = null;

const drop = $('#dropZone');
const imageInput = $('#imageInput');
const videoInput = $('#videoInput');
const list = $('#fileList');
const canvas = $('#canvas');

{
  const test = document.createElement('canvas');
  test.width = test.height = 1;
  if (!test.toDataURL('image/avif').startsWith('data:image/avif')) {
    document.querySelector('#imageFormat option[value="image/avif"]')?.remove();
  }
}

const isImage = f => f.type.startsWith('image/') || /\.(heic|heif|tif|tiff|svg|bmp|ico)$/i.test(f.name);
const isVideo = f => f.type.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv|avi|mpg|mpeg|mts|m2ts|3gp)$/i.test(f.name);
const pretty = n => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : (n / 1e3).toFixed(0) + ' KB';

function createHiddenVideo() {
  const v = document.createElement('video');
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.setAttribute('webkit-playsinline', '');
  v.className = 'media-stage';
  document.body.append(v);
  return v;
}

function disposeVideo(v, url) {
  if (v) {
    v.onloadedmetadata = v.onloadeddata = v.onseeked = v.onerror = v.onended = null;
    try { v.pause(); } catch {}
    v.removeAttribute('src');
    try { v.load(); } catch {}
    v.remove();
  }
  if (url) URL.revokeObjectURL(url);
}

function ensureAudioContext() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AC();
  }
  if (sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

let videoPreviewChain = Promise.resolve();
function captureVideoPreview(file) {
  const run = videoPreviewChain.then(() => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = createHiddenVideo();
    v.muted = true;
    v.defaultMuted = true;
    v.setAttribute('muted', '');
    v.preload = 'auto';

    let done = false;
    let sought = false;
    let seekFallbackTimer = null;
    const hardTimer = setTimeout(() => finish(new Error('預覽載入逾時')), 12000);

    const finish = (err, dataUrl) => {
      if (done) return;
      done = true;
      clearTimeout(hardTimer);
      clearTimeout(seekFallbackTimer);
      disposeVideo(v, url);
      err ? reject(err) : resolve(dataUrl);
    };

    const drawThumb = () => {
      if (done) return;
      if (!v.videoWidth || !v.videoHeight) {
        finish(new Error('瀏覽器無法讀取此影片畫面'));
        return;
      }
      try {
        const c = document.createElement('canvas');
        const ratio = Math.min(1, 180 / v.videoWidth, 180 / v.videoHeight);
        c.width = Math.max(1, Math.round(v.videoWidth * ratio));
        c.height = Math.max(1, Math.round(v.videoHeight * ratio));
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        finish(null, c.toDataURL('image/jpeg', 0.78));
      } catch (e) {
        finish(e);
      }
    };

    const captureFrame = () => {
      if (done) return;
      requestAnimationFrame(() => requestAnimationFrame(drawThumb));
    };

    const forceDecodeFirstFrame = () => {
      if (done) return;
      if (v.readyState >= 2 && v.videoWidth > 0) {
        captureFrame();
        return;
      }
      v.play().then(() => {
        try { v.pause(); } catch {}
        captureFrame();
      }).catch(() => {
        if (v.readyState >= 2 && v.videoWidth > 0) captureFrame();
        else finish(new Error('無法解碼影片縮圖'));
      });
    };

    const seekOrGrab = () => {
      if (done || sought) return;
      sought = true;
      if (!v.videoWidth || !v.videoHeight) {
        finish(new Error('瀏覽器不支援此影片編碼'));
        return;
      }
      const target = (isFinite(v.duration) && v.duration > 0.25) ? Math.min(0.5, v.duration * 0.1) : 0;
      if (target > 0) {
        v.onseeked = captureFrame;
        seekFallbackTimer = setTimeout(forceDecodeFirstFrame, 1500);
        try {
          v.currentTime = target;
        } catch {
          clearTimeout(seekFallbackTimer);
          forceDecodeFirstFrame();
        }
      } else {
        v.onloadeddata = captureFrame;
        if (v.readyState >= 2) captureFrame();
        else seekFallbackTimer = setTimeout(forceDecodeFirstFrame, 800);
      }
    };

    v.onerror = () => finish(new Error('瀏覽器無法讀取此影片格式'));
    v.onloadedmetadata = seekOrGrab;
    v.onloadeddata = () => { if (!sought) seekOrGrab(); };
    v.src = url;
    v.load();
  }));

  videoPreviewChain = run.catch(() => {});
  return run;
}

async function makePreview(item) {
  if (item.kind === '圖片') {
    if (!/\.(heic|heif|tif|tiff)$/i.test(item.file.name) && !/heic|heif|tiff/i.test(item.file.type)) {
      item.preview = URL.createObjectURL(item.file);
      item.previewObject = true;
      if (queue.includes(item)) updateItemUI(item);
      return;
    }
    try {
      const img = await loadImage(item.file);
      const c = document.createElement('canvas');
      const ratio = Math.min(1, 180 / img.width, 120 / img.height);
      c.width = Math.max(1, Math.round(img.width * ratio));
      c.height = Math.max(1, Math.round(img.height * ratio));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      img.close?.();
      item.preview = c.toDataURL('image/jpeg', 0.78);
    } catch {
      if (item.status === '已加入') item.status = '已加入（縮圖無法顯示）';
    }
    if (queue.includes(item)) updateItemUI(item);
    return;
  }

  if (item.kind === '影片') {
    try {
      item.preview = await captureVideoPreview(item.file);
    } catch {
      if (item.status === '已加入') item.status = '已加入（縮圖無法顯示）';
    }
    if (queue.includes(item)) updateItemUI(item);
  }
}

function showAdded(count) {
  if (!count) return;
  const toast = $('#toast');
  toast.textContent = `✓ 已加入 ${count} 個檔案`;
  toast.hidden = false;
  clearTimeout(showAdded.timer);
  showAdded.timer = setTimeout(() => { toast.hidden = true; }, 2600);
  if (innerWidth <= 680) {
    setTimeout(() => $('#queuePanel').scrollIntoView({ behavior: 'smooth', block: 'center' }), 180);
  }
}

function addFiles(files) {
  let added = 0;
  for (const f of files) {
    if (!isImage(f) && !isVideo(f)) continue;
    if (!queue.some(x => x.file.name === f.name && x.file.size === f.size)) {
      const item = { file: f, kind: isImage(f) ? '圖片' : '影片', status: '已加入', progress: 0, out: null, outName: '', preview: null, row: null };
      queue.push(item);
      makePreview(item);
      added++;
    }
  }
  render();
  showAdded(added);
}

function releasePreview(x) {
  if (x.previewObject && x.preview) URL.revokeObjectURL(x.preview);
}

function updateItemUI(x) {
  if (!x.row) {
    render();
    return;
  }
  const thumb = x.row.querySelector('.file-thumb');
  if (x.preview) {
    let img = thumb.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      img.alt = '';
      thumb.replaceChildren(img);
    }
    if (img.src !== x.preview) img.src = x.preview;
  }
  x.row.querySelector('.file-status').textContent = x.status;
  x.row.querySelector('.progress i').style.width = `${x.progress}%`;
  const save = x.row.querySelector('.save');
  if (x.out) {
    save.hidden = false;
    save.onclick = () => saveResult(x);
  } else {
    save.hidden = true;
  }
}

function render() {
  list.innerHTML = '';
  queue.forEach((x, i) => {
    const r = document.createElement('div');
    r.className = 'file-row';
    r.innerHTML = `<div class="file-thumb"><span>${x.kind === '圖片' ? 'IMG' : 'VID'}</span></div><div><div class="file-name"></div><div class="file-meta">${x.kind} · ${pretty(x.file.size)} · <span class="file-status"></span></div><div class="progress"><i style="width:${x.progress}%"></i></div></div><div class="row-actions"><button class="save" hidden>${isMobile ? '儲存／分享' : '下載'}</button><button class="remove" aria-label="移除">×</button></div>`;
    r.querySelector('.file-name').textContent = x.file.name;
    r.querySelector('.remove').onclick = () => {
      if (!working) {
        releasePreview(x);
        queue.splice(i, 1);
        render();
      }
    };
    x.row = r;
    updateItemUI(x);
    list.append(r);
  });
  $('#queuePanel').hidden = !queue.length;
  $('#fileCount').textContent = queue.length;
  $('#startButton').disabled = !queue.length || working;
  $('#clearButton').disabled = working;
  $('#summary').textContent = working ? '處理中，請保持頁面開啟' : queue.length ? `已加入 ${queue.length} 個檔案` : '尚未加入檔案';
  const done = queue.filter(x => x.out);
  $('#shareAllButton').hidden = !done.length;
  $('#zipButton').hidden = !done.some(x => x.kind === '圖片');
}

document.querySelectorAll('.type-tabs button').forEach(b => b.onclick = () => {
  document.querySelectorAll('.type-tabs button').forEach(x => x.classList.toggle('active', x === b));
  $('#imageSettings').hidden = b.dataset.tab !== 'image';
  $('#videoSettings').hidden = b.dataset.tab !== 'video';
});

const clampQuality = v => Math.max(1, Math.min(100, Number(v) || 1));
$('#quality').oninput = e => { $('#qualityNumber').value = e.target.value; };
$('#qualityNumber').oninput = e => { $('#quality').value = clampQuality(e.target.value); };
$('#qualityNumber').onblur = e => { e.target.value = clampQuality(e.target.value); };

$('#chooseImageButton').onclick = () => imageInput.click();
$('#chooseVideoButton').onclick = () => videoInput.click();
imageInput.onchange = () => { addFiles(imageInput.files); imageInput.value = ''; };
videoInput.onchange = () => { addFiles(videoInput.files); videoInput.value = ''; };

['dragenter', 'dragover'].forEach(n => drop.addEventListener(n, e => { e.preventDefault(); drop.classList.add('dragging'); }));
['dragleave', 'drop'].forEach(n => drop.addEventListener(n, e => { e.preventDefault(); drop.classList.remove('dragging'); }));
drop.ondrop = e => addFiles(e.dataTransfer.files);

$('#clearButton').onclick = () => { queue.forEach(releasePreview); queue.length = 0; render(); };
$('#cancelButton').onclick = () => { cancelled = true; try { activeVideo?.pause(); } catch {} };

const scriptLoads = {};
const loadScript = url => scriptLoads[url] ||= new Promise((ok, no) => {
  const s = document.createElement('script');
  s.src = url;
  s.onload = ok;
  s.onerror = () => {
    delete scriptLoads[url];
    s.remove();
    no(new Error('無法載入此格式的解碼元件，請確認網路連線'));
  };
  document.head.append(s);
});

let heicChain = Promise.resolve();
const decodeHeic = file => {
  const run = heicChain.then(async () => {
    try { return await createImageBitmap(file); } catch {}
    await loadScript('https://cdn.jsdelivr.net/npm/heic-to@1.6.7/dist/iife/heic-to.js');
    try { return await HeicTo({ blob: file, type: 'bitmap' }); }
    catch (e) { throw new Error('無法解碼此 HEIC 檔案' + (e?.message ? '（' + e.message + '）' : '')); }
  });
  heicChain = run.catch(() => {});
  return run;
};

async function loadImage(file) {
  if (/\.(heic|heif)$/i.test(file.name) || /heic|heif/i.test(file.type)) return decodeHeic(file);
  if (/\.(tif|tiff)$/i.test(file.name) || /tiff/i.test(file.type)) {
    await loadScript('https://cdn.jsdelivr.net/npm/utif@3.1.0/UTIF.js');
    const buf = await file.arrayBuffer();
    const pages = UTIF.decode(buf);
    if (!pages.length) throw new Error('無法讀取 TIFF');
    UTIF.decodeImage(buf, pages[0]);
    const rgba = UTIF.toRGBA8(pages[0]);
    return createImageBitmap(new ImageData(new Uint8ClampedArray(rgba), pages[0].width, pages[0].height));
  }
  return createImageBitmap(file);
}

const toBlob = (c, type, q) => new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error('瀏覽器不支援此輸出格式')), type, q));

async function processImage(item) {
  const img = await loadImage(item.file);
  const mw = Number($('#maxWidth').value) || img.width;
  const mh = Number($('#maxHeight').value) || img.height;
  const scale = Math.min(1, mw / img.width, mh / img.height);
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  img.close?.();

  const type = $('#imageFormat').value;
  const ext = type === 'image/jpeg' ? 'jpg' : type.split('/')[1];
  const base = item.file.name.replace(/\.[^.]+$/, '');
  let q = Number($('#quality').value) / 100;
  let blob = await toBlob(canvas, type, q);
  let limit = Number($('#imageLimit').value) || 0;
  if (limit) {
    limit *= ($('#imageUnit').value === 'MB' ? 1e6 : 1e3);
    if (type !== 'image/png') {
      let lo = 0.03, hi = q;
      for (let n = 0; n < 8; n++) {
        const mid = (lo + hi) / 2;
        const b = await toBlob(canvas, type, mid);
        if (b.size > limit) hi = mid;
        else { lo = mid; blob = b; }
      }
    }
    if (blob.size > limit) throw new Error('指定容量太小，請提高上限或縮小尺寸');
  }

  if ($('#keepSmaller').checked && blob.size >= item.file.size) {
    blob = item.file;
    item.outName = item.file.name;
  } else {
    item.outName = base + '_compressed.' + ext;
  }
  item.out = blob;
  item.progress = 100;
  item.status = `完成 · ${pretty(blob.size)}`;
}

function videoTarget() {
  return Number($('#targetSize').value) * ($('#sizeUnit').value === 'GB' ? 1e9 : 1e6);
}

function videoMimeCandidates() {
  if (typeof MediaRecorder === 'undefined') return [];
  return [
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4;codecs=avc1.640029,mp4a.40.2',
    'video/mp4;codecs=avc1.4d4029,mp4a.40.2',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=h264,aac',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm'
  ].filter(x => MediaRecorder.isTypeSupported(x));
}

function createRecorder(stream, videoBps, audioBps) {
  const candidates = videoMimeCandidates();
  if (!candidates.length) throw new Error('此瀏覽器不支援影片壓縮');
  let lastErr = null;
  for (const mime of candidates) {
    try {
      const rec = new MediaRecorder(stream, {
        mimeType: mime,
        videoBitsPerSecond: videoBps,
        audioBitsPerSecond: audioBps
      });
      return { rec, mime: rec.mimeType || mime };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('無法啟動影片編碼器');
}

async function processVideo(item) {
  const url = URL.createObjectURL(item.file);
  const v = createHiddenVideo();
  activeVideo = v;
  v.preload = 'auto';
  v.muted = false;
  v.volume = 1;

  let audioSource = null;
  let audioDest = null;
  let stream = null;
  let drawing = false;
  let rafId = 0;

  try {
    v.src = url;
    v.load();
    await new Promise((ok, no) => {
      v.onloadedmetadata = ok;
      v.onerror = () => no(new Error('瀏覽器無法讀取此影片格式'));
    });

    if (!v.videoWidth || !v.videoHeight) {
      throw new Error('瀏覽器不支援此影片畫面編碼，建議改用 Mac App');
    }

    const duration = v.duration;
    const target = videoTarget();
    if (!isFinite(duration) || duration <= 0 || target < 1e6) {
      throw new Error('影片長度或目標容量無效');
    }

    const scale = Math.min(1, 1920 / Math.max(v.videoWidth, v.videoHeight));
    canvas.width = Math.max(2, Math.round(v.videoWidth * scale / 2) * 2);
    canvas.height = Math.max(2, Math.round(v.videoHeight * scale / 2) * 2);
    const ctx = canvas.getContext('2d');

    const bitrate = Math.max(180000, Math.floor(target * 8 / duration * 0.92));
    const audioBps = Math.max(48000, Math.min(128000, Math.floor(bitrate * 0.15)));
    const maxVideoBps = Math.max(2000000, Math.min(16000000, Math.round(canvas.width * canvas.height * 8)));
    const videoBps = Math.max(120000, Math.min(maxVideoBps, bitrate - audioBps));

    if (v.readyState < 2) {
      await new Promise(ok => {
        const done = () => { v.onloadeddata = null; ok(); };
        v.onloadeddata = done;
        setTimeout(done, 1500);
      });
    }
    if (v.readyState >= 2) {
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
    }

    stream = canvas.captureStream(30);

    // 優先使用 Web Audio API 擷取音軌：支援 Chrome、Safari（含 iOS）與 Firefox，且不會從喇叭播出干擾聲音
    let audioAttached = false;
    const ac = ensureAudioContext();
    if (ac) {
      try {
        if (ac.state === 'suspended') await ac.resume();
        audioSource = ac.createMediaElementSource(v);
        audioDest = ac.createMediaStreamDestination();
        audioSource.connect(audioDest);
        const tracks = audioDest.stream.getAudioTracks();
        if (tracks.length) {
          tracks.forEach(t => stream.addTrack(t));
          audioAttached = true;
        }
      } catch {
        audioSource = null;
        audioDest = null;
      }
    }

    v.currentTime = 0;

    // 若瀏覽器無法走 Web Audio，退而求其次在開始播放後抓 video.captureStream() 音軌再建立 MediaRecorder
    if (!audioAttached) {
      await v.play();
      try {
        const cap = v.captureStream?.() || v.mozCaptureStream?.() || v.webkitCaptureStream?.();
        cap?.getAudioTracks?.().forEach(t => stream.addTrack(t));
      } catch {}
    }

    const { rec, mime } = createRecorder(stream, videoBps, audioBps);
    const chunks = [];
    rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    const stopped = new Promise((ok, no) => {
      rec.onstop = ok;
      rec.onerror = e => no(e.error || new Error('壓縮程序中斷'));
    });

    rec.start(1000);
    if (audioAttached) await v.play();

    drawing = true;
    let lastProgressInt = -1;
    const draw = () => {
      if (!drawing) return;
      if (v.readyState >= 2) {
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      }
      const pct = Math.min(99, v.currentTime / duration * 100);
      item.progress = pct;
      const pctInt = Math.floor(pct);
      if (pctInt !== lastProgressInt) {
        lastProgressInt = pctInt;
        updateItemUI(item);
      }
      rafId = requestAnimationFrame(draw);
    };
    draw();

    await new Promise((ok, no) => {
      const cleanupWatch = () => {
        clearInterval(watch);
        v.removeEventListener('ended', onEnd);
        v.removeEventListener('error', onErr);
      };
      const onEnd = () => { cleanupWatch(); ok(); };
      const onErr = () => { cleanupWatch(); no(new Error('影片播放中斷')); };
      v.addEventListener('ended', onEnd);
      v.addEventListener('error', onErr);
      const watch = setInterval(() => {
        if (cancelled) { cleanupWatch(); ok(); }
      }, 150);
    });

    drawing = false;
    cancelAnimationFrame(rafId);
    v.pause();
    if (rec.state !== 'inactive') rec.stop();
    await stopped;

    if (cancelled) throw new Error('已取消');
    const outBlob = new Blob(chunks, { type: mime });
    if (!outBlob.size) throw new Error('未產生有效輸出檔案');
    item.out = outBlob;
    item.outName = item.file.name.replace(/\.[^.]+$/, '') + '_compressed.' + (mime.includes('mp4') ? 'mp4' : 'webm');
    item.progress = 100;
    item.status = `完成 · ${pretty(item.out.size)}`;
  } finally {
    drawing = false;
    cancelAnimationFrame(rafId);
    try { audioSource?.disconnect(); } catch {}
    try { audioDest?.stream?.getTracks().forEach(t => t.stop()); } catch {}
    try { stream?.getTracks().forEach(t => t.stop()); } catch {}
    disposeVideo(v, url);
    if (activeVideo === v) activeVideo = null;
  }
}

async function shareFiles(items) {
  const files = items.filter(x => x.out).map(x => new File([x.out], x.outName, { type: x.out.type }));
  if (navigator.share && navigator.canShare?.({ files })) {
    await navigator.share({ files, title: '壓縮完成的檔案' });
    return true;
  }
  return false;
}

function downloadResult(item) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(item.out);
  a.download = item.outName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

async function saveResult(item) {
  if (isMobile) {
    try { if (await shareFiles([item])) return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  downloadResult(item);
}

if (!isMobile) {
  $('#shareAllButton').textContent = '全部個別下載';
  $('#zipButton').textContent = '打包 ZIP 下載';
}

$('#shareAllButton').onclick = async () => {
  if (!isMobile) {
    queue.filter(x => x.out).forEach((x, i) => setTimeout(() => downloadResult(x), i * 400));
    return;
  }
  try {
    if (!await shareFiles(queue)) {
      queue.filter(x => x.out).forEach((x, i) => setTimeout(() => saveResult(x), i * 300));
    }
  } catch (e) {
    if (e.name !== 'AbortError') alert('請改用每個檔案旁的「儲存／分享」');
  }
};

$('#zipButton').onclick = async () => {
  const imgs = queue.filter(x => x.out && x.kind === '圖片');
  await loadScript('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js');
  const zip = new JSZip();
  imgs.forEach(x => zip.file(x.outName, x.out));
  const blob = await zip.generateAsync({ type: 'blob' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'compressed_images.zip';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
};

$('#startButton').onclick = async () => {
  if (queue.some(x => x.kind === '影片')) {
    ensureAudioContext();
  }
  working = true;
  cancelled = false;
  $('#cancelButton').hidden = false;
  queue.forEach(x => { x.status = '準備處理'; x.progress = 0; x.out = null; });
  render();
  for (const item of queue) {
    if (cancelled) break;
    item.status = item.kind === '影片' ? '處理中（需播放完整片長）' : '處理中';
    updateItemUI(item);
    try {
      if (item.kind === '圖片') await processImage(item);
      else await processVideo(item);
    } catch (e) {
      item.status = e.message === '已取消' ? '已取消' : '失敗：' + e.message;
      item.progress = 0;
    }
    updateItemUI(item);
  }
  working = false;
  $('#cancelButton').hidden = true;
  render();
};

render();
