/* mn-course-files.js — instructor file uploads for course Materials (MacroNations portals).
   Load with:  <script src="mn-course-files.js?v=1" data-fam="im" data-client="sb"></script>
   - Files go to the private "course-files" bucket at <fam>/<courseId>/<random>/<file name>.
   - A material row stores url = "mnfile:<path>". Clicking any such link (instructor or
     student view) opens a signed link that expires after 10 minutes.
   - Limits, also enforced by the database: 25 MB per file, 300 MB per course, and only
     documents / slides / spreadsheets / images / ZIP (videos stay as links). */
(function(){
  if (window.MNFiles) { return; }
  var BUCKET = 'course-files', PFX = 'mnfile:';
  var MAX = 25 * 1024 * 1024, QUOTA = 300 * 1024 * 1024;
  var TYPES = {
    pdf:'application/pdf', doc:'application/msword',
    docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ppt:'application/vnd.ms-powerpoint',
    pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xls:'application/vnd.ms-excel',
    xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    csv:'text/csv', txt:'text/plain', png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg',
    gif:'image/gif', webp:'image/webp', zip:'application/zip'
  };
  var me = document.currentScript;
  var cfg = { fam: (me && me.getAttribute('data-fam')) || null, clientName: (me && me.getAttribute('data-client')) || 'sb' };

  function client(){ return window[cfg.clientName] || window.sb || window.SB; }
  function mb(n){ return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB'; }
  function ext(name){ var m = /\.([A-Za-z0-9]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; }
  function safeName(name){
    var e = ext(name);
    var base = String(name || 'file').replace(/\.[^.]*$/, '');
    try { base = base.normalize('NFKD'); } catch (x) {}
    base = base.replace(/[^\w.-]+/g, '_').replace(/_+/g, '_').replace(/^[_.]+|[_.]+$/g, '').slice(0, 80) || 'file';
    return base + (e ? '.' + e : '');
  }
  function rand(){
    var a = new Uint8Array(8); (window.crypto || window.msCrypto).getRandomValues(a);
    return Array.prototype.map.call(a, function(b){ return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function isFileUrl(u){ return typeof u === 'string' && u.indexOf(PFX) === 0; }
  function pathOf(u){ return String(u).slice(PFX.length); }
  function fileName(u){ return pathOf(u).split('/').pop(); }
  function label(u){ return isFileUrl(u) ? ('Uploaded file · ' + fileName(u)) : u; }
  function esc(s){ return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

  function usage(courseId){
    var c = client(); if (!c || !cfg.fam) { return Promise.resolve(null); }
    return c.rpc('mn_course_files_usage', { p_fam: cfg.fam, p_course: String(courseId) })
      .then(function(r){ return (r && !r.error && r.data) ? r.data : null; }, function(){ return null; });
  }

  // Upload one file for a course. Resolves {url, path, name, size}; rejects with a readable message.
  function upload(file, courseId){
    var c = client();
    if (!c || !cfg.fam) { return Promise.reject('File upload is not set up on this page.'); }
    if (!courseId) { return Promise.reject('Choose a course first.'); }
    var e = ext(file.name), type = TYPES[e];
    if (!type) { return Promise.reject('That file type is not allowed. Use PDF, Word, PowerPoint, Excel, CSV, text, an image or a ZIP. For videos, paste a link instead.'); }
    if (file.size > MAX) { return Promise.reject('That file is ' + mb(file.size) + '. The limit is 25 MB per file — for larger files (especially videos) paste a link instead.'); }
    return usage(courseId).then(function(u){
      if (u && (Number(u.used) + file.size) > QUOTA) {
        throw 'This course has ' + mb(Math.max(0, QUOTA - Number(u.used))) + ' of upload space left (300 MB per course). Remove an older file or paste a link instead.';
      }
      var path = cfg.fam + '/' + courseId + '/' + rand() + '/' + safeName(file.name);
      return c.storage.from(BUCKET).upload(path, file, { contentType: type, upsert: false, cacheControl: '3600' }).then(function(r){
        if (r.error) {
          var m = String(r.error.message || r.error);
          if (/row-level security|policy|Unauthorized|403/i.test(m)) { m = 'Upload was refused: either you cannot edit this course, or the course has used its 300 MB of space.'; }
          throw m;
        }
        return { url: PFX + path, path: path, name: file.name, size: file.size };
      });
    });
  }

  // Open an uploaded file in a new tab through a short-lived signed link.
  function open(u){
    var c = client(); if (!c) { return; }
    var w = null; try { w = window.open('about:blank', '_blank'); } catch (x) {}
    if (w) { try { w.document.title = 'Opening…'; w.document.body.innerHTML = '<p style="font:14px system-ui;margin:24px;color:#555">Opening file…</p>'; } catch (x) {} }
    c.storage.from(BUCKET).createSignedUrl(pathOf(u), 600).then(function(r){
      if (r.error || !r.data || !r.data.signedUrl) {
        if (w) { try { w.close(); } catch (x) {} }
        alert('This file could not be opened' + (r.error ? ': ' + r.error.message : '.'));
        return;
      }
      if (w) { w.location.href = r.data.signedUrl; } else { window.location.href = r.data.signedUrl; }
    }, function(){ if (w) { try { w.close(); } catch (x) {} } alert('This file could not be opened.'); });
  }

  // Any link whose href is "mnfile:..." opens the file (works in every existing list).
  document.addEventListener('click', function(ev){
    var t = ev.target, a = (t && t.closest) ? t.closest('a[href^="' + PFX + '"]') : null;
    if (!a) { return; }
    ev.preventDefault(); ev.stopPropagation();
    open(a.getAttribute('href'));
  }, true);

  // Add "Upload a file" next to a material form's link box.
  // opts: { urlInput, titleInput, courseId: value or function, kindSelect (optional) }
  function attach(opts){
    var urlIn = opts && opts.urlInput; if (!urlIn || urlIn.getAttribute('data-mnfiles')) { return; }
    urlIn.setAttribute('data-mnfiles', '1');
    function cid(){ return (typeof opts.courseId === 'function') ? opts.courseId() : opts.courseId; }
    var box = document.createElement('div');
    box.style.cssText = 'margin-top:8px;font-size:12.5px;line-height:1.5;';
    box.innerHTML = '<label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;">' +
      '<span class="btn btn-ghost btn-sm ghost sm" role="button" tabindex="0" style="pointer-events:none;">↑ Upload a file instead</span>' +
      '<input type="file" style="position:absolute;width:1px;height:1px;opacity:0;" accept="' +
      Object.keys(TYPES).map(function(k){ return '.' + k; }).join(',') + '"></label> ' +
      '<span data-st style="opacity:.8;">PDF, Word, PowerPoint, Excel, CSV, images or ZIP · up to 25 MB each · 300 MB per course. Videos: paste a link.</span>';
    var field = urlIn.closest ? (urlIn.closest('.field') || urlIn.parentNode) : urlIn.parentNode;
    var row = field && field.parentNode;
    if (row && row.parentNode) { row.parentNode.insertBefore(box, row.nextSibling); } else { field.appendChild(box); }
    var inp = box.querySelector('input[type=file]'), st = box.querySelector('[data-st]');
    var lab = box.querySelector('label'), btn = box.querySelector('[role=button]');
    btn.addEventListener('keydown', function(e){ if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inp.click(); } });
    function showUsage(){
      var id = cid(); if (!id) { return; }
      usage(id).then(function(u){ if (u && st.getAttribute('data-busy') !== '1') { st.textContent = st.textContent.replace(/ · \d.*used$/, '') + ' · ' + mb(Number(u.used)) + ' of 300 MB used'; } });
    }
    showUsage();
    inp.addEventListener('change', function(){
      var f = inp.files && inp.files[0]; if (!f) { return; }
      st.setAttribute('data-busy', '1'); st.style.color = ''; st.textContent = 'Uploading ' + f.name + ' (' + mb(f.size) + ')…';
      lab.style.pointerEvents = 'none'; lab.style.opacity = '.6';
      upload(f, cid()).then(function(res){
        urlIn.value = res.url;
        if (opts.titleInput && !opts.titleInput.value.trim()) { opts.titleInput.value = f.name.replace(/\.[^.]*$/, ''); }
        if (opts.kindSelect) { var e = ext(f.name); if (e === 'ppt' || e === 'pptx') { opts.kindSelect.value = 'slides'; } }
        st.innerHTML = '✓ <b>' + esc(f.name) + '</b> uploaded. Check the title, then click <b>Add</b> to share it with students.';
      }, function(msg){
        st.style.color = 'var(--red, #c0392b)'; st.textContent = String(msg && msg.message ? msg.message : msg);
      }).then(function(){ st.removeAttribute('data-busy'); lab.style.pointerEvents = ''; lab.style.opacity = ''; inp.value = ''; });
    });
  }

  // Delete a material row and, if it was an uploaded file, the file itself.
  function deleteMaterial(table, id){
    var c = client();
    return c.from(table).select('url').eq('id', id).maybeSingle().then(function(r){
      var u = (r && r.data) ? r.data.url : null;
      return c.from(table).delete().eq('id', id).then(function(d){
        if (d && !d.error && isFileUrl(u)) {
          return c.storage.from(BUCKET).remove([pathOf(u)]).then(function(){ return d; }, function(){ return d; });
        }
        return d;
      });
    });
  }

  window.MNFiles = { init: function(fam, clientName){ cfg.fam = fam; if (clientName) { cfg.clientName = clientName; } },
    attach: attach, upload: upload, open: open, usage: usage, deleteMaterial: deleteMaterial,
    isFileUrl: isFileUrl, label: label, PREFIX: PFX, MAX_BYTES: MAX, QUOTA_BYTES: QUOTA };
})();
