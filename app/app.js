// Shorts Studio: the owner's control panel. Plain ES modules, no build step.
// Data lives in Supabase; n8n on the PC does the work and writes status back.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { SUPABASE_URL, SUPABASE_KEY, TIMEZONE } from './config.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');

// Pipeline steps shown as a progress bar (spec section 6).
const STEPS = ['queued', 'researching', 'fact_checking', 'scripting', 'voicing', 'rendering', 'review_ready'];
const STATUS_HI = {
  queued: 'कतार में', researching: 'Research', fact_checking: 'Fact-check', scripting: 'Script',
  voicing: 'आवाज़', rendering: 'Video बन रही', review_ready: 'Review के लिए तैयार', revising: 'सुधार हो रहा',
  uploading: 'Upload हो रहा', uploaded_private: 'YouTube पर (private)', ready_for_manual_upload: 'खुद upload करना है',
  published: 'Public', rejected: 'Reject', failed: 'गड़बड़ी',
};
const RUNNING = ['queued', 'researching', 'fact_checking', 'scripting', 'voicing', 'rendering', 'revising', 'uploading', 'failed'];
const REVIEW = ['review_ready', 'ready_for_manual_upload'];

const state = { tab: 'today', session: null, topics: [], jobs: [], settings: null, heartbeat: null };

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '#');
const todayIST = () => new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date());
const fmtTime = (t) => (t ? new Date(t).toLocaleString('hi-IN', { timeZone: TIMEZONE, dateStyle: 'medium', timeStyle: 'short' }) : '');
const ago = (t) => {
  if (!t) return 'कभी नहीं';
  const m = Math.round((Date.now() - new Date(t)) / 60000);
  return m < 1 ? 'अभी' : m < 60 ? `${m} मिनट पहले` : m < 1440 ? `${Math.round(m / 60)} घंटे पहले` : `${Math.round(m / 1440)} दिन पहले`;
};
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, 3000);
}
async function run(promise, okMsg) {
  const { error } = await promise;
  if (error) { toast('गड़बड़ी: ' + error.message); return false; }
  if (okMsg) toast(okMsg);
  return true;
}
// Google Drive share link -> embeddable preview; other URLs play directly.
function videoEmbed(url, format) {
  if (!url) return '<p class="muted">Video अभी नहीं है।</p>';
  const cls = format === 'long' ? 'video long' : 'video';
  const m = url.match(/drive\.google\.com\/file\/d\/([^/]+)/);
  if (m) return `<iframe class="${cls}" src="https://drive.google.com/file/d/${esc(m[1])}/preview" allow="autoplay" allowfullscreen></iframe>`;
  return `<video class="${cls}" src="${esc(safeUrl(url))}" controls playsinline></video>`;
}

// ---------- data ----------
async function loadAll() {
  const since = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const [t, j, s, h] = await Promise.all([
    sb.from('topics').select('*').gte('topic_date', since).order('topic_date', { ascending: false }).order('score', { ascending: false, nullsFirst: false }),
    sb.from('jobs').select('*').order('created_at', { ascending: false }).limit(200),
    sb.from('settings').select('*').eq('id', 1).maybeSingle(),
    sb.from('heartbeat').select('*').eq('id', 1).maybeSingle(),
  ]);
  const err = [t, j, s, h].find((r) => r.error);
  if (err) { toast('Data नहीं मिला: ' + err.error.message); }
  state.topics = t.data || []; state.jobs = j.data || [];
  state.settings = s.data; state.heartbeat = h.data;
  if (!state.settings) {
    app.innerHTML = `<div class="card"><h3>इस account को इजाज़त नहीं है</h3>
      <p class="muted">यह app सिर्फ़ मालिक के email से खुलता है। आप ${esc(state.session?.user?.email)} से login हैं।</p>
      <button id="logout">Logout</button></div>`;
    $('#logout').onclick = () => sb.auth.signOut();
    $('#tabs').hidden = true;
    return false;
  }
  return true;
}

function subscribe() {
  sb.channel('live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'jobs' }, (p) => upsert('jobs', p))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'topics' }, (p) => upsert('topics', p))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'heartbeat' }, (p) => { state.heartbeat = p.new; renderPc(); })
    .subscribe();
}
function upsert(key, p) {
  const list = state[key];
  if (p.eventType === 'DELETE') state[key] = list.filter((x) => x.id !== p.old.id);
  else {
    const i = list.findIndex((x) => x.id === p.new.id);
    if (i >= 0) list[i] = p.new; else list.unshift(p.new);
  }
  // Do not wipe what the owner is typing in an open review form.
  if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) { renderTabs(); return; }
  render();
}

