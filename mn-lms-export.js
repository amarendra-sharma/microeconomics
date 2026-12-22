/* mn-lms-export.js — "Export for LMS": turns a MacroNations gradebook CSV into a
 * file that Brightspace (D2L), Canvas, Blackboard or Moodle can import.
 * Shared by every MacroNations course portal. ES5 only (Safari-safe).
 *
 * Hook: each portal's gradebook export calls
 *   if(window.MNLms && MNLms.take(csvText, fileBase)){ return; }
 * just before it downloads its CSV. MNLms.run() arms that hook and clicks the
 * portal's own export (#csvBtn, or exportGradebook()), so every course keeps its
 * own grade maths and this file only reformats the result.
 *
 * Students in an LMS are identified by IDs MacroNations does not have
 * (Brightspace OrgDefinedId, Canvas user ID, Blackboard username), so for those
 * systems the instructor uploads the LMS's own gradebook export as a roster and
 * students are matched by email, then username, then name.
 */
(function(global){
  'use strict';
  var pending = null;

  var LMS = {
    brightspace: { label:'Brightspace (D2L)', roster:true,
      howto:'In Brightspace: Grades \u2192 Export. Under Key Field pick <b>Org Defined ID</b>; under User Details tick <b>Last Name, First Name</b> and <b>Email</b>; export as CSV. Upload that file here.',
      importHelp:'In Brightspace: Grades \u2192 Enter Grades \u2192 Import \u2192 choose this file. If it says an item does not exist, let it create the new grade item.' },
    canvas: { label:'Canvas', roster:true,
      howto:'In Canvas: Grades \u2192 Export \u2192 Export Entire Gradebook. Upload that CSV here.',
      importHelp:'In Canvas: Grades \u2192 Import \u2192 choose this file. New columns are created as new assignments worth 100 points.' },
    blackboard: { label:'Blackboard', roster:true,
      howto:'In Blackboard: Grade Center \u2192 Work Offline \u2192 Download (full Grade Center, comma or tab delimited). Upload that file here.',
      importHelp:'In Blackboard: Grade Center \u2192 Work Offline \u2192 Upload \u2192 choose this file. Columns that do not exist yet are created.' },
    moodle: { label:'Moodle', roster:false,
      howto:'',
      importHelp:'In Moodle: Grades \u2192 Import \u2192 CSV file. Map \u201cEmail address\u201d to \u201cEmail address\u201d and each grade column to a new grade item.' },
    generic: { label:'Other LMS (name + email)', roster:false,
      howto:'',
      importHelp:'A plain file with name, email and one column per grade (0\u2013100). Most LMSs can import this by email.' }
  };

  function esc(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
  function norm(s){ return String(s||'').toLowerCase().replace(/[^a-z0-9 ]+/g,' ').replace(/\s+/g,' ').replace(/^ | $/g,''); }
  function cleanId(s){ return String(s||'').replace(/^#/,'').replace(/^\s+|\s+$/g,'').toLowerCase(); }
  function local(email){ var e=String(email||'').toLowerCase(); var i=e.indexOf('@'); return i>0?e.slice(0,i):e; }

  /* ---- CSV ---- */
  function parseCSV(text){
    text = String(text||'').replace(/^\uFEFF/,'');
    var first = text.split(/\r?\n/)[0] || '';
    var delim = (first.split('\t').length > first.split(',').length) ? '\t' : ',';
    var rows=[], row=[], cell='', q=false, i, ch;
    for(i=0;i<text.length;i++){
      ch=text.charAt(i);
      if(q){
        if(ch==='"'){ if(text.charAt(i+1)==='"'){ cell+='"'; i++; } else { q=false; } }
        else { cell+=ch; }
      } else if(ch==='"'){ q=true; }
      else if(ch===delim){ row.push(cell); cell=''; }
      else if(ch==='\n' || ch==='\r'){
        if(ch==='\r' && text.charAt(i+1)==='\n'){ i++; }
        row.push(cell); cell=''; rows.push(row); row=[];
      } else { cell+=ch; }
    }
    if(cell!=='' || row.length){ row.push(cell); rows.push(row); }
    return rows.filter(function(r){ return r.length>1 || (r[0]||'')!==''; });
  }
  function csvCell(v){ v = v==null ? '' : String(v); return /[",\n\r]/.test(v) ? '"'+v.replace(/"/g,'""')+'"' : v; }
  function toCSV(rows){ return rows.map(function(r){ return r.map(csvCell).join(','); }).join('\r\n') + '\r\n'; }

  function readFile(file, cb){
    var fr = new FileReader();
    fr.onload = function(){
      var buf = new Uint8Array(fr.result), enc='utf-8';
      if(buf.length>1 && buf[0]===0xFF && buf[1]===0xFE){ enc='utf-16le'; }
      else if(buf.length>1 && buf[0]===0xFE && buf[1]===0xFF){ enc='utf-16be'; }
      var text;
      try { text = new TextDecoder(enc).decode(buf); }
      catch(e){ text = ''; for(var i=0;i<buf.length;i++){ text += String.fromCharCode(buf[i]); } }
      cb(text);
    };
    fr.onerror = function(){ cb(null); };
    fr.readAsArrayBuffer(file);
  }

  /* ---- MacroNations gradebook ---- */
  function readGradebook(text){
    var rows = parseCSV(text); if(!rows.length){ return null; }
    var head = rows[0], ni=-1, ei=-1, cols=[], i;
    for(i=0;i<head.length;i++){
      var h=String(head[i]).replace(/^\s+|\s+$/g,'');
      if(ni<0 && /^(student|name|student name)$/i.test(h)){ ni=i; continue; }
      if(ei<0 && /^e-?mail$/i.test(h)){ ei=i; continue; }
    }
    var students = rows.slice(1).map(function(r){ return { name:(ni>=0?r[ni]:'')||'', email:String((ei>=0?r[ei]:'')||'').replace(/^\s+|\s+$/g,''), row:r }; })
      .filter(function(s){ return s.name || s.email; });
    for(i=0;i<head.length;i++){
      if(i===ni || i===ei){ continue; }
      var numeric=0, filled=0;
      students.forEach(function(s){ var v=String(s.row[i]==null?'':s.row[i]).replace(/%$/,''); if(v!==''){ filled++; if(!isNaN(Number(v))){ numeric++; } } });
      if(filled && numeric===filled){ cols.push({ ix:i, header:head[i], label:String(head[i]).replace(/%+$/,'').replace(/^\s+|\s+$/g,'') }); }
    }
    var pick = -1, pats=[/^final grade$/i, /^final( grade| %)?$/i, /^total$/i, /^weighted$/i, /^overall/i];
    for(var p=0;p<pats.length && pick<0;p++){ for(i=0;i<cols.length;i++){ if(pats[p].test(cols[i].label)){ pick=i; break; } } }
    if(pick<0 && cols.length){ pick=cols.length-1; }
    cols.forEach(function(c,k){ c.on = (k===pick); });
    return { students:students, cols:cols };
  }

  /* ---- LMS roster ---- */
  function readRoster(text){
    var rows = parseCSV(text); if(!rows.length){ return null; }
    var head = rows[0].map(function(h){ return String(h).replace(/^\s+|\s+$/g,''); });
    function find(re){ for(var i=0;i<head.length;i++){ if(re.test(head[i])){ return i; } } return -1; }
    var R = { head:head, ix:{
      org: find(/^org ?defined ?id$/i), user: find(/^user ?name$/i), email: find(/e-?mail/i),
      first: find(/^first ?name$/i), last: find(/^last ?name$/i), student: find(/^student( name)?$/i),
      cid: find(/^id$/i), sisUser: find(/^sis user id$/i), sisLogin: find(/^sis login id$/i), section: find(/^section$/i),
      studentId: find(/^student id$/i) }, people:[] };
    rows.slice(1).forEach(function(r){
      var st = R.ix.student>=0 ? String(r[R.ix.student]||'') : '';
      if(/points possible/i.test(st) || /^\s*student,\s*test\s*$/i.test(st)){ return; }
      var first = R.ix.first>=0 ? r[R.ix.first] : '', last = R.ix.last>=0 ? r[R.ix.last] : '';
      if(!first && !last && st){
        if(st.indexOf(',')>0){ last=st.split(',')[0]; first=st.split(',').slice(1).join(','); }
        else { var parts=st.split(/\s+/); first=parts[0]; last=parts.slice(1).join(' '); }
      }
      var p = { row:r, first:String(first||'').replace(/^\s+|\s+$/g,''), last:String(last||'').replace(/^\s+|\s+$/g,''),
        email: R.ix.email>=0 ? String(r[R.ix.email]||'').toLowerCase().replace(/^\s+|\s+$/g,'') : '',
        ids: [] };
      [R.ix.user, R.ix.sisLogin].forEach(function(k){ if(k>=0 && r[k]){ p.ids.push(cleanId(r[k])); } });
      if(!p.first && !p.last && !p.email && !p.ids.length){ return; }
      R.people.push(p);
    });
    return R;
  }

  function match(students, R){
    var byEmail={}, byId={}, byName={}, nameCount={};
    R.people.forEach(function(p, k){
      if(p.email){ byEmail[p.email]=k; }
      p.ids.forEach(function(id){ if(id){ byId[id]=k; byId[local(id)]=k; } });
      [norm(p.first+' '+p.last), norm(p.last+' '+p.first)].forEach(function(n){ if(n){ nameCount[n]=(nameCount[n]||0)+1; byName[n]=k; } });
    });
    var used={}, out=[];
    function take(pass){
      students.forEach(function(s, i){
        if(out[i]!==undefined){ return; }
        var e=s.email.toLowerCase(), k;
        if(pass===1){ k = byEmail[e]; if(k===undefined){ k = byId[e]; } if(k===undefined && e){ k = byId[local(e)]; } }
        else { var n=norm(s.name); if(n && nameCount[n]===1){ k=byName[n]; } }
        if(k!==undefined && !used[k]){ used[k]=true; out[i]=k; }
      });
    }
    take(1); take(2);
    return { map:out, used:used };
  }

  /* ---- build the import file ---- */
  function build(lms, G, R, opt){
    var cols = G.cols.filter(function(c){ return c.on; });
    var names = cols.map(function(c){ return (opt.prefix ? opt.prefix+' ' : '') + c.label; });
    function val(s, c){ var v=String(s.row[c.ix]==null?'':s.row[c.ix]).replace(/%$/,''); return v===''?'':String(Math.round(Number(v)*100)/100); }
    var rows=[], matched=0, missing=[], noGrade=[];
    var M = R ? match(G.students, R) : null;
    function person(i){ return M ? R.people[M.map[i]] : null; }

    function each(fn){
      G.students.forEach(function(s,i){
        var p = M ? (M.map[i]===undefined ? null : person(i)) : undefined;
        if(M && !p){ missing.push(s.name||s.email); return; }
        var vals = cols.map(function(c){ return val(s,c); });
        if(!vals.some(function(v){ return v!==''; })){ noGrade.push(s.name||s.email); return; }
        matched++; fn(s, p, vals);
      });
    }
    function split(name){ var t=String(name||'').replace(/^\s+|\s+$/g,'').split(/\s+/); return { first:t[0]||'', last:t.slice(1).join(' ') }; }

    if(lms==='brightspace'){
      var useOrg = R && R.ix.org>=0;
      rows.push([useOrg?'OrgDefinedId':'Username'].concat(names.map(function(n){ return n+' Points Grade <Numeric MaxPoints:100>'; })).concat(['End-of-Line Indicator']));
      each(function(s,p,vals){
        var key = p ? (useOrg ? p.row[R.ix.org] : (R.ix.user>=0 ? p.row[R.ix.user] : '')) : local(s.email);
        if(useOrg && key && key.charAt(0)!=='#'){ key='#'+key; }
        rows.push([key].concat(vals).concat(['#']));
      });
    } else if(lms==='canvas'){
      rows.push(['Student','ID','SIS User ID','SIS Login ID','Section'].concat(names));
      rows.push(['    Points Possible','','','',''].concat(names.map(function(){ return '100'; })));
      each(function(s,p,vals){
        function g(k){ return p && k>=0 ? p.row[k] : ''; }
        var stu = p ? (R.ix.student>=0 ? p.row[R.ix.student] : (p.last+', '+p.first)) : s.name;
        rows.push([stu, g(R?R.ix.cid:-1), g(R?R.ix.sisUser:-1), p ? g(R.ix.sisLogin) : s.email, g(R?R.ix.section:-1)].concat(vals));
      });
    } else if(lms==='blackboard'){
      rows.push(['Last Name','First Name','Username'].concat(names));
      each(function(s,p,vals){
        var n = split(s.name);
        rows.push([p?p.last:n.last, p?p.first:n.first, p ? (R.ix.user>=0 ? p.row[R.ix.user] : (p.ids[0]||'')) : local(s.email)].concat(vals));
      });
    } else if(lms==='moodle'){
      rows.push(['First name','Last name','Email address'].concat(names));
      each(function(s,p,vals){ var n=split(s.name); rows.push([n.first, n.last, s.email].concat(vals)); });
    } else {
      rows.push(['Name','Email'].concat(names));
      each(function(s,p,vals){ rows.push([s.name, s.email].concat(vals)); });
    }
    var notIn = [];
    if(M){ R.people.forEach(function(p,k){ if(!M.used[k]){ notIn.push((p.first+' '+p.last).replace(/^\s+|\s+$/g,'') || p.email || p.ids[0] || '?'); } }); }
    return { rows:rows, matched:matched, missing:missing, noGrade:noGrade, notIn:notIn, cols:cols.length };
  }

  /* ---- UI ---- */
  var CSS = '.mnl-ov{position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:100000;display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:40px 12px;font-family:inherit}'+
    '.mnl-box{background:#fff;color:#1e293b;border-radius:12px;max-width:640px;width:100%;padding:22px 24px;box-shadow:0 20px 50px rgba(0,0,0,.3);font-size:14px;line-height:1.45}'+
    '.mnl-box h3{margin:0 0 4px;font-size:18px}.mnl-box label{display:block;font-weight:600;margin:14px 0 6px}'+
    '.mnl-box select,.mnl-box input[type=text]{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font:inherit;background:#fff;color:#1e293b}'+
    '.mnl-note{color:#64748b;font-size:13px}.mnl-cols{display:flex;flex-wrap:wrap;gap:6px 14px}.mnl-cols label{font-weight:400;margin:0;display:flex;gap:6px;align-items:center}'+
    '.mnl-pv{margin-top:14px;padding:10px 12px;background:#f1f5f9;border-radius:8px;font-size:13px}.mnl-bad{color:#b91c1c}'+
    '.mnl-btns{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}.mnl-btns button{padding:8px 16px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;color:#1e293b;font:inherit;cursor:pointer}'+
    '.mnl-btns .mnl-go{background:#4f46e5;border-color:#4f46e5;color:#fff}.mnl-btns .mnl-go[disabled]{opacity:.5;cursor:default}';

  function list(arr, max){ max=max||15; return esc(arr.slice(0,max).join(', '))+(arr.length>max?' and '+(arr.length-max)+' more':''); }

  function open(text, fileBase){
    var G = readGradebook(text);
    if(!G || !G.students.length){ alert('There are no students in this gradebook to export.'); return; }
    if(!G.cols.length){ alert('This gradebook has no grade columns to export.'); return; }
    if(!document.getElementById('mnl-css')){ var st=document.createElement('style'); st.id='mnl-css'; st.textContent=CSS; document.head.appendChild(st); }
    var R = null, lms = 'brightspace';
    try { lms = global.localStorage.getItem('mnl-lms') || 'brightspace'; } catch(e){}
    if(!LMS[lms]){ lms='brightspace'; }
    var ov = document.createElement('div'); ov.className='mnl-ov';
    ov.innerHTML = '<div class="mnl-box" role="dialog" aria-label="Export grades for your LMS">'+
      '<h3>Export grades for your LMS</h3><div class="mnl-note">Makes a file your school\u2019s LMS can import. Grades go in as points out of 100.</div>'+
      '<label for="mnl-lms">Your LMS</label><select id="mnl-lms">'+
        Object.keys(LMS).map(function(k){ return '<option value="'+k+'"'+(k===lms?' selected':'')+'>'+esc(LMS[k].label)+'</option>'; }).join('')+'</select>'+
      '<div id="mnl-rosterBox"><label for="mnl-roster">Your LMS gradebook export (to match students)</label>'+
        '<div class="mnl-note" id="mnl-howto" style="margin-bottom:6px"></div><input type="file" id="mnl-roster" accept=".csv,.txt,.xls,text/csv,text/plain">'+
        '<div class="mnl-note" id="mnl-noRoster" style="margin-top:6px"></div></div>'+
      '<label>Grades to send</label><div class="mnl-cols">'+
        G.cols.map(function(c,k){ return '<label><input type="checkbox" data-mnlc="'+k+'"'+(c.on?' checked':'')+'> '+esc(c.label)+'</label>'; }).join('')+'</div>'+
      '<label for="mnl-prefix">Name the new grade items in the LMS</label><input type="text" id="mnl-prefix" value="MacroNations">'+
        '<div class="mnl-note" id="mnl-prefixEx"></div>'+
      '<div class="mnl-pv" id="mnl-pv"></div>'+
      '<div class="mnl-btns"><button type="button" class="mnl-x">Cancel</button><button type="button" class="mnl-go">Download file</button></div></div>';
    document.body.appendChild(ov);
    function $(id){ return ov.querySelector('#'+id); }
    function close(){ if(ov.parentNode){ ov.parentNode.removeChild(ov); } }
    ov.querySelector('.mnl-x').onclick = close;
    ov.addEventListener('click', function(e){ if(e.target===ov){ close(); } });

    function opts(){ return { prefix:String($('mnl-prefix').value||'').replace(/^\s+|\s+$/g,'') }; }
    function refresh(){
      var L = LMS[lms];
      $('mnl-rosterBox').style.display = L.roster ? '' : 'none';
      $('mnl-howto').innerHTML = L.howto;
      $('mnl-noRoster').innerHTML = R ? '' : (lms==='brightspace' ? 'Without it, students are matched by the part of their email before the @ as their Brightspace username, which works only if your school uses that.' :
        lms==='canvas' ? 'Without it, each student\u2019s email is used as their Canvas SIS Login ID, which works only if your school uses that.' :
        lms==='blackboard' ? 'Without it, the part of each student\u2019s email before the @ is used as their Blackboard username.' : '');
      var on = G.cols.filter(function(c){ return c.on; });
      var p = opts().prefix;
      $('mnl-prefixEx').textContent = on.length ? 'For example: \u201c'+(p?p+' ':'')+on[0].label+'\u201d' : '';
      var res = build(lms, G, L.roster ? R : null, opts());
      var h = '';
      if(!on.length){ h = '<span class="mnl-bad">Tick at least one grade to send.</span>'; }
      else {
        h = '<b>'+res.matched+'</b> of '+G.students.length+' students will be in the file.';
        if(res.missing.length){ h += '<div class="mnl-bad" style="margin-top:4px">Not found in your LMS file (left out): '+list(res.missing)+'</div>'; }
        if(res.noGrade.length){ h += '<div style="margin-top:4px">No grade yet (left out): '+list(res.noGrade)+'</div>'; }
        if(res.notIn.length){ h += '<div style="margin-top:4px">In your LMS but not in this MacroNations course: '+list(res.notIn)+'</div>'; }
        h += '<div style="margin-top:6px" class="mnl-note">'+L.importHelp+'</div>';
      }
      $('mnl-pv').innerHTML = h;
      ov.querySelector('.mnl-go').disabled = !on.length || !res.matched;
      return res;
    }
    $('mnl-lms').onchange = function(){ lms=this.value; try { global.localStorage.setItem('mnl-lms', lms); } catch(e){} refresh(); };
    $('mnl-prefix').oninput = refresh;
    Array.prototype.forEach.call(ov.querySelectorAll('[data-mnlc]'), function(cb){
      cb.onchange = function(){ G.cols[+cb.getAttribute('data-mnlc')].on = cb.checked; refresh(); };
    });
    $('mnl-roster').onchange = function(){
      var f = this.files && this.files[0]; if(!f){ R=null; refresh(); return; }
      readFile(f, function(t){
        var r = t ? readRoster(t) : null;
        if(!r || !r.people.length){ R=null; $('mnl-noRoster').innerHTML='<span class="mnl-bad">Could not read students from that file. Use the CSV your LMS exports from its gradebook.</span>'; return; }
        R = r; refresh();
      });
    };
    ov.querySelector('.mnl-go').onclick = function(){
      var res = refresh(); if(!res.matched){ return; }
      var blob = new Blob([toCSV(res.rows)], { type:'text/csv' });
      var a = document.createElement('a'); a.href = URL.createObjectURL(blob);
      a.download = (fileBase||'gradebook')+'-'+lms+'-import.csv';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(function(){ URL.revokeObjectURL(a.href); }, 2000);
      close();
    };
    refresh();
  }

  function take(text, fileBase){
    if(!pending){ return false; }
    pending = null;
    open(text, fileBase);
    return true;
  }
  function run(){
    pending = true;
    var b = document.getElementById('csvBtn');
    if(b){ b.click(); }
    else if(typeof global.exportGradebook === 'function'){ global.exportGradebook(); }
    if(pending){ pending = null; }
  }

  global.MNLms = { run:run, take:take, open:open, _parseCSV:parseCSV, _readGradebook:readGradebook, _readRoster:readRoster, _build:build };
})(window);
