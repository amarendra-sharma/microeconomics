/* ============================================================================
 * px-camera.js - MacroNations Proctor camera module (step 4)
 * ----------------------------------------------------------------------------
 * Loaded on demand by px-proctor.js only when an exam uses the camera
 * (settings.camera_mode 'flag' or 'block'), so camera-free exams pay nothing.
 *
 * Everything is analysed ON THE STUDENT'S DEVICE: face count, phone in view,
 * covered/blank camera, sustained talking. The server receives only events,
 * plus small evidence files written straight to private storage:
 *   photo-<t>.jpg   every photo_interval_sec (default 45 s) and on every flag
 *   clip-<t>.webm   9-second clip on serious flags (max clips_per_session, 8)
 *   id-<t>.jpg      ID photo at check-in (full camera resolution, student confirms it)
 *   glasses-<t>.jpg glasses held up to the camera (smart-glasses check)
 *   room-<t>.webm   room + desk scan at check-in (20 s)
 *   cam-/screen-<t>-<n>.webm   premium plan only: continuous low-res recording
 *
 * Face/phone detection uses Google MediaPipe Tasks (Apache-2.0), fetched from a
 * public CDN the first time it is needed. If it cannot load, the module keeps
 * taking photos and clips and the instructor reviews them by eye.
 *
 * Safari-safe ES5 (the MediaPipe loader runs in its own <script type=module>).
 * ==========================================================================*/