// ---------- header / tabs ----------
function renderPc() {
  const el = $('#pc'); const h = state.heartbeat;
  const online = h?.last_seen && Date.now() - new Date(h.last_seen) < 5 * 60000;
  const bat = h?.info?.battery != null ? ` · 🔋${h.info.battery}%${h.info.ac ? '⚡' : ''}` : '';
  el.className = 'pill ' + (online ? 'on' : 'off');
  el.textContent = (online ? '● PC online' : '● PC offline') + bat;
  el.title = 'आख़िरी check-in: ' + ago(h?.last_seen);
}
function renderTabs() {
  const counts = {
    review: state.jobs.filter((j) => REVIEW.includes(j.status)).length,
    running: state.jobs.filter((j) => RUNNING.includes(j.status)).length,
    today: state.topics.filter((t) => t.topic_date === todayIST() && t.status === 'new').length,
  };
  document.querySelectorAll('#tabs button').forEach((b) => {
    const n = counts[b.dataset.tab];
    b.classList.toggle('active', b.dataset.tab === state.tab);
    b.innerHTML = esc(b.textContent.replace(/\d+$/, '').trim()) + (n ? `<span class="badge">${n}</span>` : '');
  });
}

// ---------- screens ----------
function viewToday() {
  const today = todayIST();
  const usedToday = state.jobs.filter((j) => j.created_at && new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date(j.created_at)) === today && j.version === 1).length;
  const max = state.settings.max_new_per_day;
  const topics = state.topics.filter((t) => t.topic_date === today);
  const older = state.topics.filter((t) => t.topic_date !== today && t.status === 'new');
  const card = (t) => `
    <div class="card">
      <div class="row space"><h3>${esc(t.title)}</h3>${t.score != null ? `<span class="tag">score ${esc(t.score)}</span>` : ''}</div>
      ${t.category ? `<span class="tag">${esc(t.category)}</span>` : ''}
      <p>${esc(t.summary)}</p>
      ${t.why_trending ? `<p class="small muted">क्यों: ${esc(t.why_trending)}</p>` : ''}
      ${t.risk_note ? `<p class="small"><span class="tag ${/high|ज़्यादा/i.test(t.risk_note) ? 'risk-high' : ''}">risk</span> ${esc(t.risk_note)}</p>` : ''}
      <details><summary>${(t.sources || []).length} sources</summary>
        ${(t.sources || []).map((s) => `<div class="small"><a href="${esc(safeUrl(s.url))}" target="_blank" rel="noopener">${esc(s.title || s.url)}</a></div>`).join('')}
      </details>
      ${t.status === 'new' ? `
        <div class="row" style="margin-top:10px">
          <select data-format="${t.id}" style="width:auto"><option value="short">Short</option><option value="long">Long</option></select>
          <button class="gold" data-make="${t.id}" ${usedToday >= max ? 'disabled' : ''}>Video बनाओ</button>
          <button data-skip="${t.id}">छोड़ो</button>
        </div>` : `<p class="small muted">${t.status === 'chosen' ? '✓ चुना गया' : 'छोड़ा गया'}</p>`}
    </div>`;
  app.innerHTML = `
    <h2>आज के topics</h2>
    <p class="small muted">आज ${usedToday}/${max} नई video शुरू हुईं।</p>
    ${topics.length ? topics.map(card).join('') : '<div class="card muted">आज के topics अभी नहीं आए। PC सुबह ' + esc(state.settings.topics_time) + ' बजे ढूँढेगा।</div>'}
    ${older.length ? `<h2>पिछले दिनों के बाकी</h2>${older.map(card).join('')}` : ''}
    <div class="card"><h3>अपना topic</h3>
      <input id="ownTitle" placeholder="जैसे: चाँद पर पानी कैसे मिला?">
      <input id="ownCat" placeholder="Category (कोई भी)" style="margin-top:8px">
      <div class="row" style="margin-top:8px">
        <select id="ownFormat" style="width:auto"><option value="short">Short</option><option value="long">Long</option></select>
        <button class="gold" id="ownMake" ${usedToday >= max ? 'disabled' : ''}>Video बनाओ</button>
      </div>
    </div>`;
  app.querySelectorAll('[data-make]').forEach((b) => (b.onclick = () => makeVideo(b.dataset.make, $(`[data-format="${b.dataset.make}"]`).value)));
  app.querySelectorAll('[data-skip]').forEach((b) => (b.onclick = () => run(sb.from('topics').update({ status: 'skipped' }).eq('id', b.dataset.skip))));
  $('#ownMake').onclick = async () => {
    const title = $('#ownTitle').value.trim();
    if (!title) return toast('Topic लिखिए');
    const { data, error } = await sb.from('topics').insert({ title, category: $('#ownCat').value.trim() || null, summary: 'मालिक का अपना topic' }).select().single();
    if (error) return toast('गड़बड़ी: ' + error.message);
    state.topics.unshift(data);
    makeVideo(data.id, $('#ownFormat').value);
  };
}

