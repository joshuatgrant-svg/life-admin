import { html, render, useState, useEffect, useMemo, useCallback, useRef } from './vendor/preact-htm.js';

// ---------- config ----------
const SUPABASE_URL = 'https://cuydvpajxdloezgeouhi.supabase.co';
const SUPABASE_KEY = 'sb_publishable_2-fuqrPGktM2MJUB0MV0RQ_oAWQtfEU';
const MY_EMAIL = 'joshuatgrant@hotmail.co.uk';
const VERSION = '1.6.0';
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

function useSize() {
  // iOS home-screen apps sometimes report the portrait size at launch and fire no resize afterwards,
  // so measure again a few times after start, on rotation, and whenever the app comes back to the front.
  const get = () => ({
    // layout viewport, so the on-screen keyboard (which only shrinks the visual viewport) never flips the layout
    w: document.documentElement.clientWidth || window.innerWidth,
    h: document.documentElement.clientHeight || window.innerHeight,
  });
  const [s, setS] = useState(get);
  useEffect(() => {
    const f = () => setS((old) => { const n = get(); return n.w === old.w && n.h === old.h ? old : n; });
    const timers = [50, 250, 600, 1200, 2500].map((t) => setTimeout(f, t));
    const later = () => [100, 400].forEach((t) => setTimeout(f, t));
    const mq = matchMedia('(orientation: landscape)');
    addEventListener('resize', f); addEventListener('orientationchange', later); addEventListener('pageshow', later);
    document.addEventListener('visibilitychange', later);
    window.visualViewport?.addEventListener('resize', f);
    mq.addEventListener?.('change', later);
    return () => {
      timers.forEach(clearTimeout);
      removeEventListener('resize', f); removeEventListener('orientationchange', later); removeEventListener('pageshow', later);
      document.removeEventListener('visibilitychange', later);
      window.visualViewport?.removeEventListener('resize', f);
      mq.removeEventListener?.('change', later);
    };
  }, []);
  return s;
}
const RAIL_ICONS = {
  today: html`<rect x="4" y="5" width="16" height="15" rx="2"></rect><path d="M4 10h16M9 3v4M15 3v4"></path>`,
  overview: html`<path d="M4 19V5M4 19h16"></path><path d="M7 15l4-4 3 3 5-6"></path>`,
  areas: html`<rect x="4" y="4" width="7" height="7" rx="1.5"></rect><rect x="13" y="4" width="7" height="7" rx="1.5"></rect><rect x="4" y="13" width="7" height="7" rx="1.5"></rect><rect x="13" y="13" width="7" height="7" rx="1.5"></rect>`,
};

// ---------- data ----------
async function loadToday() {
  const t = today();
  const rs = await Promise.all([
    sb.from('areas').select('*').order('sort_order'),
    sb.from('tasks').select('*').is('done_at', null),
    sb.from('records').select('id,title,type,occurred_on,area_id,summary,created_at').is('seen_at', null).neq('type', 'training')
      .order('created_at', { ascending: false }).limit(40),
    sb.from('records').select('id,title,type,occurred_on,area_id,summary').in('type', ['appointment', 'training']).eq('occurred_on', t),
    sb.from('records').select('id,title,type,expires_on,area_id,amount,currency,renewal_handled_for').not('expires_on', 'is', null).gte('expires_on', t).lte('expires_on', addDays(t, 30))
      .order('expires_on'),
  ]);
  for (const r of rs) if (r.error) throw r.error;
  const [areas, allTasks, unseen, dated, expiring] = rs.map((r) => r.data);
  // subscriptions/memberships stay out of the way until they're within a month
  const subs = new Set(areas.filter((a) => /subscription|membership/i.test(a.name)).map((a) => a.id));
  const soon = addDays(t, 30);
  const tasks = allTasks.filter((x) => !(subs.has(x.area_id) && x.due_date && x.due_date > soon));
  const live = expiring.filter((r) => r.renewal_handled_for !== r.expires_on);
  return { date: t, areas, tasks, unseen, dated, expiring: live, at: Date.now() };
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

// area colours: a quiet dot per area so they're easy to tell apart
const AREA_COLORS = ['#3D6FB6', '#9A7414', '#6B4FA0', '#2E8B57', '#B4547A', '#2C8C99', '#8A6A3A', '#5A64C8', '#A3503A', '#4E8A2E'];
const areaColor = (areas, id) => { const i = areas.findIndex((a) => a.id === id); return i < 0 ? 'var(--faint)' : AREA_COLORS[i % AREA_COLORS.length]; };
const initial = (o) => (o || 'J').trim().charAt(0).toUpperCase();
const onEnter = (f) => (e) => (e.key === 'Enter' && e.target === e.currentTarget ? f() : null);
const tssOf = (r) => { const m = /TSS\s*(\d+)/i.exec(r.summary || ''); return m ? Number(m[1]) : null; };
const splitTitle = (title) => { const m = /^(.*?)\s*\(([^)]*)\)\s*$/.exec(title); return m ? [m[1], m[2]] : [title, '']; };

function chaserUrl(task) {
  const asked = task.asked_on || task.created_at?.slice(0, 10);
  return claudeUrl(`Life Admin: draft a chaser. We're still waiting on ${task.waiting_on || 'someone'} about "${task.title}".
Asked on ${asked ? longDate(asked) : 'unknown'}; we expected an answer by ${task.due_date ? longDate(task.due_date) : 'now'}.${task.notes ? `\nContext: ${task.notes}` : ''}
${task.owner === 'Miriam' ? 'Miriam sent the original from her own account, so it probably isn\'t in my mailbox: write the email text here for her to send.' : 'Find the original thread in my Outlook (joshuatgrant@hotmail.co.uk) and create a reply draft only. Never send it.'}
Keep it short, friendly and in the language of the original (German if unsure). Then show me the draft.`);
}