var PXCamera = (function () {
  'use strict';
  var VERSION = 'px-camera-2026-12-rules4';
  var MP_VER = '0.10.14';
  var MP_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@' + MP_VER;
  var FACE_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';
  var OBJ_MODEL = 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite';

  var K = null;   // context from px-proctor.js
  var V = null;   // live state

  function $(id) { return document.getElementById(id); }
  function now() { return Date.now(); }
  function setting(name, dflt) { var v = K.settings ? K.settings[name] : undefined; return (v === undefined || v === null) ? dflt : v; }

  // --------------------------------------------------------------- upload --
  function upload(blob, name) {
    if (!blob || !K) { return Promise.resolve(false); }
    return new Promise(function (r) { r(K.token ? K.token() : null); }).then(null, function () { return null; }).then(function (tok) {
      var h = { 'apikey': K.anonKey, 'Content-Type': blob.type || 'application/octet-stream', 'x-upsert': 'false' };
      if (tok && typeof tok === 'string') { h.Authorization = 'Bearer ' + tok; }
      return fetch(K.url.replace(/\/+$/, '') + '/storage/v1/object/' + K.bucket + '/' + K.prefix + name,
                   { method: 'POST', headers: h, body: blob });
    }).then(function (r) {
      if (!r.ok) { throw new Error('upload ' + r.status); }
      V.uploaded++;
      return true;
    }).then(null, function (e) {
      V.uploadFails++;
      if (V.uploadFails === 1 || V.uploadFails % 10 === 0) { K.record('evidence_upload_failed', { file: name.split('-')[0], count: V.uploadFails }); }
      return false;
    });
  }

  function stamp() { return String(now()); }

  // Resolves once the camera is delivering frames (or after `ms`).
  function ready(ms) {
    return new Promise(function (resolve) {
      var t0 = now();
      (function poll() {
        if (!V || !V.video) { resolve(false); return; }
        if (V.video.readyState >= 2 && V.video.videoWidth > 0) { resolve(true); return; }
        if (now() - t0 > ms) { resolve(false); return; }
        setTimeout(poll, 100);
      })();
    });
  }

  function photo(prefix) {
    if (!V || !V.video) { return Promise.resolve(null); }
    if (V.video.readyState < 2) {
      return prefix === 'photo' ? Promise.resolve(null) : ready(4000).then(function (okay) { return okay ? photo(prefix) : null; });
    }
    var c = V.canvas, g = c.getContext('2d');
    g.drawImage(V.video, 0, 0, c.width, c.height);
    return new Promise(function (resolve) {
      c.toBlob(function (blob) {
        var name = (prefix || 'photo') + '-' + stamp() + '.jpg';
        upload(blob, name).then(function (ok) { resolve(ok ? name : null); });
      }, 'image/jpeg', 0.6);
    });
  }

  function pickMime() {
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) { return null; }
    var list = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
    for (var i = 0; i < list.length; i++) { if (MediaRecorder.isTypeSupported(list[i])) { return list[i]; } }
    return null;
  }
  function ext(mime) { return mime && mime.indexOf('mp4') !== -1 ? 'mp4' : 'webm'; }

  // A sharp still for check-in (ID, glasses). Monitoring runs at 320x240, which is
  // too small to read an ID, so the camera is asked for up to 1280x720 for this
  // one shot and put back afterwards. Resolves { blob, w, h } (blob may be null).
  function still() {
    var tr = V && V.stream ? V.stream.getVideoTracks()[0] : null;
    var small = { width: 320, height: 240 };
    function grab() {
      return new Promise(function (resolve) {
        var w = V.video.videoWidth || 320, h = V.video.videoHeight || 240;
        var c = document.createElement('canvas'); c.width = w; c.height = h;
        try { c.getContext('2d').drawImage(V.video, 0, 0, w, h); } catch (e) { resolve({ blob: null, w: w, h: h }); return; }
        c.toBlob(function (b) { resolve({ blob: b, w: w, h: h }); }, 'image/jpeg', 0.88);
      });
    }
    function settle(minW, ms) {
      return new Promise(function (resolve) {
        var t0 = now();
        (function poll() {
          if (!V || !V.video) { resolve(); return; }
          if ((V.video.videoWidth || 0) >= minW || now() - t0 > ms) { setTimeout(resolve, 250); return; }
          setTimeout(poll, 100);
        })();
      });
    }
    var up = (tr && tr.applyConstraints)
      ? tr.applyConstraints({ width: { ideal: 1280 }, height: { ideal: 720 } }).then(function () { return settle(641, 2000); }, function () {})
      : Promise.resolve();
    return up.then(function () { return ready(4000); }).then(grab).then(function (shot) {
      if (tr && tr.applyConstraints) { tr.applyConstraints(small).then(null, function () {}); }
      return shot;
    });
  }

  // Record a short clip from a stream; resolves with the stored name (or null).
  function recordClip(stream, ms, prefix) {
    var mime = pickMime();
    if (!mime || !stream) { return Promise.resolve(null); }
    return new Promise(function (resolve) {
      var chunks = [], rec;
      try { rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 250000, audioBitsPerSecond: 32000 }); }
      catch (e) { resolve(null); return; }
      rec.ondataavailable = function (ev) { if (ev.data && ev.data.size) { chunks.push(ev.data); } };
      rec.onstop = function () {
        var blob = new Blob(chunks, { type: mime.split(';')[0] });
        var name = prefix + '-' + stamp() + '.' + ext(mime);
        upload(blob, name).then(function (ok) { resolve(ok ? name : null); });
      };
      rec.start();
      setTimeout(function () { try { rec.stop(); } catch (e2) { resolve(null); } }, ms);
    });
  }

  // ----------------------------------------------------------- evidence on flags --
  var CLIP_KINDS = { tab_hidden: 1, focus_lost_long: 1, multiple_faces: 1, phone_detected: 1, no_face: 1,
                     voice_detected: 1, camera_blocked: 1, synthetic_input: 1, canary_triggered: 1, automation_detected: 1 };
  function onFlag(kind) {
    if (!V || !V.active) { return; }
    photo('photo');
    if (!CLIP_KINDS[kind] || V.clipsLeft <= 0 || V.clipBusy || now() - V.lastClip < 30000) { return; }
    V.clipBusy = true; V.clipsLeft--; V.lastClip = now();
    recordClip(V.stream, 9000, 'clip').then(function (name) {
      V.clipBusy = false;
      if (name && V.active) { K.record('evidence_saved', { reason: kind, file: name }); }
    });
  }

  // --------------------------------------------------------------- checks --
  function frameStats() {
    var c = V.small, g = c.getContext('2d');
    try { g.drawImage(V.video, 0, 0, c.width, c.height); } catch (e) { return null; }
    var d = g.getImageData(0, 0, c.width, c.height).data, n = d.length / 4, sum = 0, sq = 0, i, y;
    for (i = 0; i < d.length; i += 4) { y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; sum += y; sq += y * y; }
    var mean = sum / n;
    return { mean: mean, sd: Math.sqrt(Math.max(0, sq / n - mean * mean)) };
  }

  // A condition must hold for `need` checks in a row before it is reported, and
  // is reported once per episode.
  function episode(key, on, need, kind, detail) {
    if (on) {
      V.run[key] = (V.run[key] || 0) + 1;
      if (V.run[key] === need) { K.record(kind, detail || {}); }
    } else { V.run[key] = 0; }
  }

  function check() {
    if (!V || !V.active || !V.video || V.video.readyState < 2) { return; }
    var st = frameStats();
    if (st) { episode('dark', st.mean < 14 || st.sd < 3.5, 3, 'camera_blocked', { brightness: Math.round(st.mean), contrast: Math.round(st.sd) }); }
    if (!V.vision) { return; }
    V.tick++;
    try {
      var faces = V.vision.faces(V.video);
      if (typeof faces === 'number') {
        episode('noface', faces === 0, 3, 'no_face');
        episode('multi', faces > 1, 2, 'multiple_faces', { faces: faces });
      }
      if (V.tick % 2 === 0 && V.vision.phone) {
        var ph = V.vision.phone(V.video);
        if (typeof ph === 'number') { episode('phone', ph >= 0.5, 2, 'phone_detected', { score: Math.round(ph * 100) / 100 }); }
      }
    } catch (e) { /* a failed detection is not evidence of anything */ }
  }

  function loadVision() {
    if (setting('detection', true) === false) { return Promise.resolve(null); }
    if (window.__pxFakeVision) { return Promise.resolve(window.__pxFakeVision); }       // tests
    if (window.__pxVision) { return Promise.resolve(window.__pxVision); }
    return new Promise(function (resolve) {
      var done = false;
      window.__pxVisionCallback = function (v) { if (!done) { done = true; resolve(v); } };
      var s = document.createElement('script');
      s.type = 'module';
      s.textContent =
        'import { FilesetResolver, FaceDetector, ObjectDetector } from "' + MP_BASE + '/vision_bundle.mjs";\n' +
        'try {\n' +
        '  const files = await FilesetResolver.forVisionTasks("' + MP_BASE + '/wasm");\n' +
        '  const face = await FaceDetector.createFromOptions(files, { baseOptions: { modelAssetPath: "' + FACE_MODEL + '" }, runningMode: "VIDEO", minDetectionConfidence: 0.5 });\n' +
        '  let obj = null;\n' +
        '  try { obj = await ObjectDetector.createFromOptions(files, { baseOptions: { modelAssetPath: "' + OBJ_MODEL + '" }, runningMode: "VIDEO", scoreThreshold: 0.35, categoryAllowlist: ["cell phone"] }); } catch (e) {}\n' +
        '  let t = 0;\n' +
        '  const ts = () => { const n = performance.now(); t = n > t ? n : t + 1; return t; };\n' +
        '  window.__pxVision = {\n' +
        '    faces: (v) => face.detectForVideo(v, ts()).detections.length,\n' +
        '    phone: obj ? (v) => { const r = obj.detectForVideo(v, ts()).detections; let m = 0; for (const d of r) { for (const c of d.categories) { if (c.score > m) m = c.score; } } return m; } : null\n' +
        '  };\n' +
        '  window.__pxVisionCallback(window.__pxVision);\n' +
        '} catch (e) { window.__pxVisionCallback(null); }\n';
      s.onerror = function () { if (!done) { done = true; resolve(null); } };
      document.head.appendChild(s);
      setTimeout(function () { if (!done) { done = true; resolve(null); } }, 25000);
    });
  }

  // ----------------------------------------------------------------- voice --
  function startVoice(stream) {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || !stream.getAudioTracks().length) { return; }
    try {
      var ctx = new AC(), src = ctx.createMediaStreamSource(stream), an = ctx.createAnalyser();
      an.fftSize = 1024; src.connect(an);
      V.audio = { ctx: ctx, an: an, buf: new Float32Array(an.fftSize), since: 0, last: 0 };
      V.timers.push(setInterval(function () {
        var a = V.audio, s = 0, i;
        a.an.getFloatTimeDomainData(a.buf);
        for (i = 0; i < a.buf.length; i++) { s += a.buf[i] * a.buf[i]; }
        var rms = Math.sqrt(s / a.buf.length);
        if (rms > 0.045) {
          if (!a.since) { a.since = now(); }
          if (now() - a.since > 2500 && now() - a.last > 20000) { a.last = now(); K.record('voice_detected', { level: Math.round(rms * 1000) / 1000 }); }
        } else { a.since = 0; }
      }, 250));
    } catch (e) { /* no audio analysis on this browser */ }
  }

  // ------------------------------------------------------- premium recording --
  function continuous(stream, prefix, bitrate) {
    var mime = pickMime(); if (!mime || !stream) { return null; }
    var n = 0, rec;
    try { rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrate, audioBitsPerSecond: 24000 }); }
    catch (e) { return null; }
    rec.ondataavailable = function (ev) {
      if (ev.data && ev.data.size) { n++; upload(new Blob([ev.data], { type: mime.split(';')[0] }), prefix + '-' + stamp() + '-' + n + '.' + ext(mime)); }
    };
    rec.start(60000);
    return rec;
  }

  function startScreen() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      return Promise.reject(new Error('This browser cannot share the screen.'));
    }
    return navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 2, displaySurface: 'monitor' }, audio: false })
      .then(function (s) {
        var tr = s.getVideoTracks()[0], set = tr && tr.getSettings ? tr.getSettings() : {};
        V.screen = s;
        K.record('screen_share_started', { surface: set.displaySurface || null });
        if (set.displaySurface && set.displaySurface !== 'monitor') { K.record('screen_share_partial', { surface: set.displaySurface }); }
        tr.onended = function () {
          if (V && V.active) {
            K.record('screen_share_stopped');
            K.overlay('Screen sharing stopped', 'This exam records your screen. Sharing stopped and this was recorded.', 'Share entire screen again',
                      function () { startScreen().then(function () { V.screenRec = continuous(V.screen, 'screen', 200000); }, function () {}); });
          }
        };
        return s;
      });
  }

  // ------------------------------------------------------------ check-in UI --
  function panel(html) {
    var d = $('pxCheckin');
    if (!d) {
      d = document.createElement('div'); d.id = 'pxCheckin';
      d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true');
      d.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:2147483646;background:rgba(8,6,20,.95);display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;color:#e9e4ff;';
      document.body.appendChild(d);
    }
    d.innerHTML = '<div style="max-width:480px;width:92vw;text-align:center;padding:20px;">' + html + '</div>';
    var slot = $('pxCheckinVideo');
    if (slot && V.preview) { slot.appendChild(V.preview); }
    return d;
  }
  function btn(id, label, primary) {
    return '<button id="' + id + '" style="margin:6px;cursor:pointer;padding:10px 18px;border-radius:8px;font-size:14px;font-weight:600;' +
      (primary ? 'border:none;background:#7c5cff;color:#fff;' : 'border:1px solid #6b5fa0;background:transparent;color:#e9e4ff;') + '">' + label + '</button>';
  }
  function step(title, text, buttons) {
    return '<div style="font-size:18px;font-weight:700;margin-bottom:6px;">' + title + '</div>' +
      '<div style="font-size:13px;color:#b3a9d6;margin-bottom:12px;">' + text + '</div>' +
      '<div id="pxCheckinVideo" style="display:flex;justify-content:center;margin-bottom:12px;"></div>' + buttons;
  }
  function on(id, fn) { var b = $(id); if (b) { b.addEventListener('click', fn); } }

  function checkIn() {
    var needId = setting('id_check', true) !== false;
    var needRules = setting('rules_ack', true) !== false;
    var needGlasses = setting('glasses_check', true) !== false;
    var room = setting('room_scan', 'optional');          // 'required' | 'optional' | 'off'
    var premium = !!K.settings.premium_recording;
    return new Promise(function (resolve) {
      function close() { var d = $('pxCheckin'); if (d && d.parentNode) { d.parentNode.removeChild(d); } dock(); resolve(); }
      // Last step: one click that also puts the exam in fullscreen (needs a user gesture).
      function finish() {
        var what = (K.label === 'quiz') ? 'quiz' : 'exam';
        panel(step('All set', 'Your camera is on. The ' + what + ' opens in fullscreen; stay in it until you submit.',
                   btn('pxGo', 'Start ' + what, true)));
        on('pxGo', function () { if (K.ready) { K.ready(); } close(); });
      }
      function screenStep() {
        if (!premium) { finish(); return; }
        panel(step('Share your entire screen', 'This exam records your screen at low resolution. Choose <b>Entire screen</b> in the next window.',
                   btn('pxShare', 'Share entire screen', true)));
        on('pxShare', function () {
          startScreen().then(function () { V.screenRec = continuous(V.screen, 'screen', 200000); finish(); },
                             function () { K.record('screen_share_stopped', { at: 'check-in' }); screenStep(); });
        });
      }
      function roomStep() {
        if (room === 'off') { screenStep(); return; }
        panel(step('Room scan', 'Slowly turn your camera (or laptop) around the whole room, then <b>tilt it down to show your entire desk surface</b>: the area around and in front of your keyboard, with nothing on it except what is allowed. Recording lasts 20 seconds.' + (room === 'required' ? '' : ' Skipping is recorded and shown to your instructor.'),
                   btn('pxRoom', 'Start 20-second room and desk scan', true) + (room === 'required' ? '' : btn('pxRoomSkip', 'Skip', false))));
        on('pxRoomSkip', function () { K.record('room_scan_skipped'); screenStep(); });
        on('pxRoom', function () {
          var b = $('pxRoom'); if (b) { b.disabled = true; b.textContent = 'Recording…'; }
          recordClip(V.stream, 20000, 'room').then(function (name) {
            if (name) { K.record('room_scan_done', { file: name }); } else { K.record('room_scan_skipped', { reason: 'could not record' }); }
            screenStep();
          });
        });
      }
      // Take a sharp photo after a 3-second countdown, show it, and let the student
      // retake it before it is saved. Upload failures are retried, never skipped silently.
      function capture(o) {
        function live() {
          panel(step(o.title, o.text, btn('pxSnap', o.button, true) + (o.extra || '')));
          if (o.wire) { o.wire(); }
          on('pxSnap', function () {
            var b = $('pxSnap'), n = 3;
            if (b) { b.disabled = true; }
            (function tick() {
              if (n > 0) { if (b) { b.textContent = 'Hold still… ' + n; } n--; setTimeout(tick, 1000); return; }
              if (b) { b.textContent = 'Taking photo…'; }
              still().then(review);
            })();
          });
        }
        function review(shot) {
          if (!shot || !shot.blob) { o.fail('could not capture'); return; }
          var url = null; try { url = URL.createObjectURL(shot.blob); } catch (e) { url = null; }
          panel('<div style="font-size:18px;font-weight:700;margin-bottom:6px;">Check the photo</div>' +
            '<div style="font-size:13px;color:#b3a9d6;margin-bottom:12px;">' + o.check + '</div>' +
            (url ? '<img src="' + url + '" alt="" style="max-width:100%;max-height:52vh;border-radius:10px;display:block;margin:0 auto 12px;">' : '') +
            '<div id="pxSnapMsg" style="font-size:12px;color:#ffb4b4;min-height:16px;margin-bottom:6px;"></div>' +
            btn('pxUse', 'Use this photo', true) + btn('pxRetake', 'Retake', false));
          var tries = 0;
          on('pxRetake', function () { if (url) { try { URL.revokeObjectURL(url); } catch (e) {} } live(); });
          on('pxUse', function () {
            var b = $('pxUse'), r = $('pxRetake'); if (b) { b.disabled = true; b.textContent = 'Saving…'; } if (r) { r.disabled = true; }
            var name = o.prefix + '-' + stamp() + '.jpg';
            upload(shot.blob, name).then(function (ok) {
              if (ok) { if (url) { try { URL.revokeObjectURL(url); } catch (e) {} } K.record(o.event, { file: name, w: shot.w, h: shot.h }); o.next(); return; }
              tries++;
              var m = $('pxSnapMsg'); if (m) { m.textContent = 'The photo could not be saved. Check your internet connection and try again.'; }
              if (b) { b.disabled = false; b.textContent = 'Try saving again'; } if (r) { r.disabled = false; }
              if (tries >= 2 && !$('pxSnapSkip')) {
                var sk = document.createElement('button'); sk.id = 'pxSnapSkip'; sk.textContent = 'Continue without it (your instructor is told)';
                sk.style.cssText = 'margin:6px;cursor:pointer;padding:8px 14px;border-radius:8px;font-size:12px;border:1px solid #6b5fa0;background:transparent;color:#b3a9d6;';
                sk.addEventListener('click', function () { o.fail('upload failed'); });
                b.parentNode.appendChild(sk);
              }
            });
          });
        }
        live();
      }
      function glassesStep() {
        if (!needGlasses) { roomStep(); return; }
        panel(step('Glasses check', 'Smart glasses (glasses with a camera, speaker or display) are not allowed. Are you wearing glasses right now?',
                   btn('pxGlYes', 'Yes, I wear glasses', true) + btn('pxGlNo', 'No glasses', false)));
        on('pxGlNo', function () { K.record('glasses_none_declared'); roomStep(); });
        on('pxGlYes', function () {
          capture({ title: 'Show your glasses', button: 'Take photo of glasses', prefix: 'glasses', event: 'glasses_checked',
            text: 'Take your glasses off and hold them close to the camera so the front and one arm (the side piece) are clearly visible. Put them back on afterwards.',
            check: 'Are the front and the side of your glasses clearly visible?',
            next: roomStep,
            fail: function (why) { K.record('glasses_capture_failed', { reason: why }); roomStep(); } });
        });
      }
      function idStep() {
        if (!needId) { glassesStep(); return; }
        capture({ title: 'Show your ID', button: 'Take ID photo', prefix: 'id', event: 'id_captured',
          text: 'Hold your student ID (or photo ID) next to your face, with the photo side facing the camera and close enough to read. The photo is taken after a 3-second countdown.',
          check: 'Can you read the name on your ID and see your face? If not, retake it closer to the camera with more light.',
          next: glassesStep,
          fail: function (why) { K.record('id_capture_failed', { reason: why }); glassesStep(); } });
      }
      function rulesStep() {
        if (!needRules) { idStep(); return; }
        panel('<div style="font-size:18px;font-weight:700;margin-bottom:8px;">Exam rules</div>' +
          '<div style="text-align:left;font-size:13px;line-height:1.5;color:#d9d2f5;margin:0 auto 12px;max-width:420px;">Not allowed during this exam:<ul style="margin:6px 0 0 18px;padding:0;">' +
          '<li><b>Smart glasses</b> (any glasses with a camera, speaker or display)</li>' +
          '<li>Earbuds, headphones or hearing devices other than medical ones</li>' +
          '<li>Phones, smartwatches, tablets or a second computer</li>' +
          '<li>Other people in the room, and help from anyone or any AI tool</li>' +
          '<li>Browser extensions that add panels to the page (Grammarly, AI helpers, translators): turn them off first</li></ul>' +
          '<div style="margin-top:8px;">Also:</div><ul style="margin:4px 0 0 18px;padding:0;">' +
          '<li><b>Stay on this page</b> from now until you submit. Switching tabs or apps, or minimising the window, is recorded, even during these check-in steps.</li>' +
          '<li>Need to calculate? Use the <b>Calculator</b> button inside the quiz. Do not use a phone or a separate calculator.</li>' +
          '<li><b>Keep your whole face in the camera</b> the entire time: sit facing the screen, with light in front of you, not behind.</li>' +
          '<li>Do the <b>room and desk scan</b>: show the whole room, then your entire desk surface. Skipping it is recorded and shown to your instructor.</li></ul>' +
          '<div style="margin-top:8px;color:#b3a9d6;">Your camera, microphone and this window are monitored, and photos are saved for your instructor.</div></div>' +
          '<label style="display:flex;gap:8px;align-items:flex-start;justify-content:center;font-size:13px;margin-bottom:10px;cursor:pointer;">' +
          '<input type="checkbox" id="pxRulesOk" style="margin-top:3px;"> <span>I am not using any of these, and I agree to the rules.</span></label>' +
          btn('pxRulesGo', 'Continue', true));
        var c = $('pxRulesOk'), g = $('pxRulesGo');
        if (g) { g.disabled = true; g.style.opacity = '.5'; }
        if (c) { c.addEventListener('change', function () { if (g) { g.disabled = !c.checked; g.style.opacity = c.checked ? '1' : '.5'; } }); }
        on('pxRulesGo', function () { if (!c || !c.checked) { return; } K.record('rules_acknowledged'); idStep(); });
      }
      rulesStep();
    });
  }

  // Small live preview in the corner during the exam.
  function dock() {
    var d = document.createElement('div'); d.id = 'pxCam';
    d.style.cssText = 'position:fixed;bottom:14px;right:14px;z-index:2147483644;background:#0c0a18;border:1px solid #3a2f60;border-radius:10px;padding:5px;';
    V.preview.style.cssText = 'width:120px;height:90px;border-radius:8px;object-fit:cover;display:block;';
    d.appendChild(V.preview);
    var l = document.createElement('div');
    l.style.cssText = 'font:600 9px/1.3 system-ui;color:#9b87e0;text-align:center;margin-top:3px;';
    l.textContent = '🔴 Camera and sound monitored';
    d.appendChild(l); document.body.appendChild(d);
  }

  // ------------------------------------------------------------- lifecycle --
  // ctx: { url, anonKey, token(), bucket, prefix, settings, record(kind, detail), overlay(...) }
  function begin(ctx) {
    K = ctx;
    V = { active: true, timers: [], run: {}, tick: 0, uploaded: 0, uploadFails: 0,
          clipsLeft: setting('clips_per_session', 8), clipBusy: false, lastClip: 0, vision: null };
    var mode = setting('camera_mode', 'flag');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      K.record('camera_denied', { reason: 'unsupported browser' });
      return mode === 'block' ? Promise.reject(new Error('This exam needs a camera, and this browser cannot use one.')) : Promise.resolve(false);
    }
    return navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 240, frameRate: 15 }, audio: true })
      .then(null, function () { return navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 240 }, audio: false }); })
      .then(function (stream) {
        V.stream = stream;
        var v = document.createElement('video'); v.muted = true; v.autoplay = true; v.playsInline = true;
        v.setAttribute('playsinline', ''); v.srcObject = stream;
        V.video = v;
        V.preview = document.createElement('video'); V.preview.muted = true; V.preview.autoplay = true; V.preview.playsInline = true;
        V.preview.setAttribute('playsinline', ''); V.preview.srcObject = stream;
        V.preview.style.cssText = 'width:320px;max-width:80vw;border-radius:10px;background:#000;';
        try { v.play(); V.preview.play(); } catch (e) { /* autoplay */ }
        V.canvas = document.createElement('canvas'); V.canvas.width = 320; V.canvas.height = 240;
        V.small = document.createElement('canvas'); V.small.width = 64; V.small.height = 48;
        var tr = stream.getVideoTracks()[0];
        if (tr) { tr.onended = function () { if (V && V.active) { K.record('camera_off'); } }; }
        K.record('camera_started', { audio: stream.getAudioTracks().length > 0 });
        startVoice(stream);
        loadVision().then(function (vis) { if (V) { V.vision = vis; } });
        return checkIn().then(function () {
          photo('photo');
          V.timers.push(setInterval(function () { photo('photo'); }, Math.max(15, setting('photo_interval_sec', 45)) * 1000));
          V.timers.push(setInterval(check, 4000));
          if (K.settings.premium_recording) { V.camRec = continuous(stream, 'cam', 150000); }
          return true;
        });
      }, function (err) {
        K.record('camera_denied', { reason: (err && err.name) || 'denied' });
        if (mode === 'block') { throw new Error('This exam needs your camera. Allow camera access and start again.'); }
        return false;
      });
  }

  function stop() {
    if (!V) { return; }
    V.active = false;
    var i;
    for (i = 0; i < V.timers.length; i++) { clearInterval(V.timers[i]); }
    try { if (V.camRec && V.camRec.state !== 'inactive') { V.camRec.stop(); } } catch (e) { /* ignore */ }
    try { if (V.screenRec && V.screenRec.state !== 'inactive') { V.screenRec.stop(); } } catch (e2) { /* ignore */ }
    var streams = [V.stream, V.screen];
    setTimeout(function () {     // let the last recording chunk flush first
      for (var j = 0; j < streams.length; j++) {
        if (streams[j]) { streams[j].getTracks().forEach(function (t) { try { t.stop(); } catch (e3) { /* ignore */ } }); }
      }
    }, 800);
    try { if (V.audio && V.audio.ctx) { V.audio.ctx.close(); } } catch (e4) { /* ignore */ }
    var d = $('pxCam'); if (d && d.parentNode) { d.parentNode.removeChild(d); }
    var c = $('pxCheckin'); if (c && c.parentNode) { c.parentNode.removeChild(c); }
  }

  return { version: VERSION, begin: begin, stop: stop, onFlag: onFlag,
           _state: function () { return V ? { uploaded: V.uploaded, failed: V.uploadFails, vision: !!V.vision, clipsLeft: V.clipsLeft } : null; } };
})();
if (typeof module !== 'undefined' && module.exports) { module.exports = PXCamera; }