async function makeVideo(topicId, format) {
  const t = state.topics.find((x) => x.id === topicId);
  const ok = await run(sb.from('jobs').insert({ topic_id: topicId, status: 'queued', title: t?.title, category: t?.category, format }), 'Video की कतार में डाल दिया');
  if (ok) { await run(sb.from('topics').update({ status: 'chosen' }).eq('id', topicId)); state.tab = 'running'; render(); }
}

function stepsBar(status) {
  const i = STEPS.indexOf(status);
  return `<div class="steps">${STEPS.map((_, k) => `<span class="${k < i ? 'done' : k === i ? 'now' : ''}"></span>`).join('')}</div>`;
}

function viewRunning() {
  const jobs = state.jobs.filter((j) => RUNNING.includes(j.status));
  app.innerHTML = `<h2>चल रहे काम</h2>` + (jobs.length ? jobs.map((j) => `
    <div class="card">
      <div class="row space"><h3>${esc(j.title || 'बिना नाम')}</h3><span class="tag">${esc(j.format)}</span></div>
      <div class="small">${esc(STATUS_HI[j.status] || j.status)} · v${esc(j.version)} ${j.ai_used ? '· AI: ' + esc(j.ai_used) : ''}</div>
      ${j.status === 'failed' ? `<p class="small" style="color:var(--red)">${esc(j.error || 'कारण नहीं मिला')}</p>
        <button data-retry="${j.id}">दोबारा try करो</button>` : stepsBar(j.status)}
      <div class="small muted">शुरू: ${fmtTime(j.created_at)} · बदला: ${ago(j.updated_at)}</div>
    </div>`).join('') : '<div class="card muted">अभी कोई काम नहीं चल रहा।</div>');
  app.querySelectorAll('[data-retry]').forEach((b) => (b.onclick = () => feedback(b.dataset.retry, 'retry')));
}

async function feedback(jobId, action, comment_text = null) {
  const j = state.jobs.find((x) => x.id === jobId);
  return run(sb.from('feedback').insert({ job_id: jobId, version: j?.version || 1, action, comment_text }),
    { approve: 'Approve भेज दिया', reject: 'Reject कर दिया', comment: 'Comment भेज दिया', retry: 'दोबारा कोशिश होगी', published: 'Tick लग गया' }[action]);
}

function factsList(facts) {
  const list = [...(facts || [])].sort((a, b) => Number(a.verified) - Number(b.verified));
  if (!list.length) return '<p class="muted small">Facts की list नहीं है।</p>';
  return list.map((f) => `<div class="fact"><span class="tag ${f.verified ? 'ok' : 'flag'}">${f.verified ? 'पक्का' : '⚠ flagged'}</span> ${esc(f.fact)}
    <div class="small">${(f.sources || []).map((u) => `<a href="${esc(safeUrl(u))}" target="_blank" rel="noopener">source</a>`).join(' · ')}</div></div>`).join('');
}