function TaskRow({ task, sel, onOpen, onTick, areaName, color, showArea = true }) {
  const t = today();
  let main = '', late = false;
  if (task.due_date) {
    late = task.due_date < t;
    main = late ? `${plural(diffDays(task.due_date, t), 'day')} overdue` : task.kind === 'waiting_on_me' ? `by ${when(task.due_date)}` : when(task.due_date);
  } else main = 'anytime';
  const dl = task.deadline ? (task.deadline < t ? `missed ${dayMonth(task.deadline)}` : `deadline ${dayMonth(task.deadline)}`) : null;
  const sub = [task.owner === 'Miriam' ? 'Miriam' : null, task.waiting_on, showArea ? areaName : null].filter(Boolean).join(', ');
  return html`<div class=${'row' + (sel ? ' sel' : '')} role="button" tabindex="0" onClick=${onOpen} onKeyDown=${onEnter(onOpen)}>
    ${onTick ? html`<button class="tick" aria-label=${'Mark done: ' + task.title} onClick=${(e) => { e.stopPropagation(); onTick(); }}></button>` : null}
    <span class="t"><span class="tt">${task.title}</span>${sub ? html`<span class="sub">${showArea && areaName ? html`<span class="dot" style=${'background:' + color}></span>` : null}${sub}</span>` : null}</span>
    <span class="m"><b class=${late ? 'late' : ''}>${main}</b>${dl ? html`<span class="late">${dl}</span>` : null}</span>
  </div>`;
}

function WaitRow({ task, sel, onOpen }) {
  const t = today();
  const asked = task.asked_on || task.created_at?.slice(0, 10) || t;
  const exp = task.due_date;
  const total = exp ? Math.max(1, diffDays(asked, exp)) : 7;
  const gone = diffDays(asked, t);
  const over = exp && exp < t;
  const left = exp ? diffDays(t, exp) : null;
  const soon = !over && left != null && left <= 1;
  const pct = Math.max(4, Math.min(100, Math.round((gone / total) * 100)));
  const by = over ? `${plural(-left, 'day')} late` : left === 0 ? 'today' : left === 1 ? 'tomorrow' : exp ? `by ${dayMonth(exp)}` : '';
  return html`<div class=${'row wait' + (sel ? ' sel' : '')} role="button" tabindex="0" onClick=${onOpen} onKeyDown=${onEnter(onOpen)}>
    <span class=${'who' + (task.owner === 'Miriam' ? '' : ' j')} title=${task.owner} aria-label=${task.owner}>${initial(task.owner)}</span>
    <span class="t">
      <span class="top"><span class="tt">${task.title}</span><span class=${'by' + (over ? ' late' : '')} style=${soon ? 'color:var(--text);font-weight:700' : null}>${by}</span></span>
      <span class="sub">${[task.waiting_on, `asked ${dayMonth(asked)}`].filter(Boolean).join(', ')}</span>
      <span class=${'bar' + (over ? ' over' : soon ? ' soon' : '')} role="img" aria-label=${over ? 'Late' : `${pct}% of the waiting time used`}><i style=${'width:' + pct + '%'}></i></span>
      ${over ? html`<a class="chase" href=${chaserUrl(task)} target="_blank" rel="noopener" onClick=${(e) => e.stopPropagation()}>Draft a chaser</a>` : null}
    </span>
  </div>`;
}

function RecRow({ rec, sel, onOpen, meta, areaName, color, onTick, tickLabel }) {
  return html`<div class=${'row' + (sel ? ' sel' : '')} role="button" tabindex="0" onClick=${onOpen} onKeyDown=${onEnter(onOpen)}>
    ${onTick ? html`<button class="tick" aria-label=${(tickLabel || 'Mark handled') + ': ' + rec.title} onClick=${(e) => { e.stopPropagation(); onTick(); }}></button>` : null}
    <span class="t"><span class="tt">${rec.title}</span>${rec.snippet && rec.snippet.includes('[[') ? html`<${Snip} text=${rec.snippet} />` : null}${areaName ? html`<span class="sub">${color ? html`<span class="dot" style=${'background:' + color}></span>` : null}${areaName}</span>` : null}</span>
    <span class="m">${meta ?? dayMonth(rec.occurred_on)}</span>
  </div>`;
}

const Section = ({ title, n, children, right }) => html`<section>
  <div class="head"><h2 class="sec">${title}${n != null && n !== '' ? html`<span class="n">${n}</span>` : null}</h2>${right || null}</div>
  <div class="rows">${children}</div>
</section>`;

