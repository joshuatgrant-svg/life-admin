import { html, render, useState, useEffect, useMemo, useCallback, useRef } from './vendor/preact-htm.js';

// ---------- config ----------
const SUPABASE_URL = 'https://cuydvpajxdloezgeouhi.supabase.co';
const SUPABASE_KEY = 'sb_publishable_2-fuqrPGktM2MJUB0MV0RQ_oAWQtfEU';
const MY_EMAIL = 'joshuatgrant@hotmail.co.uk';
const VERSION = '1.4.0';
const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

// ---------- small helpers ----------
const TZ = 'Europe/Zurich';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const diffDays = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 864e5);
const fmt = (d, o) => (d ? new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { timeZone: 'UTC', ...o }) : '');
const dayMonth = (d) => fmt(d, { day: 'numeric', month: 'short' });
const longDate = (d) => fmt(d, { day: 'numeric', month: 'short', year: 'numeric' });
function when(d) {
  if (!d) return '';
  const n = diffDays(today(), d);
  if (n === 0) return 'Today';
  if (n === 1) return 'Tomorrow';
  if (n > 1 && n < 7) return fmt(d, { weekday: 'short' });
  return dayMonth(d);
}
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const byDue = (a, b) => (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999');
const KIND = { todo: 'To do', waiting_on_me: 'Waiting on me', waiting_on_others: 'Waiting on others' };
const TYPE = { email: 'Email', document: 'Document', confirmation: 'Confirmation', purchase: 'Purchase', appointment: 'Appointment', meeting: 'Meeting', note: 'Note', training: 'Training' };
const mailUrl = (id) => (id ? 'message://' + encodeURIComponent(id.trim().startsWith('<') ? id.trim() : '<' + id.trim() + '>') : null);
const money = (a, c) => (a == null ? null : `${c || 'CHF'} ${Number(a).toLocaleString('en-CH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};

function useWidth() {
  const [w, setW] = useState(window.innerWidth);
  useEffect(() => { const f = () => setW(window.innerWidth); addEventListener('resize', f); return () => removeEventListener('resize', f); }, []);
  return w;
}

// ---------- data ----------
async function loadToday() {
  const t = today();
  const rs = await Promise.all([
    sb.from('areas').select('*').order('sort_order'),
    sb.from('tasks').select('*').is('done_at', null),
    sb.from('records').select('id,title,type,occurred_on,area_id,summary,created_at').is('seen_at', null).neq('type', 'training')
      .order('created_at', { ascending: false }).limit(40),
    sb.from('records').select('id,title,type,occurred_on,area_id,summary').in('type', ['appointment', 'training']).eq('occurred_on', t),
    sb.from('records').select('id,title,type,expires_on,area_id').not('expires_on', 'is', null).gte('expires_on', t).lte('expires_on', addDays(t, 30))
      .order('expires_on'),
  ]);
  for (const r of rs) if (r.error) throw r.error;
  const [areas, allTasks, unseen, dated, expiring] = rs.map((r) => r.data);
  // subscriptions/memberships stay out of the way until they're within a month
  const subs = new Set(areas.filter((a) => /subscription|membership/i.test(a.name)).map((a) => a.id));
  const soon = addDays(t, 30);
  const tasks = allTasks.filter((x) => !(subs.has(x.area_id) && x.due_date && x.due_date > soon));
  return { date: t, areas, tasks, unseen, dated, expiring, at: Date.now() };
}

async function loadStats() {
  const { data, error } = await sb.functions.invoke('stats', { method: 'GET' });
  if (error) throw error;
  return data?.summary ?? null;
}

async function searchAll(q) {
  const clean = q.replace(/[,()%*."']/g, ' ').trim();
  if (!clean) return { records: [], tasks: [] };
  // ranked search: best match first, with the matching snippet
  const r = await sb.rpc('search_records', { q: clean, lim: 40 });
  if (r.error) throw r.error;
  const records = r.data ?? [];
  const words = clean.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  let t = { data: [] };
  if (words.length) {
    t = await sb.from('tasks').select('*').or(words.map((w) => `title.ilike.%${w}%`).join(',')).order('done_at', { nullsFirst: true }).limit(20);
  }
  return { records, tasks: t.data ?? [] };
}

// "Check mail now": opens Claude with a ready-made catch-up prompt
const MAIL_PROMPT = `Life Admin quick mail check. Using my Outlook (joshuatgrant@hotmail.co.uk) and the Life_Admin connector:
1. Search my mail received since yesterday evening (Europe/Zurich), and my Sent folder for the same period.
2. Skip newsletters, adverts and the automated "New Response for Emily - Eltern" form mails. Don't file routine invoices or receipts.
3. For anything worth keeping (school/therapy/Gemeinde emails about Emily, bookings, confirmations, renewals, purchases I'd want to look up later, real people asking me something): file it with file_record (clear English title, real date, area, 1-3 sentence summary, link = Outlook webLink, message_id = internetMessageId). It skips duplicates already filed.
4. Add tasks with add_task where someone needs something from me or Miriam (school replies default to owner Miriam), and mark waiting_on_others tasks done if the reply has arrived. Check Sent first so you don't add a reply I already sent.
5. Update an area's status note if something changed.
Never send, reply to, move or delete any email. Finish with 2-4 lines: what you filed and any new tasks.`;
const claudeUrl = (prompt) => 'https://claude.ai/new?q=' + encodeURIComponent(prompt);
const REFRESH = html`<path d="M21 12a9 9 0 1 1-3-6.7"></path><path d="M21 3v6h-6"></path>`;
const MAIL = html`<rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M3 7l9 6 9-6"></path>`;

// snippet text with [[match]] markers -> highlighted spans
const Snip = ({ text }) => html`<span class="snip">${String(text).split(/(\[\[.*?\]\])/).map((p) => p.startsWith('[[') ? html`<mark>${p.slice(2, -2)}</mark>` : p)}</span>`;

// ---------- small components ----------
const Icon = ({ d, size = 18 }) => html`<svg aria-hidden="true" width=${size} height=${size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const SEARCH = html`<circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path>`;
const GEAR = html`<circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"></path>`;

function StatsStrip({ stats, side, onOpen }) {
  if (!stats) return null;
  if (!stats.available) return html`<div class="card empty">${stats.refresh_error || 'No health data yet.'}</div>`;
  const cls = (m) => (m?.good === true ? 'good' : m?.good === false ? 'bad' : '');
  const arrow = (m) => (m?.trend === 'up' ? '↑' : m?.trend === 'down' ? '↓' : '→');
  const cell = (label, value, sub, c) => html`<div><div class="l">${label}</div><div class="v">${value ?? '–'}</div><div class=${'d ' + (c || '')}>${sub}</div></div>`;
  const { sleep, hrv, resting_hr: rhr, form, weight } = stats;
  const w = weight ? (weight.change_7d == null ? '' : `${weight.change_7d > 0 ? '+' : weight.change_7d < 0 ? '−' : ''}${Math.abs(weight.change_7d)}/wk`) : '';
  return html`<div class="card stats" role=${onOpen ? 'button' : null} tabindex=${onOpen ? 0 : null} style=${onOpen ? 'cursor:pointer' : null}
    onClick=${onOpen || null} onKeyDown=${onOpen ? (e) => (e.key === 'Enter' ? onOpen() : null) : null}
    aria-label=${onOpen ? 'Health stats, open overview' : null} title=${'Compared with your 7-day average · updated ' + (stats.fetched_at ? new Date(stats.fetched_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '')}>
    ${cell('Sleep', sleep ? sleep.value + 'h' : null, sleep?.avg7 != null ? `${arrow(sleep)} ${sleep.avg7}` : '', cls(sleep))}
    ${cell('HRV', hrv?.value, hrv?.avg7 != null ? `${arrow(hrv)} ${Math.round(hrv.avg7)}` : '', cls(hrv))}
    ${cell('Rest HR', rhr?.value, rhr?.avg7 != null ? `${arrow(rhr)} ${Math.round(rhr.avg7)}` : '', cls(rhr))}
    ${cell('Form', form ? String(form.value).replace('-', '−') : null, form ? `fit ${Math.round(form.fitness)}` : '')}
    ${side
      ? html`<div style="grid-column: span 1">${cell('Weight', weight?.value, w, weight?.trend === 'down' ? 'good' : weight?.trend === 'up' ? 'bad' : '')}</div>`
      : cell('Weight', weight?.value, w, weight?.trend === 'down' ? 'good' : weight?.trend === 'up' ? 'bad' : '')}
  </div>`;
}

function TaskRow({ task, sel, onOpen, onTick, areaName, showArea }) {
  const t = today();
  let meta = '', late = false;
  if (task.kind === 'waiting_on_others') {
    if (task.due_date && task.due_date < t) { late = true; meta = `${plural(diffDays(task.due_date, t), 'day')} late`; } else meta = task.due_date ? `by ${dayMonth(task.due_date)}` : '';
  } else if (task.due_date) {
    late = task.due_date < t;
    meta = late ? `${plural(diffDays(task.due_date, t), 'day')} overdue` : when(task.due_date);
  } else meta = 'anytime';
  const sub = [task.owner === 'Miriam' ? 'Miriam' : null, task.waiting_on, showArea ? areaName : null].filter(Boolean).join(' · ');
  return html`<div class=${'row' + (sel ? ' sel' : '')} role="button" tabindex="0" onClick=${onOpen} onKeyDown=${(e) => (e.key === 'Enter' ? onOpen() : null)}>
    ${task.kind !== 'waiting_on_others' && onTick
      ? html`<button class="tick" aria-label=${'Mark done: ' + task.title} onClick=${(e) => { e.stopPropagation(); onTick(); }}></button>`
      : null}
    <span class="t">${task.title}${sub ? html`<span class="sub">${sub}</span>` : null}</span>
    <span class=${'m' + (late ? ' late' : '')}>${meta}</span>
  </div>`;
}

function RecRow({ rec, sel, onOpen, meta, areaName }) {
  return html`<div class=${'row' + (sel ? ' sel' : '')} role="button" tabindex="0" onClick=${onOpen} onKeyDown=${(e) => (e.key === 'Enter' ? onOpen() : null)}>
    <span class="t">${rec.title}${rec.snippet && rec.snippet.includes('[[') ? html`<${Snip} text=${rec.snippet} />` : null}${areaName ? html`<span class="sub">${areaName}</span>` : null}</span>
    <span class="m">${meta ?? dayMonth(rec.occurred_on)}</span>
  </div>`;
}

const Section = ({ title, children, right }) => html`<div>
  <div class="head"><h2 class="sec">${title}</h2>${right || null}</div>
  <div class="card">${children}</div>
</div>`;

// ---------- Today list ----------
function TodayList({ data, stats, selected, open, act, showStats, wide, showGear, onReload }) {
  const t = data.date;
  const areaName = (id) => data.areas.find((a) => a.id === id)?.name ?? '';
  const tasks = data.tasks;
  const todos = tasks.filter((x) => x.kind === 'todo');
  const doNow = todos.filter((x) => x.due_date && x.due_date <= t).sort(byDue);
  const doNext = todos.filter((x) => x.due_date && x.due_date > t && x.due_date <= addDays(t, 7)).sort(byDue);
  const anytime = todos.filter((x) => !x.due_date);
  const later = todos.filter((x) => x.due_date && x.due_date > addDays(t, 7)).length;
  const onMe = tasks.filter((x) => x.kind === 'waiting_on_me').sort(byDue);
  const onOthers = tasks.filter((x) => x.kind === 'waiting_on_others').sort(byDue);
  const isSel = (k, id) => selected?.kind === k && selected?.id === id;
  const tRow = (x) => html`<${TaskRow} key=${x.id} task=${x} sel=${isSel('task', x.id)} areaName=${areaName(x.area_id)}
    onOpen=${() => open({ kind: 'task', id: x.id })} onTick=${() => act.done(x)} />`;
  const know = [
    ...data.dated.map((r) => html`<${RecRow} key=${r.id} rec=${r} sel=${isSel('record', r.id)} meta=${TYPE[r.type]} onOpen=${() => open({ kind: 'record', id: r.id })} />`),
    ...data.expiring.map((r) => {
      const n = diffDays(t, r.expires_on);
      return html`<${RecRow} key=${'x' + r.id} rec=${{ ...r, title: r.title }} sel=${isSel('record', r.id)}
        meta=${n === 0 ? 'expires today' : `in ${plural(n, 'day')}`} onOpen=${() => open({ kind: 'record', id: r.id })} />`;
    }),
  ];
  const dateLabel = new Date().toLocaleDateString('en-GB', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
  const [spin, setSpin] = useState(false);
  return html`<div>
    <div class="head">
      <div><div class="date">${dateLabel}</div><h1>Today</h1></div>
      <div class="headbtns">
        <a class="pill" href=${claudeUrl(MAIL_PROMPT)} target="_blank" rel="noopener"><${Icon} d=${MAIL} size=${16} /><span class="lbl">Check mail now</span></a>
        <button class=${'iconbtn' + (spin ? ' spin' : '')} aria-label="Reload" title="Reload" onClick=${async () => { setSpin(true); try { await onReload?.(); } finally { setSpin(false); } }}><${Icon} d=${REFRESH} /></button>
        ${showGear ? html`<button class="iconbtn" aria-label="Settings" onClick=${() => open({ kind: 'settings' })}><${Icon} d=${GEAR} /></button>` : null}
      </div>
    </div>
    ${showStats ? html`<${StatsStrip} stats=${stats} onOpen=${() => open({ kind: 'home' })} />` : null}
    <${Section} title="Know right now">
      ${know.length ? know : html`<div class="empty">Nothing special today.</div>`}
    </${Section}>
    <${Section} title="Do now">
      ${doNow.length ? doNow.map(tRow) : html`<div class="empty">Nothing due today.</div>`}
    </${Section}>
    <${Section} title="Do next" right=${later ? html`<span class="muted" style="font-size:12px;margin-bottom:8px">+${later} later</span>` : null}>
      ${doNext.length || anytime.length ? [...doNext.map(tRow), ...anytime.map(tRow)] : html`<div class="empty">Nothing in the next 7 days.</div>`}
    </${Section}>
    <${Section} title="Waiting on me">
      ${onMe.length ? onMe.map(tRow) : html`<div class="empty">Nobody's waiting on you.</div>`}
    </${Section}>
    <${Section} title="Happened" right=${data.unseen.length ? html`<button class="btn small" style="margin-bottom:6px" onClick=${() => act.seenAll()}>Clear</button>` : null}>
      ${data.unseen.length
        ? data.unseen.map((r) => html`<${RecRow} key=${r.id} rec=${r} sel=${isSel('record', r.id)} areaName=${areaName(r.area_id)} onOpen=${() => open({ kind: 'record', id: r.id })} />`)
        : html`<div class="empty">Nothing new.</div>`}
    </${Section}>
    <${Section} title="Waiting on others">
      ${onOthers.length ? onOthers.map(tRow) : html`<div class="empty">Not waiting on anyone.</div>`}
    </${Section}>
    <div class="foot">Updated ${new Date(data.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} <button class="linkbtn" onClick=${() => act.reload(true)}>Refresh</button></div>
  </div>`;
}

// ---------- Areas ----------
function AreasList({ data, openArea }) {
  return html`<div>
    <h1>Areas</h1>
    <div class="card">
      ${data.areas.filter((a) => !a.archived).map((a) => {
        const n = data.tasks.filter((t) => t.area_id === a.id).length;
        return html`<div class="row" role="button" tabindex="0" onClick=${() => openArea(a.id)} onKeyDown=${(e) => (e.key === 'Enter' ? openArea(a.id) : null)}>
          <span class="t">${a.name}</span><span class="m">${n ? `${n} open` : ''}</span></div>`;
      })}
    </div>
  </div>`;
}

function AreaPage({ areaId, data, selected, open, act, onBack, version }) {
  const [recs, setRecs] = useState(null);
  const area = data.areas.find((a) => a.id === areaId);
  useEffect(() => {
    setRecs(null);
    sb.from('records').select('id,title,type,occurred_on,summary,thread,expires_on').eq('area_id', areaId)
      .order('occurred_on', { ascending: false }).limit(60).then(({ data: d }) => setRecs(d ?? []));
  }, [areaId, version]);
  if (!area) return null;
  const tasks = data.tasks.filter((t) => t.area_id === areaId).sort(byDue);
  const isSel = (k, id) => selected?.kind === k && selected?.id === id;
  return html`<div>
    ${onBack ? html`<button class="back" onClick=${onBack}>‹ Areas</button>` : null}
    <h1>${area.name}</h1>
    ${area.status_note ? html`<div class="card" style="padding:12px 14px"><p class="prose" style="margin:0">${area.status_note}</p>
      ${area.status_updated_at ? html`<div class="muted" style="font-size:12px;margin-top:8px">as of ${new Date(area.status_updated_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}</div>` : null}</div>` : null}
    <${Section} title="Open">
      ${tasks.length ? tasks.map((x) => html`<${TaskRow} key=${x.id} task=${x} sel=${isSel('task', x.id)} onOpen=${() => open({ kind: 'task', id: x.id })} onTick=${() => act.done(x)} />`)
        : html`<div class="empty">Nothing open.</div>`}
    </${Section}>
    <${Section} title="Records">
      ${recs == null ? html`<div class="empty">Loading…</div>`
        : recs.length ? recs.map((r) => html`<${RecRow} key=${r.id} rec=${r} sel=${isSel('record', r.id)} onOpen=${() => open({ kind: 'record', id: r.id })} />`)
        : html`<div class="empty">No records yet.</div>`}
    </${Section}>
  </div>`;
}

// ---------- Search ----------
function SearchPanel({ data, selected, open, initial, autoFocus, hideBox }) {
  const [q, setQ] = useState(initial || '');
  const [res, setRes] = useState(null);
  const inp = useRef(null);
  useEffect(() => { if (autoFocus && inp.current) inp.current.focus(); }, []);
  useEffect(() => { if (initial != null) setQ(initial); }, [initial]);
  useEffect(() => {
    if (!q.trim()) { setRes(null); return; }
    const h = setTimeout(() => searchAll(q).then(setRes).catch(() => setRes({ records: [], tasks: [] })), 250);
    return () => clearTimeout(h);
  }, [q]);
  const areaName = (id) => data.areas.find((a) => a.id === id)?.name ?? '';
  const isSel = (k, id) => selected?.kind === k && selected?.id === id;
  return html`<div>
    ${hideBox ? html`<h1>Search</h1>` : html`<h1>Search</h1>
      <label class="search"><${Icon} d=${SEARCH} /><input ref=${inp} type="search" aria-label="Search" placeholder="e.g. iPhone Duo, Hallenbad, VYA" value=${q} onInput=${(e) => setQ(e.target.value)} /></label>`}
    ${res == null ? html`<p class="muted" style="font-size:14px">Searches every record and task: emails, purchases, renewals, notes.</p>` : null}
    ${res && res.tasks.length ? html`<${Section} title="Tasks">${res.tasks.map((x) => html`<${TaskRow} key=${x.id} task=${x} showArea areaName=${areaName(x.area_id)} sel=${isSel('task', x.id)} onOpen=${() => open({ kind: 'task', id: x.id })} />`)}</${Section}>` : null}
    ${res ? html`<${Section} title=${`Records (${res.records.length})`}>
      ${res.records.length ? res.records.map((r) => html`<${RecRow} key=${r.id} rec=${r} areaName=${areaName(r.area_id)} sel=${isSel('record', r.id)} onOpen=${() => open({ kind: 'record', id: r.id })} />`)
        : html`<div class="empty">Nothing found. Try another word, or German.</div>`}
    </${Section}>` : null}
  </div>`;
}

// ---------- Detail ----------
function TaskDetail({ id, data, open, act, version }) {
  const [task, setTask] = useState(null);
  const [src, setSrc] = useState(null);
  const [thread, setThread] = useState([]);
  useEffect(() => {
    let live = true;
    (async () => {
      const { data: t } = await sb.from('tasks').select('*').eq('id', id).single();
      if (!live) return;
      setTask(t); setSrc(null); setThread([]);
      if (t?.source_record_id) {
        const { data: r } = await sb.from('records').select('*').eq('id', t.source_record_id).single();
        if (!live) return;
        setSrc(r);
        if (r?.thread) {
          const { data: th } = await sb.from('records').select('id,title,occurred_on').eq('thread', r.thread).order('occurred_on', { ascending: false }).limit(12);
          if (live) setThread(th ?? []);
        }
      }
    })();
    return () => { live = false; };
  }, [id, version]);
  if (!task) return html`<p class="muted">Loading…</p>`;
  const t = today();
  const area = data.areas.find((a) => a.id === task.area_id)?.name;
  const late = task.due_date && task.due_date < t;
  const dueLabel = task.kind === 'waiting_on_others' ? 'Expect by' : 'Due';
  return html`<div>
    <div class="kicker">${[area, KIND[task.kind]].filter(Boolean).join(' · ')}</div>
    <h2>${task.title}</h2>
    <div class="chips">
      ${task.waiting_on ? html`<span class="chip">Waiting on ${task.waiting_on}</span>` : null}
      ${task.due_date ? html`<span class=${'chip' + (late ? ' late' : '')}>${dueLabel} ${longDate(task.due_date)}${late ? ` · ${plural(diffDays(task.due_date, t), 'day')} ${task.kind === 'waiting_on_others' ? 'late' : 'overdue'}` : ''}</span>` : null}
      <span class="chip">Owner: ${task.owner}</span>
      ${task.done_at ? html`<span class="chip">Done ${new Date(task.done_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}</span>` : null}
    </div>
    ${task.notes ? html`<p class="prose">${task.notes}</p>` : null}
    ${src ? html`<h2 class="sec">From</h2><div class="card"><${RecRow} rec=${src} onOpen=${() => open({ kind: 'record', id: src.id })} /></div>` : null}
    ${thread.length > 1 ? html`<h2 class="sec">Thread · ${src.thread}</h2><div class="card thread">${thread.map((r) => html`<${RecRow} key=${r.id} rec=${r} onOpen=${() => open({ kind: 'record', id: r.id })} />`)}</div>` : null}
    <div class="actions">
      ${task.done_at
        ? html`<button class="btn" onClick=${() => act.undone(task)}>Reopen</button>`
        : html`<button class="btn primary" onClick=${() => act.done(task)}>${task.kind === 'waiting_on_others' ? 'Mark answered' : 'Done'}</button>
               <button class="btn" onClick=${() => act.push(task, 7)}>Push back a week</button>`}
      ${src?.message_id ? html`<a class="btn" href=${mailUrl(src.message_id)}>Open in Mail</a>` : null}
      ${src?.link ? html`<a class="btn" href=${src.link} target="_blank" rel="noopener">${src?.message_id ? 'Outlook web' : 'Open email'}</a>` : null}
    </div>
  </div>`;
}

function RecordDetail({ id, data, open, act, version }) {
  const [rec, setRec] = useState(null);
  const [thread, setThread] = useState([]);
  const [tasks, setTasks] = useState([]);
  useEffect(() => {
    let live = true;
    (async () => {
      const { data: r } = await sb.from('records').select('*').eq('id', id).single();
      if (!live) return;
      setRec(r); setThread([]); setTasks([]);
      const [th, tk] = await Promise.all([
        r?.thread ? sb.from('records').select('id,title,occurred_on').eq('thread', r.thread).order('occurred_on', { ascending: false }).limit(15) : Promise.resolve({ data: [] }),
        sb.from('tasks').select('*').eq('source_record_id', id),
      ]);
      if (!live) return;
      setThread(th.data ?? []); setTasks(tk.data ?? []);
      if (r && !r.seen_at) act.seen([r.id], true);
    })();
    return () => { live = false; };
  }, [id, version]);
  if (!rec) return html`<p class="muted">Loading…</p>`;
  const area = data.areas.find((a) => a.id === rec.area_id)?.name;
  const facts = [
    ['Date', longDate(rec.occurred_on)],
    rec.amount != null ? ['Amount', money(rec.amount, rec.currency)] : null,
    rec.expires_on ? [rec.type === 'purchase' ? 'Warranty / cover until' : 'Expires / renews', longDate(rec.expires_on)] : null,
    rec.reference ? ['Reference', rec.reference] : null,
  ].filter(Boolean);
  return html`<div>
    <div class="kicker">${[area, TYPE[rec.type]].filter(Boolean).join(' · ')}</div>
    <h2>${rec.title}</h2>
    ${rec.summary ? html`<p class="prose">${rec.summary}</p>` : null}
    <div class="facts">${facts.map(([l, v]) => html`<div class="fact"><div class="l">${l}</div><div class="v">${v}</div></div>`)}</div>
    ${rec.people?.length ? html`<div class="chips">${rec.people.map((p) => html`<span class="chip">${p}</span>`)}</div>` : null}
    ${rec.details ? html`<p class="prose" style="font-size:14px;color:var(--muted)">${rec.details}</p>` : null}
    ${tasks.length ? html`<h2 class="sec">Tasks from this</h2><div class="card">${tasks.map((x) => html`<${TaskRow} key=${x.id} task=${x} onOpen=${() => open({ kind: 'task', id: x.id })} />`)}</div>` : null}
    ${thread.length > 1 ? html`<h2 class="sec">Thread · ${rec.thread}</h2><div class="card thread">${thread.map((r) => html`<${RecRow} key=${r.id} rec=${r} sel=${r.id === rec.id} onOpen=${() => open({ kind: 'record', id: r.id })} />`)}</div>` : null}
    <div class="actions">
      ${rec.message_id ? html`<a class="btn primary" href=${mailUrl(rec.message_id)}>Open in Mail</a>` : null}
      ${rec.link ? html`<a class=${rec.message_id ? 'btn' : 'btn primary'} href=${rec.link} target="_blank" rel="noopener">${rec.message_id ? 'Outlook web' : 'Open email'}</a>` : null}
    </div>
  </div>`;
}

function Settings({ theme, setTheme, email }) {
  return html`<div>
    <h2>Settings</h2>
    <h2 class="sec">Appearance</h2>
    <div class="seg" role="group" aria-label="Appearance">
      ${['system', 'light', 'dark'].map((t) => html`<button class=${theme === t ? 'on' : ''} aria-pressed=${theme === t} onClick=${() => setTheme(t)}>${t[0].toUpperCase() + t.slice(1)}</button>`)}
    </div>
    <h2 class="sec">Account</h2>
    <p class="prose">Signed in as ${email}</p>
    <button class="btn" onClick=${() => sb.auth.signOut()}>Sign out</button>
    <div class="foot">Life Admin ${VERSION}</div>
  </div>`;
}

// ---------- Home dashboard (right pane when nothing is selected) ----------
function Spark({ series, color = 'var(--accent)', h = 64 }) {
  // series: [{ vals: [number|null], color, dashed }]
  const all = series.flatMap((s) => s.vals).filter((v) => v != null);
  if (all.length < 2) return html`<div class="muted" style="font-size:12px;height:${h}px">Not enough data yet.</div>`;
  const min = Math.min(...all), max = Math.max(...all), pad = (max - min) * 0.12 || 1;
  const lo = min - pad, hi = max + pad, W = 300, n = series[0].vals.length;
  const x = (i) => (n === 1 ? W / 2 : (i / (n - 1)) * W);
  const y = (v) => h - ((v - lo) / (hi - lo)) * h;
  const path = (vals) => {
    let d = '', pen = false;
    vals.forEach((v, i) => { if (v == null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)} `; pen = true; });
    return d;
  };
  return html`<svg viewBox=${`0 0 ${W} ${h}`} preserveAspectRatio="none" width="100%" height=${h} aria-hidden="true" style="display:block;overflow:visible">
    ${series.map((s) => html`<path d=${path(s.vals)} fill="none" stroke=${s.color || color} stroke-width=${s.dashed ? 1.5 : 2}
      stroke-dasharray=${s.dashed ? '4 4' : null} vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round" />`)}
  </svg>`;
}
const rolling = (vals, k = 7) => vals.map((_, i) => {
  const w = vals.slice(Math.max(0, i - k + 1), i + 1).filter((v) => v != null);
  return w.length ? w.reduce((a, b) => a + b, 0) / w.length : null;
});
const num = (v) => (v == null ? null : Number(v));
const r1 = (v) => (v == null ? '–' : Math.round(v * 10) / 10);

function HealthCard({ title, unit, vals, dates, betterHigh }) {
  const last = [...vals].reverse().find((v) => v != null);
  const avg = rolling(vals);
  const a7 = avg[avg.length - 1];
  const tone = last == null || a7 == null || Math.abs(last - a7) < Math.max(0.03 * Math.abs(a7), 0.05) || betterHigh == null
    ? '' : (last > a7) === betterHigh ? 'var(--good)' : 'var(--warn)';
  return html`<div class="card" style="padding:12px 14px">
    <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px">
      <span class="muted" style="font-size:12px;font-weight:600">${title}</span>
      <span style="font-size:20px;font-weight:700;color:${tone || 'var(--text)'}">${r1(last)}<span class="muted" style="font-size:12px;font-weight:500"> ${unit}</span></span>
    </div>
    <div class="muted" style="font-size:12px;margin:2px 0 8px">7-day avg ${r1(a7)} · 30 days</div>
    <${Spark} series=${[{ vals, color: 'var(--accent)' }, { vals: avg, color: 'var(--faint)', dashed: true }]} />
    <div class="muted" style="display:flex;justify-content:space-between;font-size:11px;margin-top:4px"><span>${dayMonth(dates[0])}</span><span>${dayMonth(dates[dates.length - 1])}</span></div>
  </div>`;
}

function Home({ data, open, version, showArea }) {
  const [stats, setStats] = useState(null);
  const [recs, setRecs] = useState([]);
  const t = today();
  useEffect(() => {
    let live = true;
    Promise.all([
      sb.from('daily_stats').select('date,sleep_h,hrv,resting_hr,weight,ctl,atl').gte('date', addDays(t, -29)).lte('date', t).order('date'),
      sb.from('records').select('id,title,type,occurred_on,expires_on,area_id')
        .or(`and(occurred_on.gte.${t},occurred_on.lte.${addDays(t, 200)},type.in.(appointment,training)),and(expires_on.gte.${t},expires_on.lte.${addDays(t, 6)})`),
    ]).then(([s, r]) => { if (live) { setStats(s.data ?? []); setRecs(r.data ?? []); } });
    return () => { live = false; };
  }, [version]);

  // this week
  const days = [...Array(7)].map((_, i) => addDays(t, i));
  const itemsFor = (d) => [
    ...recs.filter((r) => r.occurred_on === d && (r.type === 'appointment' || r.type === 'training'))
      .map((r) => ({ key: 'r' + r.id, label: r.title, tag: TYPE[r.type], go: () => open({ kind: 'record', id: r.id }) })),
    ...data.tasks.filter((x) => x.due_date === d).sort((a, b) => a.kind.localeCompare(b.kind))
      .map((x) => ({ key: 't' + x.id, label: x.title, tag: x.kind === 'waiting_on_others' ? 'Reply due' : x.kind === 'waiting_on_me' ? 'Decide' : 'Due', go: () => open({ kind: 'task', id: x.id }) })),
    ...recs.filter((r) => r.expires_on === d).map((r) => ({ key: 'e' + r.id, label: r.title, tag: 'Renews', go: () => open({ kind: 'record', id: r.id }) })),
  ];
  const dayLabel = (d, i) => html`${i === 0 ? 'Today' : fmt(d, { weekday: 'short' })} <span class="muted" style="font-weight:500">${fmt(d, { day: 'numeric' })}</span>`;
  const weekRows = [];
  days.forEach((d, i) => {
    const items = itemsFor(d);
    const last = weekRows[weekRows.length - 1];
    if (!items.length && last && last.free) { last.end = i; last.label = html`${dayLabel(days[last.start], last.start)} – ${dayLabel(d, i)}`; return; }
    weekRows.push(items.length ? { key: d, items, label: dayLabel(d, i) } : { key: d, free: true, start: i, end: i, label: dayLabel(d, i) });
  });
  // health
  const series = useMemo(() => {
    if (!stats) return null;
    const map = new Map(stats.map((s) => [s.date, s]));
    const dates = [...Array(30)].map((_, i) => addDays(t, i - 29));
    const col = (k) => dates.map((d) => num(map.get(d)?.[k]));
    return { dates, sleep: col('sleep_h'), hrv: col('hrv'), rhr: col('resting_hr'), weight: col('weight'), ctl: col('ctl'), atl: col('atl') };
  }, [stats]);
  // areas worth a look
  const areas = data.areas.filter((a) => !a.archived).map((a) => ({ ...a, open: data.tasks.filter((x) => x.area_id === a.id).length }))
    .filter((a) => a.open > 0);
  const upcoming = recs.filter((r) => r.occurred_on > addDays(t, 6) && r.type === 'appointment').sort((a, b) => a.occurred_on.localeCompare(b.occurred_on)).slice(0, 6);

  return html`<div>
    <h2 style="margin-top:0">Overview</h2>

    <h2 class="sec">This week</h2>
    <div class="card week">
      ${weekRows.map((w) => w.free
        ? html`<div key=${w.key} class="row" style="cursor:default">
            <span style="width:110px;flex:none;font-weight:600;font-size:13px">${w.label}</span>
            <span class="t free">free</span>
          </div>`
        : html`<div key=${w.key} class="row" style="align-items:flex-start;cursor:default">
            <span style="width:110px;flex:none;font-weight:600;font-size:13px">${w.label}</span>
            <span class="t" style="display:flex;flex-direction:column;gap:4px">
              ${w.items.map((it) => html`<button key=${it.key} onClick=${it.go} style="background:none;border:none;padding:0;text-align:left;cursor:pointer;font-size:14px">
                <span class="muted" style="font-size:12px">${it.tag} · </span>${it.label}</button>`)}
            </span>
          </div>`)}
    </div>

    <h2 class="sec">Health</h2>
    ${series == null ? html`<div class="card empty">Loading…</div>` : html`<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px">
      <${HealthCard} title="Sleep" unit="h" vals=${series.sleep} dates=${series.dates} betterHigh=${true} />
      <${HealthCard} title="HRV" unit="ms" vals=${series.hrv} dates=${series.dates} betterHigh=${true} />
      <${HealthCard} title="Resting HR" unit="bpm" vals=${series.rhr} dates=${series.dates} betterHigh=${false} />
      <${HealthCard} title="Weight" unit="kg" vals=${series.weight} dates=${series.dates} betterHigh=${false} />
      <div class="card" style="padding:12px 14px">
        <div style="display:flex;justify-content:space-between;align-items:baseline">
          <span class="muted" style="font-size:12px;font-weight:600">Fitness vs fatigue</span>
          <span style="font-size:13px"><span style="color:var(--accent)">fit ${r1([...series.ctl].reverse().find((v) => v != null))}</span> · <span style="color:var(--warn)">fat ${r1([...series.atl].reverse().find((v) => v != null))}</span></span>
        </div>
        <div class="muted" style="font-size:12px;margin:2px 0 8px">Form = fitness − fatigue</div>
        <${Spark} series=${[{ vals: series.ctl, color: 'var(--accent)' }, { vals: series.atl, color: 'var(--warn)' }]} />
        <div class="muted" style="display:flex;justify-content:space-between;font-size:11px;margin-top:4px"><span>${dayMonth(series.dates[0])}</span><span>${dayMonth(series.dates[29])}</span></div>
      </div>
    </div>`}

    ${areas.length ? html`<h2 class="sec">Areas</h2>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px">
        ${areas.map((a) => html`<button key=${a.id} class="card" onClick=${() => showArea && showArea(a.id)} style="padding:12px 14px;text-align:left;cursor:pointer">
          <div style="display:flex;justify-content:space-between;gap:8px"><span style="font-weight:600">${a.name}</span><span class="muted" style="font-size:12px">${`${a.open} open`}</span></div>
          ${a.status_note ? html`<div class="muted" style="font-size:13px;margin-top:6px;white-space:pre-line;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden">${a.status_note}</div>` : null}
        </button>`)}
      </div>` : null}

    ${upcoming.length ? html`<h2 class="sec">Coming up</h2><div class="card">
      ${upcoming.map((r) => html`<${RecRow} key=${r.id} rec=${r} meta=${`in ${plural(diffDays(t, r.occurred_on), 'day')}`} onOpen=${() => open({ kind: 'record', id: r.id })} />`)}
    </div>` : null}
  </div>`;
}

function Detail({ sel, ...p }) {
  if (!sel || sel.kind === 'home') return html`<${Home} ...${p} />`;
  if (sel.kind === 'task') return html`<${TaskDetail} id=${sel.id} ...${p} />`;
  if (sel.kind === 'record') return html`<${RecordDetail} id=${sel.id} ...${p} />`;
  if (sel.kind === 'settings') return html`<${Settings} ...${p} />`;
  return null;
}

// ---------- sign in (email + password; works with iCloud Keychain / password managers) ----------
const APP_URL = location.origin + location.pathname.replace(/index\.html$/, '');
function SignIn() {
  const [mode, setMode] = useState('in'); // in | create | forgot
  const [email, setEmail] = useState(MY_EMAIL);
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const go = async (e) => {
    e.preventDefault(); setBusy(true); setErr(''); setMsg('');
    const em = email.trim();
    let error;
    if (mode === 'in') ({ error } = await sb.auth.signInWithPassword({ email: em, password: pw }));
    if (mode === 'create') {
      const r = await sb.auth.signUp({ email: em, password: pw, options: { emailRedirectTo: APP_URL } });
      error = r.error;
      if (!error && !r.data.session) setMsg('Check your email and tap the confirm link once (it opens in Safari: that is fine). Then come back here and sign in.');
    }
    if (mode === 'forgot') {
      ({ error } = await sb.auth.resetPasswordForEmail(em, { redirectTo: APP_URL }));
      if (!error) setMsg('Reset link sent. Open it, set a new password there, then sign in here.');
    }
    setBusy(false);
    if (error) setErr(error.message);
  };
  const label = { in: 'Sign in', create: 'Create account', forgot: 'Send reset link' }[mode];
  return html`<div class="center"><form class="login" onSubmit=${go}>
    <h1>Life Admin</h1>
    <label class="muted" for="em">Email</label>
    <input id="em" type="email" autocomplete="username" value=${email} onInput=${(e) => setEmail(e.target.value)} required />
    ${mode !== 'forgot' ? html`<label class="muted" for="pw">Password</label>
      <input id="pw" type="password" autocomplete=${mode === 'create' ? 'new-password' : 'current-password'} minlength="8" value=${pw} onInput=${(e) => setPw(e.target.value)} required />` : null}
    <button class="btn primary" disabled=${busy} type="submit" style="justify-content:center">${busy ? 'One moment…' : label}</button>
    ${msg ? html`<p class="prose">${msg}</p>` : null}
    ${err ? html`<div class="err">${err}</div>` : null}
    <div style="display:flex;gap:16px;flex-wrap:wrap">
      ${mode !== 'in' ? html`<button type="button" class="linkbtn" onClick=${() => setMode('in')}>Sign in</button>` : null}
      ${mode !== 'create' ? html`<button type="button" class="linkbtn" onClick=${() => setMode('create')}>First time? Create account</button>` : null}
      ${mode !== 'forgot' ? html`<button type="button" class="linkbtn" onClick=${() => setMode('forgot')}>Forgot password</button>` : null}
    </div>
  </form></div>`;
}

// Opened from a password-reset email (usually in Safari): set the new password here.
function NewPassword({ done }) {
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');
  const save = async (e) => {
    e.preventDefault();
    const { error } = await sb.auth.updateUser({ password: pw });
    if (error) setErr(error.message); else done();
  };
  return html`<div class="center"><form class="login" onSubmit=${save}>
    <h1>New password</h1>
    <input type="password" autocomplete="new-password" minlength="8" aria-label="New password" value=${pw} onInput=${(e) => setPw(e.target.value)} required />
    <button class="btn primary" type="submit" style="justify-content:center">Save password</button>
    ${err ? html`<div class="err">${err}</div>` : null}
  </form></div>`;
}

// ---------- app ----------
function App({ session }) {
  const width = useWidth();
  const layout = width >= 1100 ? 'three' : width >= 700 ? 'two' : 'one';
  const [data, setData] = useState(() => store.get('cache.today', null));
  const [stats, setStats] = useState(() => store.get('cache.stats', null));
  const [err, setErr] = useState('');
  const [tab, setTab] = useState('today'); // today | areas | search
  const [areaId, setAreaId] = useState(null);
  const [sel, setSel] = useState(null);
  const [theme, setThemeState] = useState(() => store.get('theme', 'system'));
  const [version, setVersion] = useState(0);
  const [query, setQuery] = useState('');
  const searchRef = useRef(null);

  const reload = useCallback(async (withStats) => {
    try {
      const d = await loadToday(); setData(d); store.set('cache.today', d); setErr('');
      setVersion((v) => v + 1);
    } catch (e) { setErr(e.message || String(e)); }
    if (withStats) loadStats().then((s) => { setStats(s); store.set('cache.stats', s); }).catch(() => {});
  }, []);

  useEffect(() => { reload(true); }, []);
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible' && (!data || Date.now() - data.at > 60000)) reload(true); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [data]);
  useEffect(() => {
    if (layout === 'one') return;
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (layout === 'three' && searchRef.current) searchRef.current.focus(); else setTab('search');
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [layout]);

  const setTheme = (t) => {
    setThemeState(t); store.set('theme', t);
    const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  };

  const act = useMemo(() => ({
    reload,
    done: async (t) => { await sb.from('tasks').update({ done_at: new Date().toISOString() }).eq('id', t.id); reload(); },
    undone: async (t) => { await sb.from('tasks').update({ done_at: null }).eq('id', t.id); reload(); },
    push: async (t, n) => {
      const base = t.due_date && t.due_date > today() ? t.due_date : today();
      await sb.from('tasks').update({ due_date: addDays(base, n) }).eq('id', t.id); reload();
    },
    seen: async (ids, quiet) => { await sb.from('records').update({ seen_at: new Date().toISOString() }).in('id', ids).is('seen_at', null); if (!quiet) reload(); else setTimeout(() => reload(), 400); },
    seenAll: async () => { await sb.from('records').update({ seen_at: new Date().toISOString() }).is('seen_at', null); reload(); },
  }), [reload]);

  if (!data) {
    return html`<div class="center"><div class="login">${err ? html`<div class="err">Couldn't load: ${err}</div><button class="btn" onClick=${() => reload(true)}>Try again</button>` : html`<p class="muted">Loading…</p>`}</div></div>`;
  }

  const open = (s) => setSel(s);
  const common = { data, selected: sel, open, act, version };
  const showArea = (id) => { setAreaId(id); setTab('areas'); setSel(null); };
  const detailProps = { ...common, theme, setTheme, email: session.user.email, showArea };

  const listContent = () => {
    if (tab === 'search') return html`<${SearchPanel} ...${common} autoFocus=${layout === 'one'} initial=${layout === 'three' ? query : undefined} hideBox=${layout === 'three'} />`;
    if (tab === 'areas') {
      return areaId
        ? html`<${AreaPage} ...${common} areaId=${areaId} onBack=${layout === 'three' ? null : () => setAreaId(null)} />`
        : html`<${AreasList} data=${data} openArea=${(id) => setAreaId(id)} />`;
    }
    return html`<${TodayList} ...${common} stats=${stats} showStats=${layout !== 'three'} wide=${layout === 'three'} showGear=${layout === 'two'} onReload=${() => reload(true)} />`;
  };
  const banner = err ? html`<div class="card empty err" style="margin-bottom:10px">Offline or error: showing last saved view. ${err}</div>` : null;

  if (layout === 'one') {
    return html`<div class="shell">
      <div class="list">${banner}${listContent()}</div>
      <nav class="tabs" aria-label="Sections">
        ${[['today', 'Today'], ['areas', 'Areas'], ['search', 'Search']].map(([k, l]) => html`<button class=${tab === k ? 'on' : ''} aria-current=${tab === k ? 'page' : null}
          onClick=${() => { if (k === tab && k === 'areas') setAreaId(null); setTab(k); setSel(null); }}>${l}</button>`)}
        <button class=${sel?.kind === 'settings' ? 'on' : ''} onClick=${() => open({ kind: 'settings' })}>Settings</button>
      </nav>
      ${sel ? html`<div class="overlay"><button class="back" onClick=${() => setSel(null)}>‹ Back</button><${Detail} sel=${sel} ...${detailProps} /></div>` : null}
    </div>`;
  }

  if (layout === 'two') {
    return html`<div class="shell"><div class="cols wide">
      <div class="list">
        <div class="seg" role="group" aria-label="Sections" style="margin-bottom:12px">
          ${[['today', 'Today'], ['areas', 'Areas'], ['search', 'Search']].map(([k, l]) => html`<button class=${tab === k ? 'on' : ''} aria-pressed=${tab === k}
            onClick=${() => { if (k === tab && k === 'areas') setAreaId(null); setTab(k); }}>${l}</button>`)}
        </div>
        ${banner}${listContent()}
      </div>
      <div class="detail"><${Detail} sel=${sel} ...${detailProps} /></div>
    </div></div>`;
  }

  // three panes (Mac / Windows / big iPad)
  return html`<div class="shell">
    <div class="topbar">
      <label class="search"><${Icon} d=${SEARCH} size=${14} /><input ref=${searchRef} type="search" aria-label="Search everything" placeholder="Search everything…  e.g. when did I buy the iPhone Duo"
        value=${query} onInput=${(e) => { setQuery(e.target.value); setTab(e.target.value ? 'search' : 'today'); }} /><span class="kbd">⌘K</span></label>
    </div>
    <div class="cols wide">
      <nav class="sidebar" aria-label="Areas">
        <button class=${'nav' + (tab === 'today' ? ' on' : '')} onClick=${() => { setTab('today'); setQuery(''); setSel(null); }}><span>Today</span></button>
        <div class="navlabel">Areas</div>
        ${data.areas.filter((a) => !a.archived).map((a) => {
          const n = data.tasks.filter((t) => t.area_id === a.id).length;
          return html`<button class=${'nav' + (tab === 'areas' && areaId === a.id ? ' on' : '')} onClick=${() => { showArea(a.id); setQuery(''); }}>
            <span>${a.name}</span><span class="c">${n || ''}</span></button>`;
        })}
        <div style="margin-top:auto;padding-top:14px;display:flex;flex-direction:column;gap:8px">
          <${StatsStrip} stats=${stats} side onOpen=${() => open({ kind: 'home' })} />
          <button class=${'nav' + (sel?.kind === 'settings' ? ' on' : '')} onClick=${() => open({ kind: 'settings' })}><span>Settings</span></button>
        </div>
      </nav>
      <div class="list">${banner}${listContent()}</div>
      <div class="detail"><${Detail} sel=${sel} ...${detailProps} /></div>
    </div>
  </div>`;
}

function Root() {
  const [session, setSession] = useState(undefined);
  const [recovering, setRecovering] = useState(false);
  useEffect(() => {
    sb.auth.getSession().then(({ data }) => setSession(data.session ?? null));
    const { data: sub } = sb.auth.onAuthStateChange((e, s) => {
      if (e === 'PASSWORD_RECOVERY') setRecovering(true);
      setSession(s ?? null);
    });
    return () => sub.subscription.unsubscribe();
  }, []);
  if (session === undefined) return html`<div class="center"><p class="muted">Loading…</p></div>`;
  if (recovering) return html`<${NewPassword} done=${() => { setRecovering(false); history.replaceState(null, '', APP_URL); }} />`;
  if (!session) return html`<${SignIn} />`;
  return html`<${App} session=${session} />`;
}

render(html`<${Root} />`, document.getElementById('app'));