function viewReview() {
  const jobs = state.jobs.filter((j) => REVIEW.includes(j.status));
  app.innerHTML = `<h2>Review</h2>` + (jobs.length ? jobs.map((j) => {
    const flagged = (j.facts || []).filter((f) => !f.verified).length;
    const manual = j.status === 'ready_for_manual_upload';
    return `<div class="card" data-job="${j.id}">
      <div class="row space"><h3>${esc(j.title || 'बिना नाम')}</h3><span class="tag">v${esc(j.version)} · ${esc(j.format)}</span></div>
      ${videoEmbed(j.video_url, j.format)}
      ${flagged ? `<p><span class="tag flag">⚠ ${flagged} fact flagged</span> नीचे Sources देखिए</p>` : ''}
      <label>Title</label><input data-f="title" value="${esc(j.title)}" maxlength="100">
      <label>Description</label><textarea data-f="description">${esc(j.description)}</textarea>
      <label>Tags (comma से अलग)</label><input data-f="tags" value="${esc((j.tags || []).join(', '))}">
      <button data-save="${j.id}" style="margin-top:8px">Text save करो</button>
      <details><summary>Script</summary><pre class="script">${esc(j.script_text)}</pre></details>
      <details ${flagged ? 'open' : ''}><summary>Sources / facts</summary>${factsList(j.facts)}</details>
      ${manual ? `
        <div class="card" style="margin-top:12px"><h3>खुद upload करें</h3>
          <div class="row">${j.video_url ? `<a class="btn" href="${esc(safeUrl(j.video_url))}" target="_blank" rel="noopener">Video खोलो</a>` : ''}
          ${j.thumbnail_url ? `<a class="btn" href="${esc(safeUrl(j.thumbnail_url))}" target="_blank" rel="noopener">Thumbnail</a>` : ''}
          <button data-copy="${j.id}">Title+Description copy</button></div>
          <button class="green" data-done="${j.id}" style="margin-top:8px">✓ YouTube पर डाल दिया</button>
        </div>` : `
        <div class="row" style="margin-top:12px">
          <button class="gold" data-approve="${j.id}">✓ Approve</button>
          <button class="red" data-reject="${j.id}">✗ Reject</button>
        </div>
        <label>Comment (जैसे: intro छोटा करो)</label>
        <div class="row"><input data-comment="${j.id}" style="flex:1"><button data-send="${j.id}">भेजो</button></div>`}
    </div>`;
  }).join('') : '<div class="card muted">अभी review के लिए कोई video नहीं।</div>');

  const fields = (id) => {
    const c = app.querySelector(`[data-job="${id}"]`);
    return { title: $('[data-f=title]', c).value.trim(), description: $('[data-f=description]', c).value,
      tags: $('[data-f=tags]', c).value.split(',').map((s) => s.trim()).filter(Boolean) };
  };
  app.querySelectorAll('[data-save]').forEach((b) => (b.onclick = () => run(sb.from('jobs').update(fields(b.dataset.save)).eq('id', b.dataset.save), 'Save हो गया')));
  app.querySelectorAll('[data-approve]').forEach((b) => (b.onclick = async () => {
    if (!confirm('Approve करें? Video YouTube पर private upload होगी।')) return;
    if (await run(sb.from('jobs').update(fields(b.dataset.approve)).eq('id', b.dataset.approve))) feedback(b.dataset.approve, 'approve');
  }));
  app.querySelectorAll('[data-reject]').forEach((b) => (b.onclick = () => confirm('Reject करें?') && feedback(b.dataset.reject, 'reject')));
  app.querySelectorAll('[data-send]').forEach((b) => (b.onclick = () => {
    const v = app.querySelector(`[data-comment="${b.dataset.send}"]`).value.trim();
    if (!v) return toast('Comment लिखिए');
    feedback(b.dataset.send, 'comment', v);
  }));
  app.querySelectorAll('[data-copy]').forEach((b) => (b.onclick = async () => {
    const f = fields(b.dataset.copy);
    await navigator.clipboard.writeText(`${f.title}\n\n${f.description}\n\n${f.tags.map((t) => '#' + t.replace(/\s+/g, '')).join(' ')}`);
    toast('Copy हो गया');
  }));
  app.querySelectorAll('[data-done]').forEach((b) => (b.onclick = () => run(sb.from('jobs').update({ status: 'uploaded_private' }).eq('id', b.dataset.done), 'Tick लग गया')));
}

function viewHistory() {
  const jobs = state.jobs.filter((j) => !RUNNING.includes(j.status) && !REVIEW.includes(j.status));
  app.innerHTML = `<h2>History</h2>` + (jobs.length ? jobs.map((j) => `
    <div class="card">
      <div class="row space"><h3>${esc(j.title || 'बिना नाम')}</h3><span class="tag">${esc(STATUS_HI[j.status] || j.status)}</span></div>
      <div class="small muted">${fmtTime(j.created_at)} · v${esc(j.version)} · ${esc(j.format)}${j.category ? ' · ' + esc(j.category) : ''}</div>
      <div class="row" style="margin-top:8px">
        ${j.youtube_id ? `<a class="btn" href="https://youtu.be/${encodeURIComponent(j.youtube_id)}" target="_blank" rel="noopener">YouTube</a>` : ''}
        ${j.drive_folder_url ? `<a class="btn" href="${esc(safeUrl(j.drive_folder_url))}" target="_blank" rel="noopener">Files</a>` : ''}
        ${j.status === 'uploaded_private' ? `<button class="green" data-public="${j.id}">✓ Public कर दिया</button>` : ''}
      </div>
    </div>`).join('') : '<div class="card muted">अभी कोई पुरानी video नहीं।</div>');
  app.querySelectorAll('[data-public]').forEach((b) => (b.onclick = () => run(sb.from('jobs').update({ status: 'published' }).eq('id', b.dataset.public), 'Public का tick लग गया')));
}