// ---------- body check ----------
function Verdict({ stats, training, onOpen }) {
  if (!stats) return null;
  if (!stats.available) return html`<div class="verdict empty">${stats.refresh_error || 'No health data yet.'}</div>`;
  const { sleep, hrv, resting_hr: rhr, form, weight } = stats;
  const bad = [sleep, hrv, rhr].filter((m) => m?.good === false).length;
  const heavy = form && form.value < -20;
  const say = bad >= 2 || heavy
    ? `Recovery's a bit low. ${training ? 'Take the easy option today.' : 'Go easy today.'}`
    : bad === 1 ? 'Mostly fine. One number is off, so keep it steady.'
      : training ? 'Looking good. Train as planned.' : 'Looking good.';
  const cls = (m) => (m?.good === true ? 'good' : m?.good === false ? 'bad' : '');
  const cell = (v, label, sub, c) => html`<span><b class=${c || ''}>${v ?? '–'}</b>${label}${sub ? html`<br />${sub}` : null}</span>`;
  const wk = weight?.change_7d;
  return html`<button class="verdict" onClick=${onOpen} aria-label=${say + ' Open health overview'}>
    <span class="say">${say}</span>
    <span class="nums" style="grid-template-columns:repeat(5,minmax(0,1fr))">
      ${cell(hrv?.value, 'HRV', hrv?.avg7 != null ? `avg ${Math.round(hrv.avg7)}` : '', cls(hrv))}
      ${cell(rhr?.value, 'Rest HR', rhr?.avg7 != null ? `avg ${Math.round(rhr.avg7)}` : '', cls(rhr))}
      ${cell(sleep ? sleep.value + 'h' : null, 'Sleep', sleep?.avg7 != null ? `avg ${sleep.avg7}` : '', cls(sleep))}
      ${cell(form ? String(form.value).replace('-', '−') : null, 'Form', form ? `fit ${Math.round(form.fitness)}` : '')}
      ${cell(weight?.value, 'Weight', wk == null ? '' : `${wk > 0 ? '+' : wk < 0 ? '−' : ''}${Math.abs(wk)}/wk`, weight?.trend === 'down' ? 'good' : weight?.trend === 'up' ? 'bad' : '')}
    </span>
  </button>`;
}

function Training({ items, open }) {
  if (!items.length) return null;
  const withTss = items.map((r) => ({ r, tss: tssOf(r) }));
  const opt = ({ r, tss }, easy) => {
    const [name, dur] = splitTitle(r.title);
    return html`<button key=${r.id} class=${'opt' + (easy ? ' easy' : '')} onClick=${() => open({ kind: 'record', id: r.id })}>
      <span class="k">${easy ? 'Easier' : ''}${easy && tss != null ? ', ' : ''}${tss != null ? `TSS ${tss}` : ''}</span>
      <span class="n2">${name}</span>${dur ? html`<span class="d">${dur}</span>` : null}</button>`;
  };
  if (items.length === 2) {
    const easyId = withTss.every((x) => x.tss != null) ? withTss.reduce((a, b) => (b.tss < a.tss ? b : a)).r.id : null;
    return html`<section><h2 class="sec">Training<span class="n">pick one</span></h2>
      <div class="pick">${opt(withTss[0], withTss[0].r.id === easyId)}<span class="or">or</span>${opt(withTss[1], withTss[1].r.id === easyId)}</div></section>`;
  }
  return html`<section><h2 class="sec">Training</h2>
    <div class="single" style="display:flex;flex-direction:column;gap:8px">${withTss.map((x) => opt(x, false))}</div></section>`;
}

// ---------- quick capture ----------
const Recog = window.SpeechRecognition || window.webkitSpeechRecognition;

// ---------- Claude helpers (server side: supabase/functions/ai) ----------
async function aiCall(body) {
  const { data, error } = await sb.functions.invoke('ai', { body });
  if (error) {
    let m = error.message;
    try { const j = await error.context?.json?.(); if (j?.error) m = j.error; } catch { /* keep message */ }
    throw new Error(m);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}
const areaIdByName = (areas, name) => (name ? areas.find((a) => a.name.toLowerCase() === String(name).toLowerCase())?.id ?? null : null);
const orNull = (v) => (v == null || v === '' ? null : v);
function taskRow(t, areas, extra = {}) {
  const kind = t.kind || 'todo';
  return {
    title: t.title.trim(), kind, owner: t.owner || 'Josh', waiting_on: orNull(t.waiting_on),
    due_date: orNull(t.due_date), deadline: orNull(t.deadline), area_id: areaIdByName(areas, t.area),
    notes: orNull(t.notes), asked_on: kind === 'waiting_on_others' ? today() : null, ...extra,
  };
}
async function shrinkImage(file, max = 1600) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = url; });
    const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const d = c.toDataURL('image/jpeg', 0.82);
    return { data: d.split(',')[1], media_type: 'image/jpeg', preview: d };
  } finally { URL.revokeObjectURL(url); }
}
const KIND_LABEL = { todo: 'To do', waiting_on_me: 'Waiting on you', waiting_on_others: 'Waiting on them' };
const dueText = (t) => {
  const bits = [];
  if (t.due_date) bits.push(fmt(t.due_date, { weekday: 'short', day: 'numeric', month: 'short' }));
  const tm = /At (\d{1,2}:\d{2})/.exec(t.notes || '');
  if (tm) bits.push(tm[1]);
  return bits.join(', ');
};