function viewSettings() {
  const s = state.settings;
  const credits = s.elevenlabs_chars_left != null
    ? `${s.elevenlabs_chars_left.toLocaleString('en-IN')} / ${(s.elevenlabs_chars_limit || 0).toLocaleString('en-IN')} characters बचे`
    : 'PC अभी तक नहीं बता पाया';
  app.innerHTML = `
    <h2>Settings</h2>
    <div class="card">
      <label>रोज़ ज़्यादा से ज़्यादा नई video</label><input id="sMax" type="number" min="0" max="10" value="${esc(s.max_new_per_day)}">
      <label>Topics ढूँढने का समय (IST)</label><input id="sTime" type="time" value="${esc(s.topics_time)}">
      <label>ElevenLabs voice ID</label><input id="sVoice" value="${esc(s.voice_id)}">
      <label><input id="sAuto" type="checkbox" style="width:auto" ${s.auto_upload ? 'checked' : ''}> Approve के बाद अपने आप YouTube पर upload</label>
      <button class="gold" id="sSave" style="margin-top:10px">Save</button>
    </div>
    <div class="card"><h3>ElevenLabs credits</h3><p>${esc(credits)}</p></div>
    <div class="card"><h3>Account</h3><p class="small muted">${esc(state.session.user.email)}</p>
      <label for="newPass">नया password (कम से कम 8 अक्षर)</label>
      <input id="newPass" type="password" autocomplete="new-password">
      <div class="row" style="margin-top:10px"><button class="gold" id="setPass">Password सेट करो</button><button id="logout">Logout</button></div></div>`;
  $('#setPass').onclick = async () => {
    const p = $('#newPass').value;
    if (p.length < 8) return toast('Password कम से कम 8 अक्षर का रखिए');
    if (await run(sb.auth.updateUser({ password: p }), 'Password सेट हो गया')) $('#newPass').value = '';
  };
  $('#sSave').onclick = async () => {
    const patch = { max_new_per_day: Number($('#sMax').value), topics_time: $('#sTime').value, voice_id: $('#sVoice').value.trim(),
      auto_upload: $('#sAuto').checked, updated_at: new Date().toISOString() };
    if (await run(sb.from('settings').update(patch).eq('id', 1), 'Settings save हो गईं')) Object.assign(state.settings, patch);
  };
  $('#logout').onclick = () => sb.auth.signOut();
}

const VIEWS = { today: viewToday, running: viewRunning, review: viewReview, history: viewHistory, settings: viewSettings };
function render() {
  if (!state.session || !state.settings) return;
  renderPc(); renderTabs(); VIEWS[state.tab]();
}

// ---------- login ----------
function viewLogin() {
  $('#tabs').hidden = true;
  app.innerHTML = `
    <div class="card login">
      <h2>Login</h2>
      <label for="email">Email</label>
      <input id="email" type="email" autocomplete="email" placeholder="you@gmail.com">
      <label for="pass">Password</label>
      <input id="pass" type="password" autocomplete="current-password" placeholder="••••••••">
      <button class="gold" id="login" style="margin-top:12px;width:100%">Login</button>
      <p class="small muted center" style="margin:14px 0 6px">Password नहीं है? Email पर link मँगाइए (घंटे में 2 बार ही)</p>
      <button id="send" style="width:100%">Login link भेजो</button>
    </div>`;
  const doLogin = async () => {
    const email = $('#email').value.trim(), password = $('#pass').value;
    if (!email || !password) return toast('Email और password डालिए');
    $('#login').disabled = true;
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) { toast(error.message === 'Invalid login credentials' ? 'Email या password गलत है' : error.message); $('#login').disabled = false; }
  };
  $('#login').onclick = doLogin;
  $('#pass').onkeydown = (e) => { if (e.key === 'Enter') doLogin(); };
  $('#send').onclick = async () => {
    const email = $('#email').value.trim();
    if (!email) return toast('Email डालिए');
    $('#send').disabled = true;
    const ok = await run(sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } }),
      'Link भेज दिया, अपना email देखिए');
    if (!ok) $('#send').disabled = false;
  };
}

// ---------- start ----------
document.querySelectorAll('#tabs button').forEach((b) => (b.onclick = () => { state.tab = b.dataset.tab; render(); window.scrollTo(0, 0); }));
setInterval(renderPc, 30000);

let started = false;
sb.auth.onAuthStateChange(async (_event, session) => {
  state.session = session;
  if (!session) { started = false; viewLogin(); return; }
  if (started) return;
  started = true;
  if (await loadAll()) { $('#tabs').hidden = false; subscribe(); render(); }
});