function TaskChips({ t, areas }) {
  const aid = areaIdByName(areas, t.area);
  return html`<div class="chips" style="margin:8px 0 0">
    ${t.kind && t.kind !== 'todo' ? html`<span class="chip">${KIND_LABEL[t.kind]}${t.waiting_on ? `: ${t.waiting_on}` : ''}</span>` : null}
    ${t.due_date ? html`<span class="chip">${t.kind === 'waiting_on_others' ? 'Expect by ' : 'Due '}${dueText(t)}</span>` : html`<span class="chip">Anytime</span>`}
    ${t.deadline ? html`<span class="chip late">Deadline ${dayMonth(t.deadline)}</span>` : null}
    ${t.owner === 'Miriam' ? html`<span class="chip">Miriam's</span>` : null}
    ${aid ? html`<span class="chip" style="display:inline-flex;align-items:center;gap:6px"><span class="dot" style=${'background:' + areaColor(areas, aid)}></span>${t.area}</span>` : null}
  </div>`;
}

function LetterSheet({ files, data, onClose, onSaved }) {
  const [state, setState] = useState({ phase: 'reading' });
  const [title, setTitle] = useState('');
  const [keep, setKeep] = useState([]);
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const imgs = await Promise.all(files.map((f) => shrinkImage(f)));
        if (!live) return;
        setState({ phase: 'reading', previews: imgs.map((i) => i.preview) });
        const out = await aiCall({ mode: 'letter', images: imgs.map(({ data: d, media_type }) => ({ data: d, media_type })) });
        if (!live) return;
        setTitle(out.record.title); setKeep(out.tasks.map(() => true));
        setState({ phase: 'review', previews: imgs.map((i) => i.preview), ...out });
      } catch (e) { if (live) setState({ phase: 'error', error: e.message }); }
    })();
    return () => { live = false; };
  }, []);
  const save = async () => {
    const r = state.record;
    setState((s) => ({ ...s, phase: 'saving' }));
    const amount = parseFloat(String(r.amount).replace(/[^0-9.]/g, ''));
    const { data: rec, error } = await sb.from('records').insert({
      title: title.trim() || r.title, type: r.type || 'document', occurred_on: orNull(r.occurred_on) || today(),
      area_id: areaIdByName(data.areas, r.area), summary: r.summary,
      details: [r.from ? `From: ${r.from}` : '', r.language && !/english/i.test(r.language) ? `Original language: ${r.language}` : '', r.details].filter(Boolean).join('\n\n'),
      reference: orNull(r.reference), amount: Number.isFinite(amount) ? amount : null, currency: Number.isFinite(amount) ? (r.currency || 'CHF') : null,
      expires_on: orNull(r.expires_on), people: r.from ? [r.from] : null, seen_at: new Date().toISOString(),
    }).select('id').single();
    if (error) { setState((s) => ({ ...s, phase: 'review', saveError: error.message })); return; }
    const rows = state.tasks.filter((_, i) => keep[i]).map((t) => taskRow(t, data.areas, { source_record_id: rec.id }));
    if (rows.length) await sb.from('tasks').insert(rows);
    onSaved(rec.id, rows.length);
  };
  const r = state.record;
  return html`<div class="overlay sheet" role="dialog" aria-label="File a letter">
    <button class="back" onClick=${onClose}>‹ Cancel</button>
    ${state.previews ? html`<div class="thumbs">${state.previews.map((p, i) => html`<img key=${i} src=${p} alt=${'Page ' + (i + 1)} />`)}</div>` : null}
    ${state.phase === 'reading' ? html`<h2>Reading your letter…</h2><p class="muted">This takes about 10 to 20 seconds.</p>` : null}
    ${state.phase === 'error' ? html`<h2>Couldn't read that</h2><p class="err">${state.error}</p><p class="muted">Try a straighter, brighter photo, or one page at a time.</p>` : null}
    ${r ? html`
      <div class="kicker">${[r.from, r.occurred_on ? longDate(r.occurred_on) : null, r.language && !/english/i.test(r.language) ? `in ${r.language}` : null].filter(Boolean).join(', ')}</div>
      <input class="titlein" aria-label="Title" value=${title} onInput=${(e) => setTitle(e.target.value)} />
      <div class="chips">
        ${areaIdByName(data.areas, r.area) ? html`<span class="chip" style="display:inline-flex;align-items:center;gap:6px"><span class="dot" style=${'background:' + areaColor(data.areas, areaIdByName(data.areas, r.area))}></span>${r.area}</span>` : html`<span class="chip">No area</span>`}
        ${r.reference ? html`<span class="chip">Ref ${r.reference}</span>` : null}
        ${r.amount ? html`<span class="chip">${r.currency || 'CHF'} ${r.amount}</span>` : null}
        ${r.expires_on ? html`<span class="chip">Expires ${longDate(r.expires_on)}</span>` : null}
      </div>
      <p class="prose" style="color:var(--text)">${r.summary}</p>
      <details class="more"><summary>Full English version</summary><p class="prose">${r.details}</p></details>
      ${state.tasks.length ? html`<h2 class="sec">Tasks from this</h2>
        <div class="rows">${state.tasks.map((t, i) => html`<label key=${i} class="row" style="cursor:pointer;align-items:flex-start">
          <input type="checkbox" class="cb" checked=${keep[i]} onChange=${(e) => setKeep(keep.map((k, j) => (j === i ? e.target.checked : k)))} />
          <span class="t"><span class="tt">${t.title}</span><${TaskChips} t=${t} areas=${data.areas} /></span></label>`)}</div>`
        : html`<p class="clear" style="margin-top:16px">Nothing in it needs doing.</p>`}
      ${state.saveError ? html`<p class="err">Couldn't save: ${state.saveError}</p>` : null}
      <div class="actions">
        <button class="btn primary" disabled=${state.phase === 'saving'} onClick=${save}>${state.phase === 'saving' ? 'Filing…' : keep.filter(Boolean).length ? `File it and add ${plural(keep.filter(Boolean).length, 'task')}` : 'File it'}</button>
        <button class="btn" onClick=${onClose}>Cancel</button>
      </div>` : null}
  </div>`;
}

function Capture({ act, data, open }) {
  const [text, setText] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(null); // 'think' | 'save'
  const [draft, setDraft] = useState(null);
  const [listening, setListening] = useState(false);
  const [letter, setLetter] = useState(null);
  const rec = useRef(null);
  const fileIn = useRef(null);
  const say = (m) => { setMsg(m); setTimeout(() => setMsg((x) => (x === m ? '' : x)), 5000); };
  const think = async (e) => {
    e?.preventDefault();
    const raw = text.trim();
    if (!raw || busy) return;
    setBusy('think');
    try {
      const { task } = await aiCall({ mode: 'capture', text: raw });
      setDraft({ ...task, title: task.title || raw, raw });
    } catch (err) {
      setDraft({ title: raw, kind: 'todo', owner: 'Josh', raw });
      say(`Claude didn't answer (${err.message}), so it's as typed.`);
    }
    setBusy(null);
  };
  const save = async () => {
    setBusy('save');
    const { error } = await act.addTask(taskRow(draft, data.areas));
    setBusy(null);
    if (error) { say(`Couldn't add it: ${error.message}`); return; }
    say(`Added "${draft.title}".`);
    setDraft(null); setText('');
  };
  const dictate = () => {
    if (listening) { rec.current?.stop(); return; }
    const r = new Recog();
    r.lang = 'en-GB'; r.interimResults = true; r.continuous = false;
    r.onresult = (ev) => setText([...ev.results].map((x) => x[0].transcript).join(''));
    r.onend = () => setListening(false);
    r.onerror = () => setListening(false);
    rec.current = r; setListening(true); r.start();
  };
  return html`
    ${draft ? html`<div class="draft">
      <input class="titlein" aria-label="Task title" value=${draft.title} onInput=${(e) => setDraft({ ...draft, title: e.target.value })} />
      <${TaskChips} t=${draft} areas=${data.areas} />
      ${draft.notes && !/^At \d{1,2}:\d{2}$/.test(draft.notes) ? html`<p class="muted" style="font-size:13px;margin:8px 0 0">${draft.notes}</p>` : null}
      <div class="actions" style="margin-top:12px">
        <button class="btn primary" disabled=${busy === 'save'} onClick=${save}>${busy === 'save' ? 'Adding…' : 'Add'}</button>
        <button class="btn" onClick=${() => setDraft(null)}>Change</button>
        <button class="linkbtn" style="font-size:13px;margin-left:auto" onClick=${() => setDraft({ title: draft.raw, kind: 'todo', owner: 'Josh', raw: draft.raw })}>Use exactly as typed</button>
      </div>
    </div>` : null}
    <form class="capture" onSubmit=${think} style=${draft ? 'display:none' : null}>
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" style="color:var(--muted);flex:none"><path d="M12 5v14M5 12h14"></path></svg>
      <input aria-label="Add a task" placeholder=${busy === 'think' ? 'Reading…' : 'Add a task, e.g. pay Brack by Tuesday'} value=${text} disabled=${busy === 'think'} onInput=${(e) => setText(e.target.value)} enterkeyhint="go" />
      ${text.trim()
        ? html`<button class="go" type="submit" aria-label="Add" disabled=${!!busy}>${busy === 'think' ? html`<span class="dots" aria-hidden="true">···</span>` : html`<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13M13 6l6 6-6 6"></path></svg>`}</button>`
        : html`
          <button class="mic" type="button" aria-label="Photograph a letter" onClick=${() => fileIn.current?.click()}><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l2-3h6l2 3h3v11H4z"></path><circle cx="12" cy="13" r="3.5"></circle></svg></button>
          ${Recog ? html`<button class=${'mic' + (listening ? ' on' : '')} type="button" aria-label=${listening ? 'Stop dictating' : 'Dictate'} onClick=${dictate}><svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="12" rx="3"></rect><path d="M5 11a7 7 0 0 0 14 0M12 18v3"></path></svg></button>` : null}`}
      <input ref=${fileIn} type="file" accept="image/*" multiple hidden onChange=${(e) => { const f = [...e.target.files]; e.target.value = ''; if (f.length) setLetter(f); }} />
    </form>
    ${msg ? html`<div class="toast" role="status">${msg}</div>` : null}
    ${letter ? html`<${LetterSheet} files=${letter} data=${data} onClose=${() => setLetter(null)}
      onSaved=${(id, n) => { setLetter(null); act.reload(); say(n ? `Filed, with ${plural(n, 'task')}.` : 'Filed.'); open?.({ kind: 'record', id }); }} />` : null}`;
}

// ---------- Today list ----------
function TodayList({ data, stats, selected, open, act, wide, showGear, showCapture, onReload }) {
  const t = data.date;
  const areaName = (id) => data.areas.find((a) => a.id === id)?.name ?? '';
  const color = (id) => areaColor(data.areas, id);
  const tasks = data.tasks;
  const todos = tasks.filter((x) => x.kind === 'todo');
  const isLate = (x) => !!x.due_date && x.due_date < t;
  const nearDeadline = (x) => !!x.deadline && x.deadline <= addDays(t, 3);
  const urgent = (x) => isLate(x) || nearDeadline(x);
  const late = tasks.filter(urgent).sort(byDue);
  const doNow = todos.filter((x) => x.due_date === t && !urgent(x));
  const doNext = todos.filter((x) => x.due_date && x.due_date > t && x.due_date <= addDays(t, 7) && !urgent(x)).sort(byDue);
  const anytime = todos.filter((x) => !x.due_date && !urgent(x));
  const later = todos.filter((x) => x.due_date && x.due_date > addDays(t, 7) && !urgent(x)).length;
  const onMe = tasks.filter((x) => x.kind === 'waiting_on_me' && !urgent(x)).sort(byDue);
  const onOthers = tasks.filter((x) => x.kind === 'waiting_on_others' && !urgent(x)).sort(byDue);
  const isSel = (k, id) => selected?.kind === k && selected?.id === id;
  const tRow = (x) => (x.kind === 'waiting_on_others'
    ? html`<${WaitRow} key=${x.id} task=${x} sel=${isSel('task', x.id)} onOpen=${() => open({ kind: 'task', id: x.id })} />`
    : html`<${TaskRow} key=${x.id} task=${x} sel=${isSel('task', x.id)} areaName=${areaName(x.area_id)} color=${color(x.area_id)}
        onOpen=${() => open({ kind: 'task', id: x.id })} onTick=${x.kind !== 'waiting_on_others' ? () => act.done(x) : null} />`);
  const training = data.dated.filter((r) => r.type === 'training');
  const know = [
    ...data.dated.filter((r) => r.type !== 'training').map((r) => html`<${RecRow} key=${r.id} rec=${r} sel=${isSel('record', r.id)} meta=${TYPE[r.type]} onOpen=${() => open({ kind: 'record', id: r.id })} />`),
    ...data.expiring.filter((r) => r.expires_on === t).map((r) => html`<${RecRow} key=${'x' + r.id} rec=${r} sel=${isSel('record', r.id)} meta="expires today" onTick=${() => act.handled(r)} onOpen=${() => open({ kind: 'record', id: r.id })} />`),
  ];
  const renewing = data.expiring.filter((r) => r.expires_on > t);
  const clear = [
    !late.length && !doNow.length ? 'nothing due today' : null,
    !data.unseen.length ? 'nothing new since you last looked' : null,
    !onMe.length ? 'nobody\'s waiting on you' : null,
  ].filter(Boolean);
  const clearLine = clear.length ? clear.join(', ').replace(/^./, (c) => c.toUpperCase()) + '.' : null;
  const dateLabel = new Date().toLocaleDateString('en-GB', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
  const [spin, setSpin] = useState(false);
  return html`<div>
    <div class="head">
      <div><div class="date">${dateLabel}</div><h1 style="margin-bottom:0">Today</h1></div>
      <div class="headbtns">
        <a class="pill" href=${claudeUrl(MAIL_PROMPT)} target="_blank" rel="noopener" aria-label="Check mail now"><${Icon} d=${MAIL} size=${16} /><span class="lbl">Check mail</span></a>
        <button class=${'iconbtn' + (spin ? ' spin' : '')} aria-label="Reload" title="Reload" onClick=${async () => { setSpin(true); try { await onReload?.(); } finally { setSpin(false); } }}><${Icon} d=${REFRESH} /></button>
        ${showGear ? html`<button class="iconbtn" aria-label="Settings" onClick=${() => open({ kind: 'settings' })}><${Icon} d=${GEAR} /></button>` : null}
      </div>
    </div>
    ${showCapture ? html`<${Capture} act=${act} data=${data} open=${open} />` : null}
    ${clearLine ? html`<p class="clear" style="margin-top:12px">${clearLine}</p>` : null}
    ${late.length ? html`<${Section} title="Late" n=${late.length}>${late.map(tRow)}</${Section}>` : null}
    <${Verdict} stats=${stats} training=${training.length > 0} onOpen=${() => open({ kind: 'home' })} />
    <${Training} items=${training} open=${open} />
    ${know.length ? html`<${Section} title="Know right now">${know}</${Section}>` : null}
    ${doNow.length ? html`<${Section} title="Do now" n=${doNow.length}>${doNow.map(tRow)}</${Section}>` : null}
    ${doNext.length || anytime.length ? html`<${Section} title="Do next" n=${[doNext.length ? `${doNext.length} this week` : '', anytime.length ? `${anytime.length} anytime` : '', later ? `${later} later` : ''].filter(Boolean).join(', ')}>
      ${[...doNext.map(tRow), ...anytime.map(tRow)]}</${Section}>` : later ? html`<p class="clear" style="margin-top:20px">Nothing else this week, ${later} later.</p>` : null}
    ${onMe.length ? html`<${Section} title="Waiting on you" n=${onMe.length}>${onMe.map(tRow)}</${Section}>` : null}
    ${data.unseen.length ? html`<${Section} title="Happened" n=${data.unseen.length} right=${html`<button class="btn small" style="margin-bottom:2px" onClick=${() => act.seenAll()}>Clear</button>`}>
      ${data.unseen.map((r) => html`<${RecRow} key=${r.id} rec=${r} sel=${isSel('record', r.id)} areaName=${areaName(r.area_id)} color=${color(r.area_id)} onOpen=${() => open({ kind: 'record', id: r.id })} />`)}
    </${Section}>` : null}
    ${onOthers.length ? html`<${Section} title="Waiting on others" n=${`${onOthers.length}${late.some((x) => x.kind === 'waiting_on_others') ? '' : ', none late'}`}>${onOthers.map(tRow)}</${Section}>` : null}
    ${renewing.length ? html`<${Section} title="Renewing soon">
      ${renewing.map((r) => html`<${RecRow} key=${'r' + r.id} rec=${r} sel=${isSel('record', r.id)} onTick=${() => act.handled(r)} areaName=${r.amount != null ? money(r.amount, r.currency) : null}
        meta=${html`<b>${dayMonth(r.expires_on)}</b>in ${plural(diffDays(t, r.expires_on), 'day')}`} onOpen=${() => open({ kind: 'record', id: r.id })} />`)}
    </${Section}>` : null}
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
          <span class="t" style="display:flex;align-items:center;gap:10px"><span class="dot" style=${'background:' + areaColor(data.areas, a.id)}></span><span class="tt">${a.name}</span></span><span class="m">${n ? `${n} open` : ''}</span></div>`;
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
    <${Section} title="Open" n=${tasks.length || ''}>
      ${tasks.length ? tasks.map((x) => x.kind === 'waiting_on_others'
        ? html`<${WaitRow} key=${x.id} task=${x} sel=${isSel('task', x.id)} onOpen=${() => open({ kind: 'task', id: x.id })} />`
        : html`<${TaskRow} key=${x.id} task=${x} sel=${isSel('task', x.id)} showArea=${false} onOpen=${() => open({ kind: 'task', id: x.id })} onTick=${x.kind === 'todo' ? () => act.done(x) : null} />`)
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
  const [ans, setAns] = useState(null); // { q, loading, answer, recs, tasks, error }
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
  const askNow = async () => {
    const question = q.trim();
    if (question.length < 3) return;
    setAns({ q: question, loading: true });
    try {
      const out = await aiCall({ mode: 'ask', question });
      const [r, t] = await Promise.all([
        out.record_ids?.length ? sb.from('records').select('id,title,type,occurred_on,area_id').in('id', out.record_ids) : { data: [] },
        out.task_ids?.length ? sb.from('tasks').select('*').in('id', out.task_ids) : { data: [] },
      ]);
      setAns({ q: question, answer: out.answer, recs: r.data ?? [], tasks: t.data ?? [] });
    } catch (e) { setAns({ q: question, error: e.message }); }
  };
  const canAsk = q.trim().length >= 3;
  return html`<div>
    ${hideBox ? html`<h1>Search</h1>` : html`<h1>Search</h1>
      <form onSubmit=${(e) => { e.preventDefault(); askNow(); }}>
        <label class="search"><${Icon} d=${SEARCH} /><input ref=${inp} type="search" aria-label="Search or ask" placeholder="Search, or ask: when did I buy the iPhone Duo?" value=${q} onInput=${(e) => setQ(e.target.value)} enterkeyhint="search" /></label>
      </form>`}
    ${canAsk && !(ans && ans.q === q.trim()) ? html`<button class="btn small" style="margin-top:10px" onClick=${askNow}>Ask Claude: “${q.trim().length > 40 ? q.trim().slice(0, 40) + '…' : q.trim()}”</button>` : null}
    ${ans ? html`<div class="answer" role="status">
      ${ans.loading ? html`<span class="muted">Looking through your records…</span>`
        : ans.error ? html`<span class="err">Couldn't ask Claude: ${ans.error}</span>`
          : html`<p style="margin:0">${ans.answer}</p>
            ${ans.recs.length || ans.tasks.length ? html`<div class="rows" style="margin-top:6px">
              ${ans.recs.map((r) => html`<${RecRow} key=${r.id} rec=${r} areaName=${areaName(r.area_id)} color=${areaColor(data.areas, r.area_id)} sel=${isSel('record', r.id)} onOpen=${() => open({ kind: 'record', id: r.id })} />`)}
              ${ans.tasks.map((x) => html`<${TaskRow} key=${x.id} task=${x} areaName=${areaName(x.area_id)} color=${areaColor(data.areas, x.area_id)} sel=${isSel('task', x.id)} onOpen=${() => open({ kind: 'task', id: x.id })} />`)}
            </div>` : null}`}
    </div>` : null}
    ${res == null && !ans ? html`<p class="muted" style="font-size:14px">Type to search every record and task. Press Search on the keyboard (or Ask Claude) to get an answer instead, e.g. “what did the Hallenbad pass cost?”</p>` : null}
    ${res && res.tasks.length ? html`<${Section} title="Tasks">${res.tasks.map((x) => html`<${TaskRow} key=${x.id} task=${x} areaName=${areaName(x.area_id)} color=${areaColor(data.areas, x.area_id)} sel=${isSel('task', x.id)} onOpen=${() => open({ kind: 'task', id: x.id })} />`)}</${Section}>` : null}
    ${res ? html`<${Section} title="Records" n=${res.records.length}>
      ${res.records.length ? res.records.map((r) => html`<${RecRow} key=${r.id} rec=${r} areaName=${areaName(r.area_id)} color=${areaColor(data.areas, r.area_id)} sel=${isSel('record', r.id)} onOpen=${() => open({ kind: 'record', id: r.id })} />`)
        : html`<div class="empty">No matching words. Try Ask Claude, another word, or German.</div>`}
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
      ${task.deadline ? html`<span class="chip late">Deadline ${longDate(task.deadline)}</span>` : null}
      ${task.kind === 'waiting_on_others' && (task.asked_on || task.created_at) ? html`<span class="chip">Asked ${longDate(task.asked_on || task.created_at.slice(0, 10))}</span>` : null}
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
               <button class="btn" onClick=${() => act.push(task, 7)}>Push back a week</button>
               ${task.kind === 'waiting_on_others' ? html`<a class="btn" href=${chaserUrl(task)} target="_blank" rel="noopener">Draft a chaser</a>` : null}`}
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
      sb.from('records').select('id,title,type,occurred_on,expires_on,area_id,renewal_handled_for')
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
    ...recs.filter((r) => r.expires_on === d && r.renewal_handled_for !== r.expires_on).map((r) => ({ key: 'e' + r.id, label: r.title, tag: 'Renews', go: () => open({ kind: 'record', id: r.id }) })),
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
  const { w: width, h: height } = useSize();
  const layout = width >= 1100 ? 'three' : width >= 700 ? 'two' : 'one';
  const rail = layout === 'two' && width > height; // unfolded Duo in landscape: thumb-side nav on the right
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
  const [toast, setToast] = useState(null); // { text, undo }
  const toastTimer = useRef(null);
  const showToast = (t) => { clearTimeout(toastTimer.current); setToast(t); toastTimer.current = setTimeout(() => setToast(null), 6000); };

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
    addTask: async (row) => { const r = await sb.from('tasks').insert(row); if (!r.error) reload(); return r; },
    done: async (t) => {
      await sb.from('tasks').update({ done_at: new Date().toISOString() }).eq('id', t.id); reload();
      showToast({ text: `Done: ${t.title}`, undo: async () => { await sb.from('tasks').update({ done_at: null }).eq('id', t.id); reload(); } });
    },
    handled: async (r) => {
      await sb.from('records').update({ renewal_handled_for: r.expires_on }).eq('id', r.id); reload();
      showToast({ text: `Handled until the next renewal: ${r.title}`, undo: async () => { await sb.from('records').update({ renewal_handled_for: null }).eq('id', r.id); reload(); } });
    },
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
    return html`<${TodayList} ...${common} stats=${stats} wide=${layout === 'three'} showGear=${layout === 'two' && !rail} showCapture=${layout !== 'one'} onReload=${() => reload(true)} />`;
  };
  const toastEl = toast ? html`<div class="undo" role="status"><span>${toast.text}</span>
    <button onClick=${async () => { const u = toast.undo; setToast(null); await u?.(); }}>Undo</button></div>` : null;
  const banner = err ? html`<div class="card empty err" style="margin-bottom:10px">Offline or error: showing last saved view. ${err}</div>` : null;

  if (layout === 'one') {
    return html`<div class="shell">
      <div class="list">${banner}${listContent()}</div>
      <div class="bottom">
      ${tab === 'today' ? html`<${Capture} act=${act} data=${data} open=${open} />` : null}
      <nav class="tabs" aria-label="Sections">
        ${[['today', 'Today'], ['areas', 'Areas'], ['search', 'Search']].map(([k, l]) => html`<button class=${tab === k ? 'on' : ''} aria-current=${tab === k ? 'page' : null}
          onClick=${() => { if (k === tab && k === 'areas') setAreaId(null); setTab(k); setSel(null); }}>${l}</button>`)}
        <button class=${sel?.kind === 'settings' ? 'on' : ''} onClick=${() => open({ kind: 'settings' })}>Settings</button>
      </nav>
      </div>
      ${sel ? html`<div class="overlay"><button class="back" onClick=${() => setSel(null)}>‹ Back</button><${Detail} sel=${sel} ...${detailProps} /></div>` : null}
      ${toastEl}
    </div>`;
  }

  if (layout === 'two' && rail) {
    const go = (k) => { if (k === tab && k === 'areas') setAreaId(null); setTab(k); };
    return html`<div class="shell rail-on"><div class="railwrap"><div class="cols wide">
      <div class="list">${banner}${listContent()}</div>
      <div class="detail"><${Detail} sel=${sel} ...${detailProps} /></div>
    </div>
    <nav class="rail" aria-label="Sections">
      ${[['today', 'Today', RAIL_ICONS.today], ['areas', 'Areas', RAIL_ICONS.areas], ['search', 'Search', SEARCH]].map(([k, l, ic]) => html`<button key=${k}
        class=${tab === k ? 'on' : ''} aria-current=${tab === k ? 'page' : null} onClick=${() => go(k)}><${Icon} d=${ic} size=${22} />${l}</button>`)}
      <button class=${!sel || sel.kind === 'home' ? 'on' : ''} aria-label="Overview: this week and health" onClick=${() => open({ kind: 'home' })}><${Icon} d=${RAIL_ICONS.overview} size=${22} />Overview</button>
      <button class=${sel?.kind === 'settings' ? 'on' : ''} onClick=${() => open({ kind: 'settings' })}><${Icon} d=${GEAR} size=${22} />Settings</button>
    </nav></div>${toastEl}</div>`;
  }

  if (layout === 'two') {
    return html`<div class="shell"><div class="cols wide">
      <div class="list">
        <div class="seg" role="group" aria-label="Sections" style="margin-bottom:12px">
          ${[['today', 'Today'], ['areas', 'Areas'], ['search', 'Search']].map(([k, l]) => html`<button class=${tab === k ? 'on' : ''} aria-pressed=${tab === k}
            onClick=${() => { if (k === tab && k === 'areas') setAreaId(null); setTab(k); }}>${l}</button>`)}
        </div>
        <button class="btn small" style="margin:0 0 12px 8px" onClick=${() => open({ kind: 'home' })}>Overview</button>
        ${banner}${listContent()}
      </div>
      <div class="detail"><${Detail} sel=${sel} ...${detailProps} /></div>
    </div>${toastEl}</div>`;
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
            <span><span class="dot" style=${'background:' + areaColor(data.areas, a.id)}></span>${a.name}</span><span class="c">${n || ''}</span></button>`;
        })}
        <div style="margin-top:auto;padding-top:14px;display:flex;flex-direction:column;gap:8px">
          <button class=${'nav' + (sel?.kind === 'home' ? ' on' : '')} onClick=${() => open({ kind: 'home' })}><span>Overview</span></button>
          <button class=${'nav' + (sel?.kind === 'settings' ? ' on' : '')} onClick=${() => open({ kind: 'settings' })}><span>Settings</span></button>
        </div>
      </nav>
      <div class="list">${banner}${listContent()}</div>
      <div class="detail"><${Detail} sel=${sel} ...${detailProps} /></div>
    </div>
    ${toastEl}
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
