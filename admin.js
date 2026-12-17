// admin.js - founder admin console. Talks only to Supabase Auth (GoTrue REST) and the `admin` edge function.
// No third-party scripts. All server data is rendered with textContent / DOM building, never innerHTML.
//
// Supabase Auth (GoTrue) REST endpoints used, all on SUPABASE_URL with header `apikey: <publishable key>`:
//   POST   /auth/v1/token?grant_type=password        {email, password}                      -> session (aal1)
//   POST   /auth/v1/token?grant_type=refresh_token   {refresh_token}                        -> new session (keeps aal)
//   POST   /auth/v1/logout?scope=local               (Bearer access token)                  -> 204, ends this session only
//   GET    /auth/v1/user                             (Bearer)                               -> user incl. factors[]
//   POST   /auth/v1/factors                          {factor_type:'totp', friendly_name, issuer}
//                                                                                           -> {id, totp:{qr_code (SVG data URI), secret, uri}}
//   DELETE /auth/v1/factors/{id}                     (Bearer)                               -> removes a half-finished (unverified) factor
//   POST   /auth/v1/factors/{id}/challenge           {}                                     -> {id: challenge_id, expires_at}
//   POST   /auth/v1/factors/{id}/verify              {challenge_id, code}                   -> new session at aal2
// Admin function: POST /functions/v1/admin (Bearer access token, aal2 required by the server).
// Actions: metrics, growth, list_users, get_user, grant, revoke, grant_bulk, suspend, unsuspend, sign_out_everywhere,
// send_password_reset, delete_user, list_payments, list_audit, list_payment_issues, resolve_payment_issue (contract: docs/archive/ADMIN_V2_PLAN.md),
// team_scorecard, get_remote_config, set_remote_config (migration 0035), funnel (migration 0060), activity, error_groups, linkedin_health, get_settings,
// set_setting (0062, key release 0064), user_timeline, user_notes, add_note, delete_note, set_tags, revenue, payment_trace (0063),
// set_feedback_link, feedback_links, schedule_delete, cancel_delete, pending_deletions, note_session, admin_sessions, list_data_requests,
// add_data_request, update_data_request, export_user, policy_versions, add_policy_version, user_consent (0064),
// me_role, list_admins, set_role, digest_preview, reply_feedback, feedback_replies, list_coupons, create_coupon, set_coupon_active (0065).
(function () {
  'use strict';

  var L = window.BPAdminLib;
  var SUPABASE_URL = 'https://uhgtlyxarozzdgdizoaz.supabase.co';
  var ANON_KEY = 'sb_publishable_pV2FThlwZ8OnVXEQqVXDJg_9mDrC2q4'; // public by design
  var STORE_KEY = 'bp_admin_session';
  var SVG_NS = 'http://www.w3.org/2000/svg';

  var $ = function (id) { return document.getElementById(id); };

  // Role of the signed-in admin (batch 4): 'owner' (also the default) or 'support'. The server enforces it; the console only hides what a support admin cannot use.
  var role = 'owner';
  var features = { replies_on: null, coupons_on: null }; // from me_role: null = not known (an older server)
  function isOwner() { return role === 'owner'; }

  // ---------- DOM helpers ----------
  function el(tag, props, kids) {
    var n = document.createElement(tag);
    if (props) Object.keys(props).forEach(function (k) {
      if (k === 'text') n.textContent = props[k];
      else if (k === 'class') n.className = props[k];
      else if (k === 'onclick') n.addEventListener('click', props[k]);
      else n.setAttribute(k, props[k]);
    });
    (kids || []).forEach(function (c) { if (c != null) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function svg(tag, attrs, kids) {
    var n = document.createElementNS(SVG_NS, tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'text') n.textContent = attrs[k];
      else n.setAttribute(k === 'cls' ? 'class' : k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c != null) n.appendChild(c); });
    return n;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function td(content, cls) {
    var c = el('td', cls ? { 'class': cls } : null);
    if (content && content.nodeType) c.appendChild(content); else c.textContent = content == null ? '' : String(content);
    return c;
  }
  function badge(tier) {
    var t = tier === 'solo' || tier === 'pro' || tier === 'basic' ? tier : 'free';
    return el('span', { 'class': 'adm-badge adm-badge-' + t, text: L.tierLabel(t) });
  }
  function planCell(plan, until, extra) {
    var box = el('span');
    box.appendChild(badge(plan));
    if (plan && plan !== 'free' && until) box.appendChild(document.createTextNode(' until ' + L.formatDate(until)));
    if (extra) box.appendChild(document.createTextNode(' ' + extra));
    return box;
  }
  function statusBadge(u) {
    var s = L.userStatus(u);
    return el('span', { 'class': 'adm-badge ' + (s === 'active' ? 'adm-badge-active' : s === 'suspended' ? 'adm-badge-bad' : 'adm-badge-off'), text: s.charAt(0).toUpperCase() + s.slice(1) });
  }
  function simpleTable(headers, rows) {
    var t = el('table', { 'class': 'adm-table' });
    t.appendChild(el('thead', null, [el('tr', null, headers.map(function (h) { return el('th', { scope: 'col', text: h }); }))]));
    var tb = el('tbody');
    rows.forEach(function (r) { tb.appendChild(el('tr', null, r.map(function (c) { return td(c); }))); });
    t.appendChild(tb);
    return t;
  }
  function debounce(fn, ms) {
    var t = null;
    return function () { var a = arguments; clearTimeout(t); t = setTimeout(function () { fn.apply(null, a); }, ms); };
  }

  // ---------- status banner ----------
  function setStatus(msg, kind) {
    var s = $('status');
    if (!msg) { s.hidden = true; s.textContent = ''; return; }
    s.textContent = msg;
    s.className = 'adm-status' + (kind === 'ok' ? ' adm-ok' : kind === 'err' ? ' adm-err' : '');
    s.setAttribute('role', kind === 'err' ? 'alert' : 'status');
    s.hidden = false;
  }
  function setPanelStatus(msg, kind) {
    var s = $('panel-status');
    if (!msg) { s.hidden = true; s.textContent = ''; return; }
    s.textContent = msg;
    s.className = 'adm-status' + (kind === 'ok' ? ' adm-ok' : kind === 'err' ? ' adm-err' : '');
    s.setAttribute('role', kind === 'err' ? 'alert' : 'status');
    s.hidden = false;
  }
  function setErr(id, msg) { var e = $(id); e.textContent = msg || ''; e.hidden = !msg; }

  // ---------- session (sessionStorage only: gone when the tab closes) ----------
  var memSession = null;
  function loadSession() {
    try {
      var raw = sessionStorage.getItem(STORE_KEY);
      if (raw) { var s = JSON.parse(raw); if (s && s.access_token && s.refresh_token) return s; }
    } catch (e) { /* fall through to memory copy */ }
    return memSession;
  }
  function saveSession(s) {
    memSession = s;
    try { sessionStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch (e) { /* memory copy still works */ }
  }
  function clearSession() {
    memSession = null;
    try { sessionStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
  }

  // ---------- HTTP ----------
  async function http(url, opts) {
    var res;
    try { res = await fetch(url, opts); } catch (e) { return { status: 0, body: null }; }
    var body = null;
    try { body = await res.json(); } catch (e) { body = null; }
    return { status: res.status, body: body };
  }
  function authCall(path, method, token, payload) {
    var headers = { apikey: ANON_KEY, 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    return http(SUPABASE_URL + path, { method: method, headers: headers, body: payload === undefined ? undefined : JSON.stringify(payload), cache: 'no-store', referrerPolicy: 'no-referrer' });
  }

  // One refresh at a time: refresh tokens rotate, so two parallel refreshes would invalidate each other.
  var refreshing = null;
  function refreshSession() {
    if (refreshing) return refreshing;
    var cur = loadSession();
    if (!cur) return Promise.resolve(null);
    refreshing = authCall('/auth/v1/token?grant_type=refresh_token', 'POST', null, { refresh_token: cur.refresh_token })
      .then(function (r) {
        var s = r.status === 200 ? L.normaliseSession(r.body) : null;
        if (s) { s.email = s.email || cur.email; saveSession(s); return s; }
        if (r.status === 0) return cur; // offline: keep what we have, the next call will tell the user
        return null;
      })
      .then(function (s) { refreshing = null; return s; }, function () { refreshing = null; return null; });
    return refreshing;
  }
  /** A usable access token, refreshing first when it is about to expire. null = signed out. */
  async function freshToken() {
    var s = loadSession();
    if (!s) return null;
    if (L.needsRefresh(s)) {
      s = await refreshSession();
      if (!s) { toSignin('Your session expired. Please sign in again.'); return null; }
    }
    return s.access_token;
  }

  var ADMIN_URL = SUPABASE_URL + '/functions/v1/admin';
  async function callAdmin(payload) {
    for (var attempt = 0; attempt < 2; attempt++) {
      var token = await freshToken();
      if (!token) return { status: -1, body: null };
      var r = await http(ADMIN_URL, {
        method: 'POST', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json', apikey: ANON_KEY, Authorization: 'Bearer ' + token },
        body: JSON.stringify(payload)
      });
      if (r.status === 401 && attempt === 0) { // token rejected: force one refresh and retry
        var cur = loadSession();
        if (cur) { cur.expires_at = 0; saveSession(cur); }
        continue;
      }
      return r;
    }
    return { status: 401, body: null };
  }

  // ---------- views ----------
  var VIEWS = ['view-signin', 'view-mfa', 'view-console'];
  function showView(id) {
    VIEWS.forEach(function (v) { $(v).hidden = v !== id; });
    if (id !== 'view-console') closePanel();
    var s = loadSession();
    $('who').hidden = !s || id === 'view-signin';
    $('who-email').textContent = (s && s.email) || '';
  }
  function toSignin(msg) {
    clearSession();
    resetConsole();
    $('in-password').value = '';
    showView('view-signin');
    setStatus(msg || '', msg ? 'err' : '');
    $('in-email').focus();
  }
  function resetConsole() {
    Object.keys(tokens).forEach(function (k) { tokens[k]++; }); // drop in-flight responses
    closePanel();
    currentUser = null;
    sessionNoted = false;
    role = 'owner'; features = { replies_on: null, coupons_on: null }; document.body.removeAttribute('data-role');
    uState.offset = 0; uState.selected = {}; pState.offset = 0; aState.offset = 0;
    ['tbl-users', 'tbl-pay', 'tbl-audit'].forEach(function (id) { clear($(id).tBodies[0]); });
    ['kpis', 'chart-signups', 'chart-revenue', 'chart-plan', 'funnel', 'health', 'tbl-wrap-signups', 'tbl-wrap-revenue', 'chart-active', 'tbl-wrap-active', 'chart-li', 'set-account', 'sessions-table', 'policy-table', 'roles-table', 'coupons-table', 'digest-text'].forEach(function (id) { clear($(id)); });
  }

  // ---------- busy / double-submit guard ----------
  var busy = {};
  async function guarded(key, buttons, fn) {
    if (busy[key]) return;
    busy[key] = true;
    buttons.forEach(function (b) { if (b) b.disabled = true; });
    try { return await fn(); } finally {
      busy[key] = false;
      buttons.forEach(function (b) { if (b) b.disabled = false; });
    }
  }
  // latest-request-wins counters, one per view
  var tokens = { dash: 0, users: 0, pay: 0, audit: 0, panel: 0, settings: 0, feedback: 0, growth: 0, funnel: 0, teams: 0, remote: 0, revenue: 0, timeline: 0, notes: 0, trace: 0, release: 0, pending: 0, data: 0, sessions: 0, links: 0, policy: 0, roles: 0, coupons: 0 };
  function nextToken(k) { tokens[k]++; return tokens[k]; }

  // ---------- 1. sign in ----------
  $('form-signin').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var email = $('in-email').value.trim();
    var password = $('in-password').value;
    if (!email || !password) { setStatus('Enter your email and password.', 'err'); return; }
    guarded('signin', [$('btn-signin')], async function () {
      setStatus('Signing in...');
      var r = await authCall('/auth/v1/token?grant_type=password', 'POST', null, { email: email, password: password });
      $('in-password').value = '';
      var s = r.status === 200 ? L.normaliseSession(r.body) : null;
      if (!s) { setStatus(L.authErrorMessage(r.status, r.body), 'err'); return; }
      saveSession(s);
      setStatus('');
      await route();
    });
  });

  $('btn-signout').addEventListener('click', function () {
    guarded('signout', [$('btn-signout')], async function () {
      var s = loadSession();
      if (s) await authCall('/auth/v1/logout?scope=local', 'POST', s.access_token); // best effort
      toSignin('');
      setStatus('Signed out.', 'ok');
    });
  });

  // The authenticator-code step. On again (admin v2): matches the server default ADMIN_REQUIRE_MFA (on unless "false").
  var REQUIRE_MFA = true;

  // Decide where a signed-in session belongs: console, or the MFA step when it is required.
  async function route() {
    var s = loadSession();
    if (!s) { toSignin(''); return; }
    if (!REQUIRE_MFA || L.tokenAal(s.access_token) === 'aal2') { enterConsole(); return; }
    await startMfa();
  }

  // ---------- 2. MFA ----------
  var mfa = { factorId: null, mode: null };

  async function startMfa() {
    showView('view-mfa');
    $('mfa-enrol').hidden = true; $('mfa-verify-intro').hidden = true; $('btn-mfa').disabled = true;
    $('in-code').value = '';
    setStatus('Checking your two-step verification...');
    var token = await freshToken();
    if (!token) return;
    var u = await authCall('/auth/v1/user', 'GET', token);
    if (u.status === 401 || u.status === 403) { toSignin('Your session expired. Please sign in again.'); return; }
    if (u.status !== 200 || !u.body) { setStatus(L.authErrorMessage(u.status, u.body), 'err'); return; }
    var f = L.pickFactors(u.body);

    if (f.verified) {
      mfa = { factorId: f.verified.id, mode: 'verify' };
      $('mfa-verify-intro').hidden = false;
      $('btn-mfa').disabled = false;
      setStatus('');
      $('in-code').focus();
      return;
    }
    // Clear half-finished enrolments first (a leftover unverified factor blocks re-enrolling with the same name).
    for (var i = 0; i < f.unverified.length; i++) await authCall('/auth/v1/factors/' + encodeURIComponent(f.unverified[i].id), 'DELETE', token);
    var e = await authCall('/auth/v1/factors', 'POST', token, { factor_type: 'totp', friendly_name: 'BenchPilot admin', issuer: 'BenchPilot' });
    var totp = e.body && e.body.totp;
    if (e.status !== 200 || !e.body || !e.body.id || !totp) { setStatus(L.authErrorMessage(e.status, e.body), 'err'); return; }
    mfa = { factorId: e.body.id, mode: 'enrol' };
    // qr_code is an SVG data URI generated by Supabase; only accept an image data URI.
    var qr = $('mfa-qr');
    if (typeof totp.qr_code === 'string' && /^data:image\//.test(totp.qr_code)) { qr.src = totp.qr_code; qr.hidden = false; } else qr.hidden = true;
    $('mfa-secret').textContent = totp.secret || '';
    $('mfa-enrol').hidden = false;
    $('btn-mfa').disabled = false;
    setStatus('');
    $('in-code').focus();
  }

  $('form-mfa').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var v = L.validateTotpCode($('in-code').value);
    if (!v.ok) { setStatus(v.error, 'err'); return; }
    if (!mfa.factorId) return;
    guarded('mfa', [$('btn-mfa')], async function () {
      setStatus('Verifying...');
      var token = await freshToken();
      if (!token) return;
      var path = '/auth/v1/factors/' + encodeURIComponent(mfa.factorId);
      var ch = await authCall(path + '/challenge', 'POST', token, {});
      if (ch.status !== 200 || !ch.body || !ch.body.id) { setStatus(L.authErrorMessage(ch.status, ch.body), 'err'); return; }
      var vr = await authCall(path + '/verify', 'POST', token, { challenge_id: ch.body.id, code: v.code });
      $('in-code').value = '';
      var s = vr.status === 200 ? L.normaliseSession(vr.body) : null;
      if (!s) { setStatus(L.authErrorMessage(vr.status, vr.body), 'err'); return; }
      s.email = s.email || (loadSession() || {}).email;
      if (L.tokenAal(s.access_token) !== 'aal2') { setStatus('Verification did not complete. Try again.', 'err'); return; }
      saveSession(s);
      setStatus('');
      enterConsole();
    });
  });

  // ---------- 3. console shell + routing ----------
  var ROUTES = ['dashboard', 'growth', 'users', 'payments', 'revenue', 'teams', 'feedback', 'data', 'audit', 'remote', 'settings'];
  var currentUser = null; // {id, email} of the user shown in the panel

  var sessionNoted = false; // admin sign-in history (batch 3): one note per page load; the server keeps at most one row per 10 minutes
  function enterConsole() {
    showView('view-console');
    setStatus('');
    if (!sessionNoted) { sessionNoted = true; callAdmin(L.noteSessionBody()); } // best effort: the console works without it
    loadRole().then(showRoute); // the role first, so a support admin never sees owner-only pages
  }
  function currentRoute() {
    var h = (location.hash || '').replace(/^#/, '');
    return ROUTES.indexOf(h) >= 0 && L.routeAllowed(role, h) ? h : 'dashboard';
  }
  function showRoute() {
    if ($('view-console').hidden) return;
    var r = currentRoute();
    ROUTES.forEach(function (name) { $('page-' + name).hidden = name !== r; });
    Array.prototype.forEach.call(document.querySelectorAll('.adm-nav a'), function (a) {
      if (a.getAttribute('data-route') === r) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    closePanel();
    setStatus('');
    var h1 = $('page-' + r).querySelector('h1');
    if (h1) { h1.setAttribute('tabindex', '-1'); h1.focus({ preventScroll: true }); }
    if (r === 'dashboard') loadDashboard();
    else if (r === 'growth') loadGrowth();
    else if (r === 'users') { if (isOwner()) loadPending(); loadUsers(); }
    else if (r === 'payments') { loadIssues(); loadPayments(); }
    else if (r === 'revenue') loadRevenue();
    else if (r === 'feedback') loadFeedback();
    else if (r === 'data') loadDataRequests();
    else if (r === 'audit') loadAudit();
    else if (r === 'teams') loadTeams();
    else if (r === 'remote') loadRemote();
    else loadSettings();
  }
  window.addEventListener('hashchange', showRoute);

  /** Common handling for admin function failures. Returns true if the caller should stop. */
  function adminFailed(r, inline) {
    if (r.status === -1) return true; // already redirected to sign-in
    if (r.status === 200 && r.body) return false;
    if (r.status === 401) { toSignin('Your session expired. Please sign in again.'); return true; }
    var msg = L.adminErrorMessage(r.status, r.body);
    if (inline) setErr(inline, msg); else setStatus(msg, 'err');
    return true;
  }

  // ---------- dashboard ----------
  var dState = { days: 30 };

  Array.prototype.forEach.call(document.querySelectorAll('.adm-seg-btn'), function (b) {
    b.addEventListener('click', function () {
      dState.days = Number(b.getAttribute('data-range'));
      loadDashboard();
    });
  });
  function setupToggle(btnId, wrapId) {
    $(btnId).addEventListener('click', function () {
      var open = $(wrapId).hidden;
      $(wrapId).hidden = !open;
      $(btnId).setAttribute('aria-expanded', open ? 'true' : 'false');
      $(btnId).textContent = open ? 'Hide table' : 'View as table';
    });
  }
  setupToggle('tg-signups', 'tbl-wrap-signups');
  setupToggle('tg-revenue', 'tbl-wrap-revenue');
  setupToggle('tg-active', 'tbl-wrap-active');

  async function loadDashboard() {
    var mine = nextToken('dash');
    Array.prototype.forEach.call(document.querySelectorAll('.adm-seg-btn'), function (b) {
      b.setAttribute('aria-pressed', Number(b.getAttribute('data-range')) === dState.days ? 'true' : 'false');
    });
    $('dash-note').textContent = 'Loading...';
    var r = await callAdmin(L.metricsBody(dState.days));
    if (mine !== tokens.dash) return;
    if (adminFailed(r)) { $('dash-note').textContent = ''; return; }
    dState.loadedAt = Date.now();
    $('dash-note').textContent = 'Last ' + dState.days + ' days, IST. Charts use server data only (no usage tracking). Updated ' +
      new Date(dState.loadedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '; refreshes by itself every 5 minutes.';
    renderDashboard(r.body.metrics || r.body);
    loadDashExtras(mine);
  }

  // Keep the Dashboard current without a manual reload (Nick, 17 Dec: "admin panel should always be up to date"): every 5 minutes
  // while the tab is visible, and at once when the tab comes back after 5 minutes away. Never while the release form is open.
  function dashVisible() { return !$('view-console').hidden && !$('page-dashboard').hidden && document.visibilityState === 'visible'; }
  function maybeRefreshDash() {
    if (L.dashRefreshDue(dState.loadedAt, Date.now(), dashVisible(), !$('rel-form').hidden)) loadDashboard();
  }
  setInterval(maybeRefreshDash, 60 * 1000);
  document.addEventListener('visibilitychange', maybeRefreshDash);

  // Signed-in activity and LinkedIn health (admin console v3). Separate calls so the dashboard never waits on them or breaks without them.
  async function loadDashExtras(mine) {
    loadRelease(mine);
    var a = await callAdmin(L.activityBody(dState.days));
    if (mine !== tokens.dash) return;
    renderActivity(a.status === 200 && a.body ? a.body : null);
    var h = await callAdmin(L.linkedinHealthBody());
    if (mine !== tokens.dash) return;
    renderLinkedin(h.status === 200 && h.body ? h.body : null);
  }
  // ---------- release card (admin v3, batch 3) ----------
  var relState = { rel: null, newest: null, auto: false };
  function renderRelease() {
    var l = L.releaseLines(relState.rel || {}, relState.newest, relState.auto);
    $('rel-live').textContent = l.live;
    $('rel-review').textContent = l.review;
    $('rel-next').textContent = l.next; $('rel-next').hidden = !l.next;
    $('rel-retest').hidden = !l.retest;
    if (l.retest) $('rel-retest-link').setAttribute('href', l.retest);
  }
  async function loadRelease(mine) {
    var g = await callAdmin(L.settingsBody());
    if (mine !== tokens.dash) return;
    if (g.status === 200 && g.body) {
      relState.rel = g.body.release || null;
      relState.newest = g.body.newest_version && g.body.newest_version.version ? g.body.newest_version.version : null;
      relState.auto = g.body.release_auto === true;
    }
    renderRelease();
  }
  function setRelFormOpen(open) {
    $('rel-form').hidden = !open;
    $('rel-edit').setAttribute('aria-expanded', open ? 'true' : 'false');
    setErr('rel-error', '');
    if (open) {
      var r = relState.rel || {};
      $('rel-live-in').value = r.live || ''; $('rel-since-in').value = r.live_since || '';
      $('rel-review-in').value = r.in_review || ''; $('rel-sub-in').value = r.submitted_on || '';
      $('rel-next-in').value = r.next || ''; $('rel-url-in').value = r.retest_url || '';
      $('rel-live-in').focus();
    }
  }
  $('rel-edit').addEventListener('click', function () { setRelFormOpen($('rel-form').hidden); });
  $('rel-cancel').addEventListener('click', function () { setRelFormOpen(false); $('rel-edit').focus(); });
  $('rel-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var v = L.validateReleaseForm({ live: $('rel-live-in').value, live_since: $('rel-since-in').value, in_review: $('rel-review-in').value,
      submitted_on: $('rel-sub-in').value, next: $('rel-next-in').value, retest_url: $('rel-url-in').value });
    if (!v.ok) { setErr('rel-error', Object.keys(v.errors).map(function (k) { return v.errors[k]; }).join(' ')); return; }
    setErr('rel-error', '');
    guarded('rel-save', [$('rel-save')], async function () {
      var r = await callAdmin(L.setReleaseBody(v.value));
      if (adminFailed(r, 'rel-error')) return;
      relState.rel = r.body.value || v.value;
      setRelFormOpen(false);
      renderRelease();
      setStatus('Release saved.', 'ok');
    });
  });

  function renderActivity(a) {
    $('kpis').appendChild(kpi('Weekly active (signed-in)', a ? L.formatCount(a.wau) : '-', a ? 'last 7 days, ' + L.formatCount(a.mau) + ' in 30 days' : 'not available yet'));
    if (!a) { clear($('chart-active')); $('chart-active').appendChild(el('p', { 'class': 'adm-muted', text: 'Not available yet. It needs the database update from batch 1.' })); return; }
    var days = L.fillActive(a.daily, dState.days);
    barChart({
      host: $('chart-active'), tableHost: $('tbl-wrap-active'), cls: 'adm-bar-signups',
      title: 'Active users per day', unit: 'active users', days: days,
      values: days.map(function (d) { return d.active; }),
      fmt: function (v) { return L.formatCount(v); }, tickFmt: function (v) { return L.formatCount(v); },
      tableHead: ['Date', 'Active users'],
      tableRow: function (d) { return [L.formatDate(d.day), L.formatCount(d.active)]; }
    });
  }
  function renderLinkedin(h) {
    var st = $('li-status');
    if (!h) { st.textContent = 'Not available yet. It needs the database update from batch 1.'; st.className = 'adm-flag adm-muted'; clear($('chart-li')); return; }
    var v = L.linkedinHealth(h);
    st.textContent = v.text;
    st.className = 'adm-flag' + (v.warn ? ' adm-flag-warn' : '');
    var days = (h.by_day || []).map(function (d) { return { day: d.day, count: d.count | 0 }; });
    barChart({
      host: $('chart-li'), tableHost: el('div'), cls: 'adm-bar-revenue',
      title: 'Capture problems per day', unit: 'capture problems', days: days,
      values: days.map(function (d) { return d.count; }),
      fmt: function (n) { return L.formatCount(n); }, tickFmt: function (n) { return L.formatCount(n); },
      tableHead: ['Date', 'Problems'], tableRow: function (d) { return [L.formatDate(d.day), L.formatCount(d.count)]; }
    });
  }

  function kpi(label, value, sub) {
    return el('div', { 'class': 'adm-kpi' }, [
      el('div', { 'class': 'adm-kpi-k', text: label }),
      el('div', { 'class': 'adm-kpi-v', text: value }),
      sub ? el('div', { 'class': 'adm-kpi-s', text: sub }) : null
    ]);
  }

  function renderDashboard(m) {
    var t = m.totals || {}, rev = m.revenue || {}, fnd = m.founding || {};
    var kp = $('kpis');
    clear(kp);
    var granted = (t.granted_basic | 0) + (t.granted_pro | 0) + (t.granted_solo | 0);
    [
      kpi('Users', L.formatCount(t.users), L.formatCount(t.confirmed) + ' confirmed'),
      // Since migration 0066 "active" means the extension was used that day; "signed in" counts are kept beside it.
      kpi('Active, 7 days', L.formatCount(t.active7), t.signed_in7 != null ? 'used BenchPilot · ' + L.formatCount(t.signed_in7) + ' signed in' : 'signed in'),
      kpi('Active, 30 days', L.formatCount(t.active30), t.signed_in30 != null ? 'used BenchPilot · ' + L.formatCount(t.signed_in30) + ' signed in' : 'signed in'),
      kpi('Paid Solo', L.formatCount(t.paid_solo), 'with a captured payment'),
      kpi('Paid Basic / Pro', L.formatCount((t.paid_basic | 0) + (t.paid_pro | 0)), L.formatCount(t.paid_basic) + ' Basic, ' + L.formatCount(t.paid_pro) + ' Pro (retired)'),
      t.manual_basic != null || t.manual_pro != null || t.manual_solo != null
        ? kpi('Owner / manual plans', L.formatCount((t.manual_basic | 0) + (t.manual_pro | 0) + (t.manual_solo | 0)), 'Plan with no payment: ' + L.formatCount(t.manual_solo) + ' Solo, ' + L.formatCount(t.manual_pro) + ' Pro, ' + L.formatCount(t.manual_basic) + ' Basic')
        : null,
      L.versionsLine(m.versions_7d) ? kpi('Versions in use, 7 days', L.versionsLine(m.versions_7d).head, L.versionsLine(m.versions_7d).sub) : null,
      kpi('Granted plans', L.formatCount(granted), L.formatCount(t.granted_solo) + ' Solo, ' + L.formatCount(t.granted_pro) + ' Pro, ' + L.formatCount(t.granted_basic) + ' Basic'),
      isOwner() ? kpi('Revenue this month', L.formatRupees(rev.this_month_paise), 'Last month ' + L.formatRupees(rev.last_month_paise)) : null,
      isOwner() ? kpi('Revenue all time', L.formatRupees(rev.all_time_paise), L.formatCount(rev.payments_captured) + ' payments') : null,
      kpi('Founding slots', L.formatCount(fnd.used) + ' of ' + L.formatCount(fnd.limit == null ? 100 : fnd.limit), 'used'),
      isOwner() ? kpi('Refunds', L.formatRupees(rev.refunded_paise), L.formatCount(rev.payments_refunded) + ' refunded') : null,
      kpi('Suspended', L.formatCount(t.suspended))
    ].forEach(function (k) { if (k) kp.appendChild(k); });

    var daily = L.fillDaily(m.daily, dState.days);
    barChart({
      host: $('chart-signups'), tableHost: $('tbl-wrap-signups'), cls: 'adm-bar-signups',
      title: 'Sign-ups per day', unit: 'sign-ups', days: daily,
      values: daily.map(function (d) { return d.signups; }),
      fmt: function (v) { return L.formatCount(v); }, tickFmt: function (v) { return L.formatCount(v); },
      tableHead: ['Date', 'Sign-ups', 'Signed in that day'],
      tableRow: function (d) { return [L.formatDate(d.day), L.formatCount(d.signups), L.formatCount(d.active)]; }
    });
    barChart({
      host: $('chart-revenue'), tableHost: $('tbl-wrap-revenue'), cls: 'adm-bar-revenue',
      title: 'Revenue per day', unit: 'revenue', days: daily,
      values: daily.map(function (d) { return d.revenue_paise; }),
      fmt: function (v) { return L.formatRupees(v); }, tickFmt: function (v) { return L.formatRupeesShort(v); },
      tableHead: ['Date', 'Revenue', 'Payments'],
      tableRow: function (d) { return [L.formatDate(d.day), L.formatRupees(d.revenue_paise), L.formatCount(d.payments)]; }
    });
    planChart($('chart-plan'), t);
    funnelChart($('funnel'), m.funnel_30d);
    healthPanel($('health'), m);
  }

  // ---------- growth ----------
  // The goals live on the server (admin_settings, key 'goals'); the bars use the 7-day active count and the paying-users total.
  var gState = { goals: null, wau: null, paying: 0, loaded: false };
  setupToggle('tg-gsignups', 'tbl-wrap-gsignups');

  async function loadGrowth() {
    var mine = nextToken('growth');
    $('growth-note').textContent = 'Loading...';
    var r = await callAdmin(L.growthBody(L.GROWTH_DAYS));
    if (mine !== tokens.growth) return;
    if (adminFailed(r)) { $('growth-note').textContent = ''; return; }
    $('growth-note').textContent = 'Last ' + L.GROWTH_DAYS + ' days, IST. Counts only; no names or emails. "Signed in" is the latest sign-in per user, so older days can undercount.';
    renderGrowth(r.body.growth || r.body);
    loadFunnel();
    loadGoals(mine);
  }
  async function loadGoals(mine) {
    var g = await callAdmin(L.settingsBody());
    if (mine !== tokens.growth) return;
    if (g.status === 200 && g.body && g.body.goals) gState.goals = g.body.goals;
    var a = await callAdmin(L.activityBody(7));
    if (mine !== tokens.growth) return;
    gState.wau = a.status === 200 && a.body ? (a.body.wau | 0) : null;
    renderGoal();
  }
  function setGoalFormOpen(open) {
    $('goal-form').hidden = !open;
    $('goal-edit').setAttribute('aria-expanded', open ? 'true' : 'false');
    setErr('goal-error', '');
    if (open) {
      var g = gState.goals || L.GOAL_DEFAULTS;
      $('goal-deadline').value = g.deadline || '';
      $('goal-weekly').value = String(g.weekly_users || '');
      $('goal-paying').value = String(g.paying || '');
      $('goal-label').value = g.label || '';
      $('goal-weekly').focus();
    }
  }
  $('goal-edit').addEventListener('click', function () { setGoalFormOpen($('goal-form').hidden); });
  $('goal-cancel').addEventListener('click', function () { setGoalFormOpen(false); $('goal-edit').focus(); });
  $('goal-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var v = L.validateGoalsForm({ deadline: $('goal-deadline').value, weekly_users: $('goal-weekly').value, paying: $('goal-paying').value, label: $('goal-label').value });
    if (!v.ok) { setErr('goal-error', Object.keys(v.errors).map(function (k) { return v.errors[k]; }).join(' ')); return; }
    setErr('goal-error', '');
    guarded('goal-save', [$('goal-save')], async function () {
      var r = await callAdmin(L.setGoalsBody(v.value));
      if (adminFailed(r, 'goal-error')) return;
      gState.goals = r.body.value || v.value;
      setGoalFormOpen(false);
      renderGoal();
      setStatus('Goals saved.', 'ok');
    });
  });

  // ---------- funnel card (plan 4.2) ----------
  // Server numbers: counts per week (action funnel). Store numbers: the CSV is parsed here, held in memory only and never sent anywhere.
  var funnelState = { data: null, store: null };
  function paintFunnel() {
    var d = funnelState.data;
    var host = $('f-table'), hh = $('f-heard');
    clear(host); clear(hh);
    if (!d) return;
    host.appendChild(simpleTable(L.FUNNEL_HEAD, L.funnelTableRows(d.rows, funnelState.store)));
    var h = L.heardTable(d.rows, d.channels);
    hh.appendChild(simpleTable(h.head, h.rows));
  }
  function setStore(text) {
    var r = L.parseStoreCsv(text);
    var note = $('f-store-note');
    if (!r.ok) { funnelState.store = null; note.textContent = r.error; paintFunnel(); return; }
    funnelState.store = r;
    note.textContent = 'Store numbers read: ' + L.formatCount(r.rows) + ' rows, ' + L.formatDate(r.first) + ' to ' + L.formatDate(r.last) + '.'
      + (r.guessed ? ' Column names were not recognised, so the first number column is shown as Installs and the second as Weekly users.' : '')
      + (r.hasInstalls ? '' : ' No Installs column found.') + (r.hasUsers ? '' : ' No Weekly users column found.')
      + ' Installs are summed per week; weekly users is the latest value in the week.';
    paintFunnel();
  }
  $('f-file').addEventListener('change', function () {
    var f = $('f-file').files && $('f-file').files[0];
    if (!f) return;
    if (f.size > L.MAX_CSV_CHARS) { funnelState.store = null; $('f-store-note').textContent = 'This file is too large to be a store export.'; paintFunnel(); return; }
    var fr = new FileReader();
    fr.onload = function () { setStore(String(fr.result || '')); };
    fr.onerror = function () { funnelState.store = null; $('f-store-note').textContent = 'Could not read that file.'; paintFunnel(); };
    fr.readAsText(f);
  });
  $('f-use').addEventListener('click', function () { setStore($('f-paste').value); });
  $('f-clear').addEventListener('click', function () {
    funnelState.store = null; $('f-paste').value = ''; $('f-file').value = ''; $('f-store-note').textContent = ''; paintFunnel();
  });
  $('f-refresh').addEventListener('click', function () { loadFunnel(); });
  async function loadFunnel() {
    var mine = nextToken('funnel');
    setErr('f-error', '');
    var r = await callAdmin(L.funnelBody(L.FUNNEL_WEEKS));
    if (mine !== tokens.funnel) return;
    if (adminFailed(r, 'f-error')) return;
    funnelState.data = r.body;
    paintFunnel();
  }

  function renderGoal() {
    var c = L.goalCard(gState.goals || L.GOAL_DEFAULTS, gState.wau == null ? 0 : gState.wau, gState.paying, Date.now());
    $('h-goal').textContent = c.title;
    $('goal-line').textContent = c.daysText + (c.reached ? '. Both goals reached.' : '');
    c.bars.forEach(function (b) {
      var have = b.key === 'weekly' && gState.wau == null ? null : b.p.current;
      var txt = b.label + ': ' + (have == null ? 'not available yet' : L.formatCount(have) + ' of ' + L.formatCount(b.p.target)) + (have != null && b.p.reached ? ' (reached)' : '');
      $('goal-' + b.key + '-text').textContent = txt;
      $('goal-' + b.key + '-fill').style.width = (have == null ? 0 : b.p.pctNum) + '%';
      $('goal-' + b.key + '-track').setAttribute('aria-valuenow', String(have == null ? 0 : Math.round(b.p.pctNum)));
      $('goal-' + b.key + '-track').setAttribute('aria-valuetext', txt);
    });
  }

  function renderGrowth(g) {
    var t = g.totals || {}, per = g.period || {};
    var days = g.days | 0 || L.GROWTH_DAYS;
    var daily = L.fillDaily(g.daily, days);
    gState.paying = t.paying_users | 0;
    gState.loaded = true;
    renderGoal();
    var wk = L.weekCompare(daily);
    var delta = el('div', { 'class': 'adm-kpi-s adm-delta-' + wk.dir, text: wk.text });
    var kp = $('growth-kpis');
    clear(kp);
    kp.appendChild(el('div', { 'class': 'adm-kpi' }, [
      el('div', { 'class': 'adm-kpi-k', text: 'Sign-ups, last 7 days' }),
      el('div', { 'class': 'adm-kpi-v', text: L.formatCount(wk.cur) }),
      el('div', { 'class': 'adm-kpi-s', text: wk.hasPrev ? 'Previous 7 days: ' + L.formatCount(wk.prev) : '' }),
      delta
    ]));
    [
      kpi('Sign-ups, ' + days + ' days', L.formatCount(per.signups)),
      kpi('Users, all time', L.formatCount(t.users)),
      kpi('Paying users now', L.formatCount(t.paying_users), 'active paid plan'),
      kpi('Granted plans now', L.formatCount(t.grants), 'given free by you'),
      kpi('Payments, ' + days + ' days', L.formatCount(per.payments)),
      kpi('Revenue, ' + days + ' days', L.formatRupees(per.revenue_paise), 'All time ' + L.formatRupees(t.revenue_all_time_paise))
    ].forEach(function (k) { kp.appendChild(k); });
    barChart({
      host: $('chart-gsignups'), tableHost: $('tbl-wrap-gsignups'), cls: 'adm-bar-signups',
      title: 'Sign-ups per day', unit: 'sign-ups', days: daily,
      values: daily.map(function (d) { return d.signups; }),
      fmt: function (v) { return L.formatCount(v); }, tickFmt: function (v) { return L.formatCount(v); },
      tableHead: ['Date', 'Sign-ups', 'Signed in that day', 'Payments'],
      tableRow: function (d) { return [L.formatDate(d.day), L.formatCount(d.signups), L.formatCount(d.active), L.formatCount(d.payments)]; }
    });
  }

  /** Bar chart: inline SVG, gridlines + y ticks, every bar has a <title> tooltip; text summary + table fallback. */
  function barChart(o) {
    var W = 640, H = 250, ML = 54, MR = 8, MT = 10, MB = 28;
    var pw = W - ML - MR, ph = H - MT - MB;
    var total = o.values.reduce(function (a, b) { return a + b; }, 0);
    var peakI = 0;
    o.values.forEach(function (v, i) { if (v > o.values[peakI]) peakI = i; });
    var summary = o.values.length && total > 0
      ? o.title + ', last ' + o.values.length + ' days: total ' + o.fmt(total) + ', busiest day ' + L.shortDay(o.days[peakI].day) + ' (' + o.fmt(o.values[peakI]) + ').'
      : o.title + ', last ' + o.values.length + ' days: no ' + o.unit + ' yet.';
    var ticks = L.axisTicks(Math.max.apply(null, o.values.concat([0])), 4);
    var root = svg('svg', { 'class': 'adm-svg', viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': summary, focusable: 'false' });
    var g = svg('g', { transform: 'translate(' + ML + ',' + MT + ')' });
    ticks.ticks.forEach(function (tv) {
      var y = ph - (tv / ticks.max) * ph;
      g.appendChild(svg('line', { x1: 0, x2: pw, y1: y, y2: y, cls: tv === 0 ? 'adm-axis-line' : 'adm-grid-line' }));
      g.appendChild(svg('text', { x: -8, y: y + 4, 'text-anchor': 'end', cls: 'adm-axis-text', text: o.tickFmt(tv) }));
    });
    L.barLayout(o.values, pw, ph, ticks.max).forEach(function (b, i) {
      var day = o.days[i].day;
      var rect = svg('rect', { x: b.x, y: b.h > 0 ? b.y : ph - 2, width: b.w, height: b.h > 0 ? b.h : 2, rx: 1.5, cls: b.h > 0 ? o.cls : 'adm-bar-zero' });
      rect.appendChild(svg('title', { text: L.shortDay(day) + ': ' + o.fmt(o.values[i]) }));
      g.appendChild(rect);
    });
    var slot = pw / o.values.length;
    L.labelIndexes(o.values.length, 7).forEach(function (i) {
      g.appendChild(svg('text', { x: i * slot + slot / 2, y: ph + 18, 'text-anchor': 'middle', cls: 'adm-axis-text', text: L.shortDay(o.days[i].day) }));
    });
    root.appendChild(g);
    clear(o.host);
    o.host.appendChild(root);
    o.host.appendChild(el('p', { 'class': 'adm-chart-sum', text: summary }));
    clear(o.tableHost);
    o.tableHost.appendChild(simpleTable(o.tableHead, o.days.slice().reverse().map(o.tableRow)));
  }

  /** Plan split: one horizontal stacked bar, legend with counts and percentages (never colour-only). */
  function planChart(host, totals) {
    var p = L.planSegments(totals);
    clear(host);
    var summary = 'Plan split of ' + L.formatCount(p.total) + ' users: ' + p.segments.map(function (s) { return s.label + ' ' + L.formatCount(s.value) + ' (' + s.pctText + ')'; }).join(', ') + '.';
    var root = svg('svg', { 'class': 'adm-stack', viewBox: '0 0 100 10', preserveAspectRatio: 'none', role: 'img', 'aria-label': summary, focusable: 'false' });
    if (p.total === 0) root.appendChild(svg('rect', { x: 0, y: 0, width: 100, height: 10, cls: 'adm-seg-free' }));
    p.segments.forEach(function (s) {
      if (s.w <= 0) return;
      var r = svg('rect', { x: s.x, y: 0, width: s.w, height: 10, cls: 'adm-seg-' + s.key, 'vector-effect': 'non-scaling-stroke' });
      r.appendChild(svg('title', { text: s.label + ': ' + L.formatCount(s.value) + ' (' + s.pctText + ')' }));
      root.appendChild(r);
    });
    host.appendChild(root);
    var ul = el('ul', { 'class': 'adm-legend' });
    p.segments.forEach(function (s) {
      ul.appendChild(el('li', null, [
        el('span', { 'class': 'adm-sw adm-sw-' + s.key, 'aria-hidden': 'true' }),
        el('span', { text: s.label }),
        el('span', { 'class': 'adm-lv', text: L.formatCount(s.value) + ' (' + s.pctText + ')' })
      ]));
    });
    host.appendChild(ul);
  }

  function funnelChart(host, f) {
    clear(host);
    var steps = L.funnelSteps(f);
    var box = el('div', { 'class': 'adm-funnel' });
    steps.forEach(function (s, i) {
      var fill = el('div', { 'class': 'adm-ffill' });
      fill.style.width = s.width + '%';
      var pctText = i === 0 ? '' : i === 1 ? s.ofFirst + ' of sign-ups' : s.ofPrev + ' of checkouts (' + s.ofFirst + ' of sign-ups)';
      box.appendChild(el('div', { role: 'group', 'aria-label': s.label + ': ' + L.formatCount(s.value) + (pctText ? ', ' + pctText : '') }, [
        el('div', { 'class': 'adm-fstep-top' }, [el('span', { text: s.label }), el('span', null, [el('b', { text: L.formatCount(s.value) }), pctText ? ' ' + pctText : ''])]),
        el('div', { 'class': 'adm-ftrack', 'aria-hidden': 'true' }, [fill])
      ]));
    });
    host.appendChild(box);
  }

  function healthPanel(host, m) {
    clear(host);
    var n = m.webhooks_24h | 0;
    var prov = m.providers || {};
    var wh = el('div', { 'class': 'adm-health-item' }, [
      el('div', { 'class': 'adm-kpi-k', text: 'Payment webhooks, last 24 hours' }),
      el('div', { 'class': 'adm-kpi-v', text: L.formatCount(n) }),
      el('div', { 'class': 'adm-kpi-s adm-flag' + (n === 0 ? ' adm-flag-warn' : ''), text: n === 0 ? 'None received. Normal if there were no sales; otherwise check Razorpay webhooks.' : 'Receiving normally.' })
    ]);
    var pv = el('div', { 'class': 'adm-health-item' }, [
      el('div', { 'class': 'adm-kpi-k', text: 'Sign-in method' }),
      el('div', { 'class': 'adm-kpi-v', text: L.formatCount(prov.email) + ' email, ' + L.formatCount(prov.google) + ' Google' })
    ]);
    // Global caps (checkout links on the shared Razorpay account, feedback): live count of the hour, cap and refusals.
    var caps = L.rateLimitRows(m.rate_limits).map(function (r) {
      return el('div', { 'class': 'adm-health-item' }, [
        el('div', { 'class': 'adm-kpi-k', text: r.label }),
        el('div', { 'class': 'adm-kpi-v', text: r.value }),
        el('div', { 'class': 'adm-kpi-s adm-flag' + (r.warn ? ' adm-flag-warn' : ''), text: r.sub })
      ]);
    });
    var wrap = el('div', { 'class': 'adm-health' }, [wh, pv].concat(caps));
    host.appendChild(wrap);
  }

  // ---------- CSV export ----------
  function downloadText(filename, text) {
    var blob = new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = el('a', { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }
  /** Fetch pages (100 rows each) up to EXPORT_MAX_ROWS and download one CSV of the current filter. */
  async function exportCsv(o) {
    var rows = [], total = null, offset = 0;
    for (var page = 0; page < 60; page++) {
      setStatus('Exporting... ' + L.formatCount(rows.length) + (total == null ? '' : ' of ' + L.formatCount(Math.min(total, L.EXPORT_MAX_ROWS))) + ' rows');
      var r = await callAdmin(L.listBody(o.action, o.filter, L.EXPORT_PAGE, offset));
      if (adminFailed(r)) return;
      var list = r.body[o.key] || [];
      total = Number(r.body.total) || 0;
      list.forEach(function (x) { if (rows.length < L.EXPORT_MAX_ROWS) rows.push(o.row(x)); });
      offset += list.length;
      if (!list.length || offset >= total || rows.length >= L.EXPORT_MAX_ROWS) break;
    }
    var stamp = L.istToday();
    downloadText(o.file + '-' + stamp + '.csv', L.buildCsv(o.headers, rows));
    var capped = total > L.EXPORT_MAX_ROWS;
    setStatus('Exported ' + L.formatCount(rows.length) + ' rows to ' + o.file + '-' + stamp + '.csv' + (capped ? ' (first ' + L.formatCount(L.EXPORT_MAX_ROWS) + ' of ' + L.formatCount(total) + '; narrow the filter for the rest)' : '') + '.', 'ok');
  }

  // ---------- users ----------
  var uState = { offset: 0, selected: {}, rows: [], total: 0 };
  var USER_FIELDS = { q: 'u-q', plan: 'u-plan', source: 'u-source', status: 'u-status', signed_up_after: 'u-after', signed_up_before: 'u-before', active_within_days: 'u-active', tag: 'u-tag', sort: 'u-sort' };

  (function initUserSort() {
    Object.keys(L.USER_SORTS).forEach(function (k) { $('u-sort').appendChild(el('option', { value: k, text: L.USER_SORTS[k] })); });
  })();

  function readFilter(fields) {
    var raw = {};
    Object.keys(fields).forEach(function (k) { raw[k] = $(fields[k]).value; });
    return raw;
  }
  function userFilterNow() { return L.userFilter(readFilter(USER_FIELDS)); }
  function resetFields(fields) { Object.keys(fields).forEach(function (k) { $(fields[k]).value = ''; }); }

  function filtersChanged(load) { return function () { uState.offset = 0; if (load === 'users') loadUsers(); }; }
  $('u-q').addEventListener('input', debounce(function () { uState.offset = 0; loadUsers(); }, 300));
  $('u-tag').addEventListener('input', debounce(function () { uState.offset = 0; loadUsers(); }, 300));
  ['u-plan', 'u-source', 'u-status', 'u-after', 'u-before', 'u-active', 'u-sort'].forEach(function (id) {
    $(id).addEventListener('change', filtersChanged('users'));
  });
  $('form-users').addEventListener('submit', function (ev) { ev.preventDefault(); uState.offset = 0; loadUsers(); });
  $('u-reset').addEventListener('click', function () { resetFields(USER_FIELDS); uState.offset = 0; uState.selected = {}; loadUsers(); });
  $('u-prev').addEventListener('click', function () { uState.offset = Math.max(0, uState.offset - L.PAGE_SIZE); loadUsers(); });
  $('u-next').addEventListener('click', function () { uState.offset += L.PAGE_SIZE; loadUsers(); });

  // ---------- pending deletions (two-step delete, admin v3 batch 3) ----------
  async function loadPending() {
    var mine = nextToken('pending');
    var r = await callAdmin(L.pendingDeletionsBody());
    if (mine !== tokens.pending) return;
    renderPending(r.status === 200 && r.body && Array.isArray(r.body.rows) ? r.body.rows : []);
  }
  function renderPending(rows) {
    $('pending-card').hidden = !rows.length;
    var tb = $('tbl-pending').tBodies[0];
    clear(tb);
    rows.forEach(function (p) {
      var target = { id: p.user_id, email: p.email || p.user_id };
      var who = el('button', { type: 'button', 'class': 'adm-link adm-mono', text: target.email });
      who.addEventListener('click', function () { openUser(p.user_id, who); });
      var acts = el('span', { 'class': 'adm-actions' });
      var cancel = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Cancel deletion', 'aria-label': 'Cancel the deletion of ' + target.email });
      cancel.addEventListener('click', function () { guarded('pend-' + p.user_id, [cancel], function () { return onCancelDelete(target); }); });
      acts.appendChild(cancel);
      if (p.ready) {
        var del = el('button', { type: 'button', 'class': 'adm-btn adm-btn-danger adm-btn-sm', text: 'Delete now', 'aria-label': 'Delete ' + target.email + ' now' });
        del.addEventListener('click', function () { guarded('pend-' + p.user_id, [del], function () { return onDeleteNow(target); }); });
        acts.appendChild(del);
      }
      tb.appendChild(el('tr', null, [td(who), td(L.formatDateTime(p.requested_at)), td(L.formatDateTime(p.due_at)),
        td(el('span', { 'class': 'adm-badge ' + (p.ready ? 'adm-badge-bad' : 'adm-badge-off'), text: p.ready ? 'Due now' : 'Undo open' })), td(p.reason || ''), td(acts)]));
    });
  }

  async function loadUsers() {
    var err = L.dateRangeError($('u-after').value, $('u-before').value);
    setErr('u-error', err);
    if (err) return;
    var mine = nextToken('users');
    $('u-count').textContent = 'Loading...';
    var r = await callAdmin(L.listBody('list_users', userFilterNow(), L.PAGE_SIZE, uState.offset));
    if (mine !== tokens.users) return;
    if (adminFailed(r)) { $('u-count').textContent = ''; return; }
    var users = r.body.users || [];
    if (!users.length && uState.offset > 0 && r.body.total > 0) { uState.offset = 0; loadUsers(); return; } // page vanished (e.g. after delete)
    uState.rows = users; uState.total = Number(r.body.total) || 0;
    renderUsers();
  }

  function selectedIds() { return Object.keys(uState.selected); }
  function updateBulk() {
    var n = selectedIds().length;
    $('u-bulk').textContent = 'Grant to selected (' + n + ')';
    $('u-bulk').disabled = n === 0;
    var ids = uState.rows.map(function (u) { return u.id; });
    var onPage = ids.filter(function (id) { return uState.selected[id]; }).length;
    $('u-all').checked = ids.length > 0 && onPage === ids.length;
    $('u-all').indeterminate = onPage > 0 && onPage < ids.length;
  }

  /** Effective plan, plus a muted "Paid until" line when a paid entitlement exists (greyed once expired). */
  function planCellWithPaid(u, eff) {
    var box = el('span');
    box.appendChild(planCell(eff.plan, eff.until, eff.plan !== 'free' && eff.source ? '(' + eff.source + ')' : ''));
    if (u.paid && u.paid.until) {
      var past = u.paid.until < L.istToday();
      box.appendChild(el('div', { 'class': 'adm-muted' + (past ? ' adm-expired' : ''), text: 'Paid until ' + L.formatDate(u.paid.until) + (past ? ' (expired)' : '') }));
    }
    return box;
  }

  function renderUsers() {
    var tb = $('tbl-users').tBodies[0];
    clear(tb);
    var pi = L.pageInfo(uState.total, uState.offset, uState.rows.length);
    $('u-count').textContent = L.formatCount(uState.total) + (uState.total === 1 ? ' user' : ' users');
    $('u-range').textContent = pi.text;
    $('u-prev').disabled = !pi.hasPrev;
    $('u-next').disabled = !pi.hasNext;
    if (!uState.rows.length) {
      tb.appendChild(el('tr', null, [el('td', { colspan: 8, 'class': 'adm-muted', text: 'No users match these filters.' })]));
    }
    uState.rows.forEach(function (u) {
      var eff = u.effective || { plan: 'free' };
      var cb = el('input', { type: 'checkbox', 'aria-label': 'Select ' + u.email });
      cb.checked = !!uState.selected[u.id];
      var tr = el('tr', cb.checked ? { 'class': 'adm-sel' } : null);
      cb.addEventListener('click', function (ev) { ev.stopPropagation(); });
      cb.addEventListener('change', function () {
        if (cb.checked) {
          if (selectedIds().length >= L.MAX_BULK) { cb.checked = false; setStatus('You can select at most ' + L.MAX_BULK + ' users at a time.', 'err'); return; }
          uState.selected[u.id] = u.email; tr.className = 'adm-sel';
        } else { delete uState.selected[u.id]; tr.className = ''; }
        updateBulk();
      });
      var open = el('button', { type: 'button', 'class': 'adm-link adm-mono', text: u.email });
      open.addEventListener('click', function (ev) { ev.stopPropagation(); openUser(u.id, open); });
      tr.addEventListener('click', function (ev) { if (ev.target.closest('button,input,a')) return; openUser(u.id, open); });
      tb.appendChild(tr);
      var emailCell = el('span', null, [open]);
      if (Array.isArray(u.tags) && u.tags.length) emailCell.appendChild(el('div', { 'class': 'adm-chips' }, u.tags.map(function (t) { return el('span', { 'class': 'adm-badge adm-chip', text: t }); })));
      [td(cb, 'adm-chk'), td(emailCell), td(L.formatDate(u.created_at)), td(L.formatDateTime(u.last_sign_in_at)), td(L.lastActiveText(u.last_active)),
        td(planCellWithPaid(u, eff)), td(statusBadge(u)),
        td(el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Open', 'aria-label': 'Open ' + u.email, onclick: function (ev) { ev.stopPropagation(); openUser(u.id, ev.currentTarget); } }))
      ].forEach(function (c) { tr.appendChild(c); });
    });
    updateBulk();
  }

  $('u-all').addEventListener('change', function () {
    var on = $('u-all').checked;
    for (var i = 0; i < uState.rows.length; i++) {
      var u = uState.rows[i];
      if (on) {
        if (!uState.selected[u.id] && selectedIds().length >= L.MAX_BULK) { setStatus('You can select at most ' + L.MAX_BULK + ' users at a time.', 'err'); break; }
        uState.selected[u.id] = u.email;
      } else delete uState.selected[u.id];
    }
    renderUsers();
  });

  $('u-export').addEventListener('click', function () {
    var err = L.dateRangeError($('u-after').value, $('u-before').value);
    if (err) { setErr('u-error', err); return; }
    guarded('export-users', [$('u-export')], function () {
      return exportCsv({ action: 'list_users', filter: userFilterNow(), key: 'users', headers: L.USER_CSV_HEADERS, row: L.userCsvRow, file: 'benchpilot-users' });
    });
  });

  $('u-bulk').addEventListener('click', function () {
    var ids = selectedIds();
    var v = L.validateBulkSelection(ids);
    if (!v.ok) { setStatus(v.error, 'err'); return; }
    guarded('bulk', [$('u-bulk')], async function () {
      var res = await ask({
        title: 'Grant plan to ' + ids.length + (ids.length === 1 ? ' user' : ' users'), grant: true, reason: true, okText: 'Grant plan',
        message: function (g) { return L.bulkConfirmText(ids.length, g); },
        run: function (vals) { return callAdmin(L.grantBulkBody(ids, vals)); }
      });
      if (!res) return;
      var n = res.body && res.body.granted != null ? res.body.granted : ids.length;
      uState.selected = {};
      setStatus('Done. Gave ' + L.tierLabel(res.vals.tier) + ' for ' + res.vals.days + ' days to ' + L.formatCount(n) + (n === 1 ? ' user.' : ' users.'), 'ok');
      await loadUsers();
    });
  });

  // ---------- user panel ----------
  var panelOpener = null;
  function openUser(userId, opener) {
    panelOpener = opener || document.activeElement;
    $('panel').hidden = false; $('panel-scrim').hidden = false;
    setPanelStatus('Loading user...');
    $('panel-title').textContent = 'User';
    $('panel-close').focus();
    loadUser(userId);
  }
  function closePanel() {
    if ($('panel').hidden) return;
    nextToken('panel');
    $('panel').hidden = true; $('panel-scrim').hidden = true;
    currentUser = null;
    setPanelStatus('');
    if (panelOpener && document.body.contains(panelOpener) && !$('view-console').hidden) panelOpener.focus();
    panelOpener = null;
  }
  $('panel-close').addEventListener('click', closePanel);
  $('panel-scrim').addEventListener('click', closePanel);
  document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && !$('panel').hidden && !$('dlg').open && !$('trace-dlg').open) closePanel(); });

  async function loadUser(userId, keepStatus) {
    var mine = nextToken('panel');
    var r = await callAdmin(L.getUserBody(userId));
    if (mine !== tokens.panel) return;
    if (r.status === -1) return;
    if (r.status === 401) { toSignin('Your session expired. Please sign in again.'); return; }
    if (r.status !== 200 || !r.body) { closePanel(); setStatus(L.adminErrorMessage(r.status, r.body), 'err'); return; }
    if (!keepStatus) setPanelStatus('');
    renderDetail(r.body);
  }

  function renderDetail(d) {
    var u = d.user;
    var suspended = !!(u.suspended || d.suspended);
    currentUser = { id: u.id, email: u.email, suspended: suspended };
    $('panel-title').textContent = u.email;

    var eff = u.effective || { plan: 'free' };
    var dl = $('detail-summary');
    clear(dl);
    function row(k, v) { dl.appendChild(el('dt', { text: k })); var dd = el('dd'); if (v && v.nodeType) dd.appendChild(v); else dd.textContent = v == null ? '-' : String(v); dl.appendChild(dd); return dd; }
    row('Email', u.email);
    row('User ID', el('span', { 'class': 'adm-mono', text: u.id }));
    row('Status', suspended ? el('span', { 'class': 'adm-badge adm-badge-bad', text: 'Suspended' }) : statusBadge(u));
    row('Sign-in method', u.provider || d.provider || '-');
    row('Created', L.formatDateTime(u.created_at));
    row('Email confirmed', u.email_confirmed_at ? L.formatDateTime(u.email_confirmed_at) : 'No');
    row('Last sign-in', L.formatDateTime(u.last_sign_in_at));
    row('Effective plan', planCell(eff.plan, eff.until, eff.source ? '(' + eff.source + ')' : ''));
    row('Paid plan', u.paid ? planCell(u.paid.tier, u.paid.until, u.paid.active ? '' : '(expired)') : 'None');
    row('Active grant', u.activeGrant ? planCell(u.activeGrant.tier, u.activeGrant.ends_on, '- ' + u.activeGrant.reason) : 'None');
    var consentDd = isOwner() ? row('Privacy policy', 'Loading...') : null;
    if (consentDd) callAdmin(L.userConsentBody(u.id)).then(function (c) {
      if (!currentUser || currentUser.id !== u.id) return;
      clear(consentDd);
      if (c.status !== 200 || !c.body) { consentDd.textContent = 'Not available yet'; return; }
      consentDd.appendChild(el('span', { text: L.consentValue(c.body) }));
      consentDd.appendChild(el('div', { 'class': 'adm-muted', text: L.CONSENT_NOTE }));
    });
    // two-step delete: a red banner while a deletion is scheduled
    var pb = L.deletionBanner(d.pending_deletion, Date.now());
    $('pending-banner').hidden = !pb;
    clear($('pending-actions'));
    if (pb) {
      $('pending-text').textContent = pb.text;
      var pt = { id: u.id, email: u.email };
      var pc = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Cancel deletion' });
      pc.addEventListener('click', function () { guarded('pcancel', [pc], function () { return onCancelDelete(pt); }); });
      $('pending-actions').appendChild(pc);
      if (pb.ready) {
        var pd = el('button', { type: 'button', 'class': 'adm-btn adm-btn-danger adm-btn-sm', text: 'Delete now' });
        pd.addEventListener('click', function () { guarded('pdelete', [pd], function () { return onDeleteNow(pt); }); });
        $('pending-actions').appendChild(pd);
      }
    }

    if (!isOwner()) clear($('pending-actions')); // a support admin sees the banner, not the buttons

    // actions
    var ac = $('detail-actions');
    clear(ac);
    var target = currentUser;
    function actBtn(text, cls, fn) { var b = el('button', { type: 'button', 'class': 'adm-btn adm-btn-sm ' + cls, text: text }); b.addEventListener('click', function () { guarded('act-' + text, [b], function () { return fn(target, b); }); }); ac.appendChild(b); return b; }
    if (isOwner()) actBtn('Grant plan', 'adm-btn-primary', onGrant);
    if (!isOwner()) { /* support: read only */ } else if (suspended) actBtn('Unsuspend', 'adm-btn-ghost', function (t) { return simpleAction('unsuspend', 'Unsuspend', t); });
    else actBtn('Suspend', 'adm-btn-ghost', function (t) { return simpleAction('suspend', 'Suspend', t); });
    if (isOwner()) actBtn('Sign out everywhere', 'adm-btn-ghost', function (t) { return simpleAction('sign_out_everywhere', 'Sign out everywhere', t); });
    if (isOwner()) actBtn('Send password reset', 'adm-btn-ghost', function (t) { return simpleAction('send_password_reset', 'Send password reset', t); });
    if (isOwner() && !pb) actBtn('Schedule deletion (24-hour undo)', 'adm-btn-danger', onSchedule);

    // grants
    var gb = $('tbl-grants').tBodies[0];
    clear(gb);
    var grants = d.grants || [];
    $('grants-empty').hidden = grants.length > 0;
    $('tbl-grants').hidden = grants.length === 0;
    grants.forEach(function (g) {
      var status = g.revoked_at ? 'Revoked ' + L.formatDate(g.revoked_at) : g.active ? 'Active' : 'Expired';
      var action = null;
      if (g.active && !g.revoked_at && isOwner()) {
        action = el('button', { type: 'button', 'class': 'adm-btn adm-btn-danger adm-btn-sm', text: 'Revoke' });
        action.addEventListener('click', function () { onRevoke(g, action); });
      }
      gb.appendChild(el('tr', null, [
        td(badge(g.tier)), td(L.formatDate(g.starts_on)), td(L.formatDate(g.ends_on)), td(g.reason),
        td(el('span', { 'class': 'adm-badge ' + (g.active && !g.revoked_at ? 'adm-badge-active' : 'adm-badge-off'), text: status })),
        td(action)
      ]));
    });

    // team referrals (0021): null = the server could not read them (e.g. before the migration)
    var rb = $('tbl-referrals').tBodies[0];
    clear(rb);
    var refs = d.referrals || [];
    $('referrals-empty').hidden = refs.length > 0;
    $('referrals-empty').textContent = d.referrals === null ? 'Team referrals could not be loaded.' : 'No team links.';
    $('tbl-referrals').hidden = refs.length === 0;
    refs.forEach(function (r) {
      rb.appendChild(el('tr', null, [
        td(L.formatDate(r.created_at)), td(r.code, 'adm-mono'), td(L.referralStatus(r)), td(r.team_name || ''),
        td(r.rewarded_at ? L.formatDate(r.rewarded_at) : ''), td(r.razorpay_payment_id || '', 'adm-mono')
      ]));
    });

    // payments (amount is in paise)
    var pb = $('tbl-payments').tBodies[0];
    clear(pb);
    var pays = d.payments || [];
    $('payments-empty').hidden = pays.length > 0;
    $('tbl-payments').hidden = pays.length === 0;
    pays.forEach(function (p) {
      var st = p.refunded_at ? (p.status || '') + ' (refunded ' + L.formatDate(p.refunded_at) + ')' : (p.status || '');
      pb.appendChild(el('tr', null, [
        td(L.formatDateTime(p.created_at)), td(p.plan), td(L.formatMoney(p.amount, p.currency)), td(st), td(p.razorpay_payment_id, 'adm-mono')
      ]));
    });

    // checkouts
    var cb = $('tbl-checkouts').tBodies[0];
    clear(cb);
    var cos = d.checkouts || [];
    $('checkouts-empty').hidden = cos.length > 0;
    $('tbl-checkouts').hidden = cos.length === 0;
    cos.forEach(function (c) {
      cb.appendChild(el('tr', null, [td(L.formatDateTime(c.created_at)), td(c.plan), td(c.reference_id, 'adm-mono')]));
    });

    loadPanelExtras(u.id);

    // this user's audit history (server key assumed `audit`; `audit_rows` / `history` tolerated)
    var ub = $('tbl-uaudit').tBodies[0];
    clear(ub);
    var hist = d.audit || d.audit_rows || d.history || [];
    $('uaudit-empty').hidden = hist.length > 0;
    $('tbl-uaudit').hidden = hist.length === 0;
    hist.forEach(function (a) {
      ub.appendChild(el('tr', null, [td(L.formatDateTime(a.at)), td(a.actor_email), td(a.action), td(a.reason)]));
    });
  }

  // ---------- dialog (confirm; optional plan fields, reason, type-the-email box; inline errors) ----------
  var dlg = $('dlg');
  var dlgDone = null;
  var dlgOpts = null;
  function dlgGrantValues() { return { tier: $('dg-tier').value, days: $('dg-days').value, reason: $('dlg-reason').value }; }
  function dlgMessage() {
    var o = dlgOpts;
    if (!o) return;
    if (typeof o.message === 'function') {
      var gv = L.validateGrantForm({ tier: $('dg-tier').value, days: $('dg-days').value, reason: 'x' });
      $('dlg-msg').textContent = gv.ok ? o.message(gv.value) : 'Choose a plan and a number of days (1 to 366).';
    } else $('dlg-msg').textContent = o.message;
  }
  function dlgSync() {
    dlgMessage();
    if (dlgOpts && dlgOpts.typeEmail) $('dlg-ok').disabled = !L.emailMatches($('dlg-type').value, dlgOpts.typeEmail);
  }
  /** Resolves null (cancelled) or {vals, body} after o.run succeeded; errors from o.run stay in the dialog. */
  function ask(o) {
    return new Promise(function (resolve) {
      dlgOpts = o;
      $('dlg-title').textContent = o.title;
      $('dlg-grant').hidden = !o.grant;
      $('dg-tier').value = 'solo'; $('dg-days').value = '30';
      $('dlg-reason-wrap').hidden = !o.reason;
      $('dlg-reason').value = '';
      $('dlg-type-wrap').hidden = !o.typeEmail;
      $('dlg-type').value = '';
      $('dlg-type-label').textContent = o.typeEmail ? 'Type ' + o.typeEmail + ' to confirm' : '';
      $('dlg-error').hidden = true;
      $('dlg-ok').textContent = o.okText || 'Confirm';
      $('dlg-ok').className = 'adm-btn ' + (o.danger ? 'adm-btn-danger' : 'adm-btn-primary');
      $('dlg-ok').disabled = false;
      $('dlg-cancel').disabled = false;
      dlgSync();
      dlgDone = function (val) { dlgDone = null; dlgOpts = null; if (dlg.open) dlg.close(); resolve(val); };
      if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
      (o.typeEmail ? $('dlg-type') : o.reason ? $('dlg-reason') : $('dlg-ok')).focus();
    });
  }
  $('dlg-cancel').addEventListener('click', function () { if (dlgDone && !busy.dlg) dlgDone(null); });
  dlg.addEventListener('cancel', function (ev) { ev.preventDefault(); if (dlgDone && !busy.dlg) dlgDone(null); }); // Esc
  Array.prototype.forEach.call(document.querySelectorAll('.adm-preset'), function (b) {
    b.addEventListener('click', function () { $('dg-days').value = b.getAttribute('data-days'); dlgSync(); });
  });
  $('dg-days').addEventListener('input', dlgSync);
  $('dg-tier').addEventListener('change', dlgSync);
  $('dlg-type').addEventListener('input', dlgSync);
  $('dlg-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var o = dlgOpts;
    if (!dlgDone || !o) return;
    function fail(msg) { $('dlg-error').textContent = msg; $('dlg-error').hidden = false; }
    var vals = {};
    if (o.grant) {
      var gv = L.validateGrantForm(dlgGrantValues());
      if (!gv.ok) { fail(Object.keys(gv.errors).map(function (k) { return gv.errors[k]; }).join(' ')); return; }
      vals = gv.value;
    } else if (o.reason) {
      var rv = L.validateReason($('dlg-reason').value);
      if (!rv.ok) { fail(rv.error); return; }
      vals = { reason: rv.reason };
    }
    if (o.typeEmail) {
      if (!L.emailMatches($('dlg-type').value, o.typeEmail)) { fail('Type the email exactly as shown.'); return; }
      vals.confirm_email = $('dlg-type').value.trim();
    }
    $('dlg-error').hidden = true;
    guarded('dlg', [$('dlg-ok'), $('dlg-cancel')], async function () {
      var r = await o.run(vals);
      if (r.status === -1) { if (dlgDone) dlgDone(null); return; }
      if (r.status === 401) { if (dlgDone) dlgDone(null); toSignin('Your session expired. Please sign in again.'); return; }
      if (r.status !== 200 || !r.body) { fail(L.adminErrorMessage(r.status, r.body)); return; }
      if (dlgDone) dlgDone({ vals: vals, body: r.body });
    });
  });

  // ---------- panel actions ----------
  function effText(body) {
    var e = (body && body.effective) || {};
    return L.tierLabel(e.plan) + (e.until ? ' until ' + L.formatDate(e.until) : '');
  }

  function onGrant(target) {
    return ask({
      title: 'Give plan to ' + target.email, grant: true, reason: true, okText: 'Give plan',
      message: function (g) { return L.grantConfirmText(target.email, g); },
      run: function (vals) { return callAdmin(L.grantBody(target.id, vals)); }
    }).then(function (res) {
      if (!res) return;
      setPanelStatus('Done. ' + target.email + ' now has ' + effText(res.body) + '.', 'ok');
      return refreshAfterChange(target.id);
    });
  }

  function onRevoke(g, btn) {
    if (!currentUser) return;
    var target = currentUser;
    guarded('revoke', [btn], async function () {
      var res = await ask({
        title: 'Revoke grant', reason: true, okText: 'Revoke', danger: true,
        message: 'Revoke the ' + L.tierLabel(g.tier) + ' grant for ' + target.email + ' (until ' + L.formatDate(g.ends_on) + ')? Any paid plan stays.',
        run: function (vals) { return callAdmin(L.revokeBody(g.id, vals.reason)); }
      });
      if (!res) return;
      setPanelStatus('Revoked. ' + target.email + ' is now on ' + effText(res.body) + '.', 'ok');
      await refreshAfterChange(target.id);
    });
  }

  function sessionsText(body) {
    var n = body && Number.isFinite(body.sessions_ended) ? body.sessions_ended : null;
    return n == null ? '' : ' (' + n + (n === 1 ? ' session' : ' sessions') + ' ended)';
  }
  var DONE_TEXT = {
    suspend: function (e, b) { return 'Suspended ' + e + '. They cannot sign in' + sessionsText(b) + '.'; },
    unsuspend: function (e) { return 'Unsuspended ' + e + '. They can sign in again.'; },
    sign_out_everywhere: function (e, b) { return 'Signed ' + e + ' out of every device' + sessionsText(b) + '.'; },
    send_password_reset: function (e) { return 'Password reset email sent to ' + e + '.'; }
  };
  function simpleAction(action, label, target) {
    return ask({
      title: label, reason: true, okText: label, danger: action === 'suspend',
      message: L.actionConfirmText(action, target.email),
      run: function (vals) { return callAdmin(L.userActionBody(action, target.id, vals.reason)); }
    }).then(function (res) {
      if (!res) return;
      setPanelStatus('Done. ' + DONE_TEXT[action](target.email, res.body), 'ok');
      return refreshAfterChange(target.id);
    });
  }

  // Two-step delete (batch 3): the dialog only SCHEDULES the deletion. After 24 hours "Delete now" removes the account.
  function onSchedule(target) {
    return ask({
      title: 'Schedule deletion', reason: true, typeEmail: target.email, okText: 'Schedule deletion', danger: true,
      message: L.scheduleDeleteText(target.email),
      run: function (vals) { return callAdmin(L.scheduleDeleteBody(target.id, vals.confirm_email, vals.reason)); }
    }).then(function (res) {
      if (!res) return;
      setPanelStatus('Deletion scheduled for ' + target.email + '. You can cancel it for the next 24 hours.', 'ok');
      loadPending();
      return refreshAfterChange(target.id);
    });
  }
  function onCancelDelete(target) {
    return ask({
      title: 'Cancel deletion', reason: true, okText: 'Cancel deletion',
      message: 'Cancel the scheduled deletion of ' + target.email + '? The account stays as it is.',
      run: function (vals) { return callAdmin(L.cancelDeleteBody(target.id, vals.reason)); }
    }).then(function (res) {
      if (!res) return;
      setStatus('Deletion of ' + target.email + ' cancelled.', 'ok');
      loadPending();
      if (!$('panel').hidden && currentUser && currentUser.id === target.id) return loadUser(target.id, true);
    });
  }
  function onDeleteNow(target) {
    return ask({
      title: 'Delete user now', reason: true, typeEmail: target.email, okText: 'Delete user', danger: true,
      message: L.deleteNowText(target.email),
      run: function (vals) { return callAdmin(L.deleteUserBody(target.id, vals.confirm_email, vals.reason)); }
    }).then(function (res) {
      if (!res) return;
      closePanel();
      setStatus('Deleted ' + target.email + '. The account is gone; payment records are kept.', 'ok');
      delete uState.selected[target.id];
      loadPending();
      return loadUsers();
    });
  }

  async function refreshAfterChange(userId) {
    await loadUser(userId, true);
    if (currentRoute() === 'users') await loadUsers();
  }

  // ---------- payments ----------
  var pState = { offset: 0 };
  var PAY_FIELDS = { q: 'p-q', status: 'p-status', plan: 'p-plan', from: 'p-from', to: 'p-to' };
  function payFilterNow() { return L.paymentFilter(readFilter(PAY_FIELDS)); }
  $('p-q').addEventListener('input', debounce(function () { pState.offset = 0; loadPayments(); }, 300));
  ['p-status', 'p-plan', 'p-from', 'p-to'].forEach(function (id) { $(id).addEventListener('change', function () { pState.offset = 0; loadPayments(); }); });
  $('form-payments').addEventListener('submit', function (ev) { ev.preventDefault(); pState.offset = 0; loadPayments(); });
  $('p-reset').addEventListener('click', function () { resetFields(PAY_FIELDS); pState.offset = 0; loadPayments(); });
  $('p-prev').addEventListener('click', function () { pState.offset = Math.max(0, pState.offset - L.PAGE_SIZE); loadPayments(); });
  $('p-next').addEventListener('click', function () { pState.offset += L.PAGE_SIZE; loadPayments(); });

  async function loadPayments() {
    var err = L.dateRangeError($('p-from').value, $('p-to').value);
    setErr('p-error', err);
    if (err) return;
    var mine = nextToken('pay');
    $('p-count').textContent = 'Loading...';
    var r = await callAdmin(L.listBody('list_payments', payFilterNow(), L.PAGE_SIZE, pState.offset));
    if (mine !== tokens.pay) return;
    if (adminFailed(r)) { $('p-count').textContent = ''; return; }
    var list = r.body.payments || [];
    var total = Number(r.body.total) || 0;
    var pi = L.pageInfo(total, pState.offset, list.length);
    $('p-count').textContent = L.formatCount(total) + (total === 1 ? ' payment' : ' payments') + ', captured total ' + L.formatMoney(Number(r.body.sum_paise) || 0, 'INR');
    $('p-range').textContent = pi.text;
    $('p-prev').disabled = !pi.hasPrev; $('p-next').disabled = !pi.hasNext;
    var tb = $('tbl-pay').tBodies[0];
    clear(tb);
    if (!list.length) tb.appendChild(el('tr', null, [el('td', { colspan: 7, 'class': 'adm-muted', text: 'No payments match these filters.' })]));
    list.forEach(function (p) {
      var who;
      if (p.user_id) { who = el('button', { type: 'button', 'class': 'adm-link adm-mono', text: p.email || p.user_id }); who.addEventListener('click', function () { openUser(p.user_id, who); }); }
      else who = el('span', { 'class': 'adm-muted', text: (p.email || 'Deleted user') });
      var st = p.refunded_at ? 'refunded ' + L.formatDate(p.refunded_at) : (p.status || '');
      var sb = el('span', { 'class': 'adm-badge ' + (p.status === 'captured' && !p.refunded_at ? 'adm-badge-active' : p.refunded_at || p.status === 'failed' ? 'adm-badge-bad' : 'adm-badge-off'), text: st });
      tb.appendChild(el('tr', null, [td(L.formatDateTime(p.created_at)), td(who), td(badge(p.plan)), td(L.formatMoney(p.amount, p.currency), 'adm-num'), td(sb), td(p.razorpay_payment_id, 'adm-mono'),
        td(el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Trace', 'aria-label': 'Trace payment ' + p.razorpay_payment_id, onclick: function (ev) { openTrace(p.razorpay_payment_id, ev.currentTarget); } }))]));
    });
  }
  $('p-export').addEventListener('click', function () {
    var err = L.dateRangeError($('p-from').value, $('p-to').value);
    if (err) { setErr('p-error', err); return; }
    guarded('export-pay', [$('p-export')], function () {
      return exportCsv({ action: 'list_payments', filter: payFilterNow(), key: 'payments', headers: L.PAYMENT_CSV_HEADERS, row: L.paymentCsvRow, file: 'benchpilot-payments' });
    });
  });

// ---------- user panel extras: timeline, notes, tags (admin v3, batch 2) ----------
  var xState = { uid: null, limit: L.TIMELINE_STEP, tags: [], saved: [] };

  function loadPanelExtras(uid) {
    xState.uid = uid; xState.limit = L.TIMELINE_STEP; xState.tags = []; xState.saved = [];
    setErr('tags-error', ''); setErr('notes-error', ''); setErr('timeline-error', '');
    $('notes-in').value = ''; $('tags-in').value = '';
    loadNotes(uid);
    loadTimeline(uid);
  }

  async function loadTimeline(uid) {
    var mine = nextToken('timeline');
    var r = await callAdmin(L.timelineBody(uid, xState.limit));
    if (mine !== tokens.timeline || xState.uid !== uid) return;
    if (r.status === -1) return;
    if (r.status !== 200 || !r.body) { setErr('timeline-error', L.adminErrorMessage(r.status, r.body)); return; }
    setErr('timeline-error', '');
    var v = L.timelineView(r.body, xState.limit);
    var ol = $('timeline-list');
    clear(ol);
    v.rows.forEach(function (row) {
      ol.appendChild(el('li', { 'class': 'adm-tl-item adm-tl-' + String(row.kind || '').replace(/[^a-z_]/g, '') }, [
        el('span', { 'class': 'adm-tl-icon', 'aria-hidden': 'true', text: row.icon }),
        el('span', { 'class': 'adm-tl-body' }, [
          el('strong', { text: row.label }), document.createTextNode(' ' + row.text), el('span', { 'class': 'adm-muted adm-tl-when', text: row.when })
        ])
      ]));
    });
    $('timeline-empty').hidden = v.rows.length > 0;
    $('timeline-more').hidden = !v.canMore;
    if (v.atMax) setErr('timeline-error', 'Showing the latest ' + L.TIMELINE_MAX + ' events.');
  }
  $('timeline-more').addEventListener('click', function () {
    if (!xState.uid) return;
    xState.limit = L.nextTimelineLimit(xState.limit);
    loadTimeline(xState.uid);
  });

  // tags
  function paintTags() {
    var host = $('tags-chips');
    clear(host);
    if (!xState.tags.length) host.appendChild(el('span', { 'class': 'adm-muted', text: 'No tags.' }));
    xState.tags.forEach(function (t) {
      var rm = el('button', { type: 'button', 'class': 'adm-chip-x', 'aria-label': 'Remove tag ' + t, text: '×' });
      rm.addEventListener('click', function () { xState.tags = xState.tags.filter(function (x) { return x !== t; }); paintTags(); });
      host.appendChild(el('span', { 'class': 'adm-badge adm-chip' }, [document.createTextNode(t + ' '), rm]));
    });
    $('tags-save').disabled = xState.tags.join('|') === xState.saved.join('|');
  }
  $('tags-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var raw = $('tags-in').value;
    if (!raw.trim()) return;
    var r = L.addTag(xState.tags, raw);
    if (!r.ok) { setErr('tags-error', r.error); return; }
    setErr('tags-error', '');
    xState.tags = r.tags; $('tags-in').value = '';
    paintTags();
  });
  $('tags-save').addEventListener('click', function () {
    var uid = xState.uid;
    if (!uid) return;
    guarded('tags', [$('tags-save'), $('tags-add')], async function () {
      var r = await callAdmin(L.setTagsBody(uid, xState.tags));
      if (r.status === -1) return;
      if (r.status !== 200 || !r.body) { setErr('tags-error', L.adminErrorMessage(r.status, r.body)); return; }
      if (xState.uid !== uid) return;
      setErr('tags-error', '');
      xState.tags = (r.body.tags || []).slice(); xState.saved = xState.tags.slice();
      paintTags();
      setPanelStatus('Tags saved.', 'ok');
      if (currentRoute() === 'users') loadUsers();
    });
  });

  // notes
  async function loadNotes(uid) {
    var mine = nextToken('notes');
    var r = await callAdmin(L.notesBody(uid));
    if (mine !== tokens.notes || xState.uid !== uid) return;
    if (r.status === -1) return;
    if (r.status !== 200 || !r.body) { setErr('notes-error', L.adminErrorMessage(r.status, r.body)); return; }
    xState.tags = (r.body.tags || []).slice(); xState.saved = xState.tags.slice();
    paintTags();
    var ul = $('notes-list');
    clear(ul);
    var notes = r.body.notes || [];
    $('notes-empty').hidden = notes.length > 0;
    notes.forEach(function (n) {
      var del = el('button', { type: 'button', 'class': 'adm-btn adm-btn-danger adm-btn-sm', text: 'Delete', 'aria-label': 'Delete this note' });
      del.addEventListener('click', function () { onDeleteNote(n, del); });
      ul.appendChild(el('li', { 'class': 'adm-note' }, [
        el('p', { 'class': 'adm-note-text', text: n.note }),
        el('div', { 'class': 'adm-row adm-tight' }, [el('span', { 'class': 'adm-muted', text: L.formatDateTime(n.created_at) + (n.created_by_email ? ' by ' + n.created_by_email : '') }), isOwner() ? del : null])
      ]));
    });
  }
  $('notes-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var uid = xState.uid;
    if (!uid) return;
    var v = L.validateNoteText($('notes-in').value);
    if (!v.ok) { setErr('notes-error', v.error); return; }
    setErr('notes-error', '');
    guarded('note-add', [$('notes-add')], async function () {
      var r = await callAdmin(L.addNoteBody(uid, v.value));
      if (r.status === -1) return;
      if (r.status !== 200 || !r.body) { setErr('notes-error', L.adminErrorMessage(r.status, r.body)); return; }
      if (xState.uid !== uid) return;
      $('notes-in').value = '';
      setPanelStatus('Note added.', 'ok');
      loadNotes(uid); loadTimeline(uid);
    });
  });
  function onDeleteNote(n, btn) {
    var uid = xState.uid;
    guarded('note-del', [btn], async function () {
      var res = await ask({
        title: 'Delete note', okText: 'Delete note', danger: true,
        message: 'Delete this note? This cannot be undone. The audit log keeps the fact that a note was deleted, not its text.',
        run: function () { return callAdmin(L.deleteNoteBody(n.id)); }
      });
      if (!res) return;
      setPanelStatus('Note deleted.', 'ok');
      if (xState.uid === uid) { loadNotes(uid); loadTimeline(uid); }
    });
  }

  // ---------- payment trace (1.6) ----------
  var traceOpener = null;
  function openTrace(ref, opener) {
    var v = L.validatePaymentRef(ref);
    if (!v.ok) { setErr('tr-error', v.error); return; }
    setErr('tr-error', '');
    traceOpener = opener || document.activeElement;
    var mine = nextToken('trace');
    $('trace-title').textContent = 'Payment trace';
    $('trace-sub').textContent = 'Loading...';
    clear($('trace-steps'));
    $('trace-empty').hidden = true;
    var d = $('trace-dlg');
    if (!d.open) { if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', ''); }
    $('trace-close').focus();
    callAdmin(L.paymentTraceBody(v.value)).then(function (r) {
      if (mine !== tokens.trace) return;
      if (r.status === -1) { closeTrace(); return; }
      if (r.status === 401) { closeTrace(); toSignin('Your session expired. Please sign in again.'); return; }
      if (r.status !== 200 || !r.body) { $('trace-sub').textContent = L.adminErrorMessage(r.status, r.body); return; }
      renderTrace(r.body, v.value);
    });
  }
  function renderTrace(t, ref) {
    var p = t.payment;
    $('trace-sub').textContent = p
      ? ref + ' - ' + L.formatMoney(p.amount, p.currency) + ' for ' + p.plan + (p.email ? ' (' + p.email + ')' : '')
      : ref;
    var ol = $('trace-steps');
    clear(ol);
    $('trace-empty').hidden = (t.steps || []).length > 0;
    (t.steps || []).forEach(function (st) {
      var m = L.traceMark(st.ok);
      ol.appendChild(el('li', { 'class': 'adm-tl-item' }, [
        el('span', { 'class': 'adm-badge ' + m.cls, 'aria-label': m.label, title: m.label, text: m.symbol }),
        el('span', { 'class': 'adm-tl-body' }, [
          el('strong', { text: st.label }), document.createTextNode(' ' + (st.text || '')),
          el('span', { 'class': 'adm-muted adm-tl-when', text: st.at ? L.formatDateTime(st.at) : 'no time recorded' })
        ])
      ]));
    });
  }
  function closeTrace() {
    nextToken('trace');
    var d = $('trace-dlg');
    if (d.open) d.close();
    if (traceOpener && document.body.contains(traceOpener)) traceOpener.focus();
    traceOpener = null;
  }
  $('trace-close').addEventListener('click', closeTrace);
  $('trace-dlg').addEventListener('cancel', function (ev) { ev.preventDefault(); closeTrace(); });
  $('form-trace').addEventListener('submit', function (ev) { ev.preventDefault(); openTrace($('tr-q').value, $('tr-go')); });

  // ---------- revenue (1.5) ----------
  setupToggle('tg-rev', 'tbl-wrap-rev');
  $('rev-days').addEventListener('change', function () { loadRevenue(); });
  $('rev-refresh').addEventListener('click', function () { loadRevenue(); });
  function revenueTable(tableId, rows, emptyText) {
    var tb = $(tableId).tBodies[0];
    clear(tb);
    if (!rows.length) { tb.appendChild(el('tr', null, [el('td', { colspan: 4, 'class': 'adm-muted', text: emptyText })])); return; }
    rows.forEach(function (x) {
      var c = L.revenueRow(x);
      var open = x.user_id ? el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Open user', 'aria-label': 'Open user ' + (x.email || '') }) : null;
      if (open) open.addEventListener('click', function () { openUser(x.user_id, open); });
      tb.appendChild(el('tr', null, [td(c[0], 'adm-mono'), td(c[1]), td(c[2]), td(open)]));
    });
  }
  async function loadRevenue() {
    loadCoupons(); // batch 4: the Coupons card sits on the Revenue page (owner only)
    var mine = nextToken('revenue');
    setErr('rev-error', '');
    var r = await callAdmin(L.revenueBody(Number($('rev-days').value)));
    if (mine !== tokens.revenue) return;
    if (adminFailed(r, 'rev-error')) return;
    var b = r.body;
    var kp = $('rev-kpis');
    clear(kp);
    L.revenueKpis(b).forEach(function (k) { kp.appendChild(kpi(k.label, k.value, k.sub)); });
    var daily = (b.revenue_by_day || []).map(function (d) { return { day: d.day, net: Number(d.net) || 0, gross: Number(d.gross) || 0, refunded: Number(d.refunded) || 0, payments: d.payments | 0 }; });
    barChart({
      host: $('chart-rev'), tableHost: $('tbl-wrap-rev'), cls: 'adm-bar-revenue',
      title: 'Net revenue per day', unit: 'revenue', days: daily,
      values: daily.map(function (d) { return Math.max(0, d.net); }),
      fmt: function (v) { return L.formatRupees(v); }, tickFmt: function (v) { return L.formatRupeesShort(v); },
      tableHead: ['Date', 'Net', 'Paid', 'Refunded', 'Payments'],
      tableRow: function (d) { return [L.formatDate(d.day), L.formatRupees(d.net), L.formatRupees(d.gross), L.formatRupees(d.refunded), L.formatCount(d.payments)]; }
    });
    var tot = b.totals || {};
    $('rev-note').textContent = 'Last ' + b.days + ' days: paid ' + L.formatRupees(tot.gross_paise) + ', refunded ' + L.formatRupees(tot.refunded_paise) + ', net ' + L.formatRupees(tot.net_paise) +
      '. A refund counts on the day it was made.' + (b.non_inr_payments ? ' ' + L.formatCount(b.non_inr_payments) + ' payment(s) in other currencies are not included.' : '');
    revenueTable('tbl-renew', b.renewals_7d || [], 'No paid plans end in the next 7 days.');
    revenueTable('tbl-expired', b.expired_30d || [], 'No paid plans expired and stayed expired in the last 30 days.');
  }

  // ---------- payment issues ----------
  var iToken = 0;
  $('issues-refresh').addEventListener('click', function () { loadIssues(); });

  async function loadIssues() {
    var mine = ++iToken;
    setErr('issues-error', '');
    $('issues-count').textContent = 'Loading...';
    var r = await callAdmin(L.paymentIssuesBody());
    if (mine !== iToken) return;
    if (adminFailed(r, 'issues-error')) { $('issues-count').textContent = ''; return; }
    var list = r.body.issues || [];
    var open = Number(r.body.open_count) || 0;
    var b = $('issues-badge');
    b.textContent = String(open);
    b.className = 'adm-badge ' + (open > 0 ? 'adm-badge-bad' : 'adm-badge-off');
    $('issues-count').textContent = L.issueCountText(open) + (open > list.length ? ' (showing the newest ' + list.length + ')' : '');
    var tb = $('tbl-issues').tBodies[0];
    clear(tb);
    if (!list.length) tb.appendChild(el('tr', null, [el('td', { colspan: 7, 'class': 'adm-muted', text: 'Nothing to look at.' })]));
    list.forEach(function (i) {
      var who;
      if (i.user_id) { who = el('button', { type: 'button', 'class': 'adm-link adm-mono', text: i.email || i.user_id }); who.addEventListener('click', function () { openUser(i.user_id, who); }); }
      else who = el('span', { 'class': 'adm-muted', text: i.email || 'Unknown user' });
      var btn = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Resolve' });
      btn.addEventListener('click', function () { onResolveIssue(i, btn); });
      tb.appendChild(el('tr', null, [
        td(L.formatDateTime(i.created_at)), td(i.razorpay_payment_id, 'adm-mono'), td(who), td(i.plan || '-'),
        td(i.amount == null ? '-' : L.formatMoney(i.amount, 'INR'), 'adm-num'),
        td(el('span', { 'class': 'adm-badge adm-badge-bad', text: L.issueReasonLabel(i.reason) })), td(btn)
      ]));
    });
  }

  function onResolveIssue(i, btn) {
    guarded('resolve-issue', [btn], async function () {
      var res = await ask({
        title: 'Resolve payment issue', reason: true, okText: 'Mark resolved',
        message: 'Payment ' + i.razorpay_payment_id + ' (' + L.issueReasonLabel(i.reason) + '). Write what you did, for example "Granted Pro 31 days" or "Refunded in Razorpay". This is kept in the audit log.',
        run: function (vals) { return callAdmin(L.resolveIssueBody(i.id, vals.reason)); }
      });
      if (!res) return;
      setStatus('Payment issue resolved.', 'ok');
      await loadIssues();
    });
  }

  // ---------- feedback (bug reports and ideas) ----------
  var fState = { offset: 0, rows: [], selected: {}, versionsSeen: '', links: {}, paint: {}, replies: {}, paintReply: {} };
  var FB_FIELDS = { kind: 'f-kind', status: 'f-status', version: 'f-version' };
  function feedbackFilterNow() { return L.feedbackFilter(readFilter(FB_FIELDS)); }
  ['f-kind', 'f-status', 'f-version'].forEach(function (id) { $(id).addEventListener('change', function () { fState.offset = 0; fState.selected = {}; loadFeedback(); }); });
  $('f-reset').addEventListener('click', function () { resetFields(FB_FIELDS); $('f-group').checked = false; fState.offset = 0; fState.selected = {}; loadFeedback(); });
  $('f-group').addEventListener('change', function () { loadFeedback(); });
  // "Group errors": the same error (numbers and ids stripped) counted once, newest first. Shown for Type = Any or Error.
  function syncGroupToggle() {
    var k = $('f-kind').value;
    var can = k === '' || k === 'error';
    $('f-group-wrap').hidden = !can;
    if (!can) $('f-group').checked = false;
    var on = can && $('f-group').checked;
    $('f-groups').hidden = !on;
    $('f-list').hidden = on;
    $('f-prev').parentNode.hidden = on;
    return on;
  }
  async function loadErrorGroups(mine) {
    $('f-count').textContent = 'Loading...';
    var r = await callAdmin(L.errorGroupsBody(30));
    if (mine !== tokens.feedback) return;
    if (adminFailed(r, 'f-error')) { $('f-count').textContent = ''; return; }
    var groups = r.body.groups || [];
    var linkIds = groups.map(function (g) { return g.newest_id; }).filter(function (x) { return x != null; });
    var linkMap = {};
    if (linkIds.length) {
      var lr = await callAdmin(L.feedbackLinksBody(linkIds));
      if (mine !== tokens.feedback) return;
      if (lr.status === 200 && lr.body) linkMap = L.linksById(lr.body);
    }
    $('f-count').textContent = L.formatCount(groups.length) + (groups.length === 1 ? ' kind of error' : ' kinds of error') + ', ' + L.formatCount(r.body.total_errors | 0) + ' reports in the last ' + (r.body.days | 0) + ' days';
    $('f-groups-note').textContent = 'Reports with the same message are counted once; numbers, ids and quoted text are ignored. Stack traces are not shown here: untick "Group errors" to read them.';
    var host = $('f-groups-table');
    clear(host);
    if (!groups.length) { host.appendChild(el('p', { 'class': 'adm-muted', text: 'No error reports in this period.' })); return; }
    host.appendChild(simpleTable(L.ERROR_GROUP_HEAD_LINKED, L.errorGroupRowsLinked(groups, linkMap)));
  }
  $('f-prev').addEventListener('click', function () { fState.offset = Math.max(0, fState.offset - L.PAGE_SIZE); fState.selected = {}; loadFeedback(); });
  $('f-next').addEventListener('click', function () { fState.offset += L.PAGE_SIZE; fState.selected = {}; loadFeedback(); });
  $('f-all').addEventListener('change', function () {
    var on = $('f-all').checked;
    fState.rows.forEach(function (r) { if (on) fState.selected[r.id] = true; else delete fState.selected[r.id]; });
    Array.prototype.forEach.call($('f-list').querySelectorAll('input[data-fb-select]'), function (c) { c.checked = on; });
    updateFeedbackCopy();
  });

  function selectedFeedback() { return fState.rows.filter(function (r) { return fState.selected[r.id]; }); }
  function updateFeedbackCopy() {
    var n = selectedFeedback().length;
    $('f-copy').textContent = 'Copy for Claude (' + n + ')';
    $('f-copy').disabled = n === 0;
  }
  /** Clipboard with a fallback for browsers that refuse the async API. Text only: no screenshot ever goes in. */
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* fall through */ }
    try {
      var ta = el('textarea', { 'class': 'adm-sr', 'aria-hidden': 'true' });
      ta.value = text; document.body.appendChild(ta); ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e2) { return false; }
  }
  $('f-copy').addEventListener('click', async function () {
    var picked = selectedFeedback();
    if (!picked.length) return;
    var ok = await copyText(L.feedbackBatchText(picked));
    setStatus(ok ? 'Copied ' + picked.length + (picked.length === 1 ? ' report' : ' reports') + ' as plain text (no screenshots).' : 'Could not copy. Select the text and copy it by hand.', ok ? 'ok' : 'err');
  });
  $('f-purge').addEventListener('click', function () {
    var btn = $('f-purge');
    guarded('purge-feedback', [btn], async function () {
      var res = await ask({
        title: 'Delete old reports', okText: 'Delete',
        message: 'Permanently delete every report (and its screenshot) older than 12 months. This follows the retention promise in the privacy policy and cannot be undone.',
        run: function () { return callAdmin(L.purgeFeedbackBody()); }
      });
      if (!res) return;
      var out = res.body;
      setStatus('Deleted ' + (Number(out.deleted) || 0) + ' old reports' + (out.files_failed ? ' (some screenshot files could not be removed; run it again)' : '') + '.', out.files_failed ? 'err' : 'ok');
      fState.offset = 0;
      await loadFeedback();
    });
  });

  function fillVersions(list) {
    var sel = $('f-version');
    var key = (list || []).join('|');
    if (key === fState.versionsSeen) return;
    fState.versionsSeen = key;
    var cur = sel.value;
    while (sel.options.length > 1) sel.remove(1);
    (list || []).forEach(function (v) { sel.appendChild(el('option', { value: v, text: v })); });
    sel.value = (list || []).indexOf(cur) >= 0 ? cur : '';
  }

  async function loadFeedback() {
    var mine = nextToken('feedback');
    setErr('f-error', '');
    if (syncGroupToggle()) { loadErrorGroups(mine); return; }
    $('f-count').textContent = 'Loading...';
    var r = await callAdmin(L.feedbackBody(feedbackFilterNow(), L.PAGE_SIZE, fState.offset));
    if (mine !== tokens.feedback) return;
    if (adminFailed(r, 'f-error')) { $('f-count').textContent = ''; return; }
    var list = r.body.rows || [];
    var total = Number(r.body.total) || 0;
    var counts = r.body.counts || {};
    var pi = L.pageInfo(total, fState.offset, list.length);
    fState.rows = list;
    fillVersions(r.body.versions || []);
    $('f-count').textContent = L.formatCount(total) + (total === 1 ? ' report' : ' reports') + ' (' + L.formatCount(Number(counts.new) || 0) + ' new)';
    $('f-range').textContent = pi.text;
    $('f-prev').disabled = !pi.hasPrev; $('f-next').disabled = !pi.hasNext;
    $('f-all').checked = false;
    var box = $('f-list');
    clear(box);
    if (!list.length) box.appendChild(el('p', { 'class': 'adm-card adm-muted', text: 'No reports match these filters.' }));
    fState.paint = {}; fState.paintReply = {};
    list.forEach(function (rep) { box.appendChild(feedbackCard(rep)); });
    updateFeedbackCopy();
    loadFeedbackLinks(list, mine);
    loadFeedbackReplies(list, mine);
  }
  // The to-do links of the reports on screen (batch 3). Separate call: the list never waits on it or breaks without it.
  async function loadFeedbackLinks(list, mine) {
    if (!list.length) return;
    var r = await callAdmin(L.feedbackLinksBody(list.map(function (x) { return x.id; })));
    if (mine !== tokens.feedback || r.status !== 200 || !r.body) return;
    fState.links = L.linksById(r.body);
    list.forEach(function (x) { if (fState.paint[x.id]) fState.paint[x.id](fState.links[x.id] || null); });
  }

  function feedbackCard(rep) {
    var card = el('article', { 'class': 'adm-card adm-fb', 'aria-label': 'Report ' + rep.id });
    var pick = el('input', { type: 'checkbox', 'data-fb-select': '1', 'aria-label': 'Select report ' + rep.id });
    pick.checked = !!fState.selected[rep.id];
    pick.addEventListener('change', function () { if (pick.checked) fState.selected[rep.id] = true; else delete fState.selected[rep.id]; updateFeedbackCopy(); });
    var statusBadgeEl = el('span', { 'class': 'adm-badge adm-badge-' + rep.status, text: L.feedbackStatusLabel(rep.status) });
    var head = el('div', { 'class': 'adm-fb-head' }, [
      pick,
      el('strong', { text: '#' + rep.id }),
      el('span', { 'class': 'adm-badge adm-badge-' + (rep.kind === 'idea' ? 'idea' : 'bug'), text: L.feedbackKindLabel(rep.kind) }),
      statusBadgeEl,
      el('span', { 'class': 'adm-muted', text: L.formatDateTime(rep.created_at) }),
      rep.user_id ? null : el('span', { 'class': 'adm-muted', text: '(anonymous)' })
    ]);
    if (rep.user_id) {
      var who = el('button', { type: 'button', 'class': 'adm-link adm-mono', text: rep.email || rep.user_id });
      who.addEventListener('click', function () { openUser(rep.user_id, who); });
      head.appendChild(who);
    }
    card.appendChild(head);
    card.appendChild(el('p', { 'class': 'adm-fb-msg', text: rep.message }));
    var summary = L.feedbackContextSummary(rep.context);
    if (summary) card.appendChild(el('p', { 'class': 'adm-fb-ctx', text: summary }));
    if (rep.kind === 'error' && rep.context && typeof rep.context.stack === 'string') card.appendChild(el('pre', { 'class': 'adm-fb-ctx adm-mono', text: rep.context.stack }));

    if (rep.screenshot_path && isOwner()) {
      // Loaded on click: every view of a screenshot is logged in the audit log, so thumbnails are not fetched in bulk.
      var shotBox = el('div', { 'class': 'adm-fb-shot' });
      var showBtn = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Show screenshot' });
      showBtn.addEventListener('click', function () {
        guarded('shot-' + rep.id, [showBtn], async function () {
          var res = await callAdmin(L.feedbackScreenshotBody(rep.id));
          if (adminFailed(res)) return;
          var url = L.safeScreenshotUrl(res.body.url);
          if (!url) { setStatus('The screenshot link was not valid.', 'err'); return; }
          var img = el('img', { 'class': 'adm-fb-thumb', alt: 'Screenshot attached to report ' + rep.id, src: url, referrerpolicy: 'no-referrer' });
          var open = el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: 'Open full size (link works for 5 minutes)' });
          clear(shotBox);
          shotBox.appendChild(img);
          shotBox.appendChild(open);
        });
      });
      shotBox.appendChild(showBtn);
      card.appendChild(shotBox);
    }

    var note = el('input', { type: 'text', maxlength: String(L.MAX_FEEDBACK_NOTE), placeholder: 'Note (optional)', 'aria-label': 'Admin note for report ' + rep.id });
    note.value = rep.admin_note || '';
    var actions = el('div', { 'class': 'adm-fb-actions', role: 'group', 'aria-label': 'Status' });
    var buttons = [];
    L.FEEDBACK_STATUSES.forEach(function (st) {
      var b = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm adm-fb-status', 'aria-pressed': rep.status === st ? 'true' : 'false', text: L.feedbackStatusLabel(st) });
      b.addEventListener('click', function () {
        var body = L.feedbackUpdateBody(rep.id, st, note.value);
        if (!body) { setStatus('The note is too long or has invalid characters.', 'err'); return; }
        guarded('fb-' + rep.id, buttons, async function () {
          var res = await callAdmin(body);
          if (adminFailed(res)) return;
          rep.status = res.body.status; rep.admin_note = res.body.admin_note;
          statusBadgeEl.className = 'adm-badge adm-badge-' + rep.status;
          statusBadgeEl.textContent = L.feedbackStatusLabel(rep.status);
          buttons.forEach(function (x, i) { x.setAttribute('aria-pressed', L.FEEDBACK_STATUSES[i] === rep.status ? 'true' : 'false'); });
          setStatus('Report #' + rep.id + ' marked ' + L.feedbackStatusLabel(rep.status) + '.', 'ok');
        });
      });
      buttons.push(b);
      actions.appendChild(b);
    });
    actions.appendChild(note);
    card.appendChild(actions);

    // to-do link: a chip ("K26 · fixed in 1.21.2") and a small editor (two inputs + Save) in the card
    var chip = el('span', { 'class': 'adm-badge adm-chip' });
    chip.hidden = true;
    var linkBox = el('div', { 'class': 'adm-fb-link' }, [chip]);
    var editBtn = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Link to to-do', 'aria-expanded': 'false' });
    var refIn = el('input', { type: 'text', maxlength: '8', autocomplete: 'off', placeholder: 'K26' });
    var fixIn = el('input', { type: 'text', maxlength: '20', autocomplete: 'off', placeholder: '1.21.2' });
    var saveBtn = el('button', { type: 'submit', 'class': 'adm-btn adm-btn-primary adm-btn-sm', text: 'Save link' });
    var linkErr = el('p', { 'class': 'adm-err', role: 'alert' });
    linkErr.hidden = true;
    var form = el('form', { 'class': 'adm-fb-link-form', novalidate: '' }, [
      el('label', null, ['To-do number', refIn]), el('label', null, ['Fixed in version', fixIn]), saveBtn, linkErr]);
    form.hidden = true;
    var current = null;
    fState.paint[rep.id] = function (link) {
      current = link;
      var t = L.linkChipText(link);
      chip.textContent = t; chip.hidden = !t;
    };
    editBtn.addEventListener('click', function () {
      form.hidden = !form.hidden;
      editBtn.setAttribute('aria-expanded', form.hidden ? 'false' : 'true');
      if (!form.hidden) { refIn.value = (current && current.todo_ref) || ''; fixIn.value = (current && current.fixed_in) || ''; linkErr.hidden = true; refIn.focus(); }
    });
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var v = L.validateLinkForm({ todo_ref: refIn.value, fixed_in: fixIn.value });
      if (!v.ok) { linkErr.textContent = Object.keys(v.errors).map(function (k) { return v.errors[k]; }).join(' '); linkErr.hidden = false; return; }
      linkErr.hidden = true;
      guarded('link-' + rep.id, [saveBtn], async function () {
        var res = await callAdmin(L.setFeedbackLinkBody(rep.id, v.value.todo_ref, v.value.fixed_in));
        if (res.status === -1) return;
        if (res.status !== 200 || !res.body) { linkErr.textContent = L.adminErrorMessage(res.status, res.body); linkErr.hidden = false; return; }
        var link = res.body.removed ? null : { feedback_id: rep.id, todo_ref: res.body.todo_ref, fixed_in: res.body.fixed_in };
        fState.links[rep.id] = link;
        fState.paint[rep.id](link);
        form.hidden = true; editBtn.setAttribute('aria-expanded', 'false');
        setStatus(link ? 'Report #' + rep.id + ' linked: ' + L.linkChipText(link) + '.' : 'Link removed from report #' + rep.id + '.', 'ok');
      });
    });
    linkBox.appendChild(editBtn);
    card.appendChild(linkBox);
    card.appendChild(form);
    fState.paint[rep.id](fState.links[rep.id] || null);
    if (L.canReply(rep)) card.appendChild(replyBox(rep)); // batch 4: reply by email (needs an account; error reports have none)
    return card;
  }

  // ---------- data requests (admin v3, batch 3; India's DPDP Act: 30 days to answer) ----------
  function downloadJson(filename, obj) {
    var blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = el('a', { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }
  async function loadDataRequests() {
    var mine = nextToken('data');
    if (!$('dr-received').value) $('dr-received').value = L.istToday(Date.now());
    $('dr-count').textContent = 'Loading...';
    var r = await callAdmin(L.listDataRequestsBody($('dr-status').value));
    if (mine !== tokens.data) return;
    if (adminFailed(r, 'dr-error')) { $('dr-count').textContent = ''; return; }
    var rows = r.body.rows || [];
    var open = rows.filter(function (x) { return x.status === 'open'; }).length;
    var late = rows.filter(function (x) { return x.overdue || L.dataRequestOverdue(x, Date.now()); }).length;
    $('dr-count').textContent = L.formatCount(rows.length) + (rows.length === 1 ? ' request' : ' requests') + ', ' + L.formatCount(open) + ' open' + (late ? ', ' + L.formatCount(late) + ' overdue' : '');
    var tb = $('tbl-dr').tBodies[0];
    clear(tb);
    if (!rows.length) tb.appendChild(el('tr', null, [el('td', { colspan: 8, 'class': 'adm-muted', text: 'No requests here.' })]));
    rows.forEach(function (x) { tb.appendChild(dataRequestRow(x)); });
  }
  function dataRequestRow(x) {
    var overdue = x.overdue === true || L.dataRequestOverdue(x, Date.now());
    var who;
    if (x.user_id) { who = el('button', { type: 'button', 'class': 'adm-link adm-mono', text: x.email }); who.addEventListener('click', function () { openUser(x.user_id, who); }); }
    else who = el('span', { 'class': 'adm-mono', text: x.email + ' (no account)' });
    var left = L.dataRequestDaysLeft(x, Date.now());
    var due = L.formatDate(x.due_by || L.dataRequestDue(x.received_at));
    var dueCell = el('span', null, [due]);
    if (x.status === 'open' && !isNaN(left)) dueCell.appendChild(el('span', { 'class': overdue ? 'adm-od' : 'adm-muted', text: overdue ? ' (' + (-left) + (left === -1 ? ' day late)' : ' days late)') : ' (' + left + (left === 1 ? ' day left)' : ' days left)') }));
    var st = el('span', { 'class': 'adm-badge ' + (x.status === 'done' ? 'adm-badge-active' : overdue ? 'adm-badge-bad' : 'adm-badge-off'), text: (overdue ? 'Overdue' : x.status === 'open' ? 'Open' : x.status === 'done' ? 'Done' : 'Rejected') });
    var acts = el('span', { 'class': 'adm-actions' });
    function setBtn(label, status, cls) {
      var b = el('button', { type: 'button', 'class': 'adm-btn adm-btn-sm ' + cls, text: label, 'aria-label': label + ': request ' + x.id });
      b.addEventListener('click', function () {
        guarded('dr-' + x.id, [b], async function () {
          var res = await ask({ title: label, message: label + ' for ' + x.email + ' (' + L.dataKindLabel(x.kind) + ')?', okText: label, run: function () { return callAdmin(L.updateDataRequestBody(x.id, status)); } });
          if (!res) return;
          setStatus('Request ' + x.id + ' ' + (status === 'done' ? 'marked done' : status === 'rejected' ? 'rejected' : 'reopened') + '.', 'ok');
          loadDataRequests();
        });
      });
      acts.appendChild(b);
    }
    if (!isOwner()) { /* support: can log requests, not change their status */ } else if (x.status === 'open') { setBtn('Mark done', 'done', 'adm-btn-primary'); setBtn('Reject', 'rejected', 'adm-btn-ghost'); } else setBtn('Reopen', 'open', 'adm-btn-ghost');
    if (x.kind === 'export' && x.user_id && isOwner()) {
      var dl = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Download export', 'aria-label': 'Download the data export for ' + x.email });
      dl.addEventListener('click', function () {
        guarded('dr-export-' + x.id, [dl], async function () {
          var res = await callAdmin(L.exportUserBody(x.user_id));
          if (adminFailed(res)) return;
          downloadJson(L.exportFilename(Date.now()), res.body.bundle);
          setStatus('Export downloaded. Send it to ' + x.email + ', then mark the request done.', 'ok');
        });
      });
      acts.appendChild(dl);
    }
    if (x.kind === 'delete' && x.user_id) {
      var ou = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Open user', 'aria-label': 'Open the account of ' + x.email });
      ou.addEventListener('click', function () { openUser(x.user_id, ou); });
      acts.appendChild(ou);
    }
    return el('tr', overdue ? { 'class': 'adm-overdue' } : null, [td(L.formatDate(x.received_at)), td(dueCell), td(who), td(L.dataKindLabel(x.kind)), td(L.dataChannelLabel(x.channel)), td(st), td(x.note || ''), td(acts)]);
  }
  $('dr-status').addEventListener('change', function () { loadDataRequests(); });
  $('dr-refresh').addEventListener('click', function () { loadDataRequests(); });
  $('form-dr-filter').addEventListener('submit', function (ev) { ev.preventDefault(); loadDataRequests(); });
  $('form-dr-add').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var v = L.validateDataRequestForm({ email: $('dr-email').value, kind: $('dr-kind').value, channel: $('dr-channel').value, received_on: $('dr-received').value, note: $('dr-note').value }, Date.now());
    if (!v.ok) { setErr('dr-error', Object.keys(v.errors).map(function (k) { return v.errors[k]; }).join(' ')); return; }
    setErr('dr-error', '');
    guarded('dr-add', [$('dr-add')], async function () {
      var r = await callAdmin(L.addDataRequestBody(v.value));
      if (adminFailed(r, 'dr-error')) return;
      $('dr-email').value = ''; $('dr-note').value = '';
      setStatus('Request added' + (r.body.user_id ? ' and linked to the account.' : '. No account uses that email.'), 'ok');
      loadDataRequests();
    });
  });

  // ---------- audit log ----------
  var aState = { offset: 0 };
  var AUD_FIELDS = { action: 'a-action', from: 'a-from', to: 'a-to' };
  function auditFilterNow() { return L.auditFilter(readFilter(AUD_FIELDS)); }
  $('a-action').addEventListener('input', debounce(function () { aState.offset = 0; loadAudit(); }, 300));
  ['a-from', 'a-to'].forEach(function (id) { $(id).addEventListener('change', function () { aState.offset = 0; loadAudit(); }); });
  $('form-audit').addEventListener('submit', function (ev) { ev.preventDefault(); aState.offset = 0; loadAudit(); });
  $('a-reset').addEventListener('click', function () { resetFields(AUD_FIELDS); aState.offset = 0; loadAudit(); });
  $('a-prev').addEventListener('click', function () { aState.offset = Math.max(0, aState.offset - L.PAGE_SIZE); loadAudit(); });
  $('a-next').addEventListener('click', function () { aState.offset += L.PAGE_SIZE; loadAudit(); });

  function jsonText(v) {
    if (v == null) return '(none)';
    try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); }
  }

  async function loadAudit() {
    var err = L.dateRangeError($('a-from').value, $('a-to').value);
    setErr('a-error', err);
    if (err) return;
    var mine = nextToken('audit');
    $('a-count').textContent = 'Loading...';
    var r = await callAdmin(L.listBody('list_audit', auditFilterNow(), L.PAGE_SIZE, aState.offset));
    if (mine !== tokens.audit) return;
    if (adminFailed(r)) { $('a-count').textContent = ''; return; }
    var list = r.body.rows || [];
    var total = Number(r.body.total) || 0;
    var pi = L.pageInfo(total, aState.offset, list.length);
    $('a-count').textContent = L.formatCount(total) + (total === 1 ? ' action' : ' actions');
    $('a-range').textContent = pi.text;
    $('a-prev').disabled = !pi.hasPrev; $('a-next').disabled = !pi.hasNext;
    var tb = $('tbl-audit').tBodies[0];
    clear(tb);
    if (!list.length) tb.appendChild(el('tr', null, [el('td', { colspan: 6, 'class': 'adm-muted', text: 'No admin actions match these filters.' })]));
    list.forEach(function (a, i) {
      var detailId = 'aud-detail-' + i;
      var tr = el('tr');
      var detail = el('tr', { 'class': 'adm-detail-row', id: detailId, hidden: '' });
      var tog = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Details', 'aria-expanded': 'false', 'aria-controls': detailId });
      tog.addEventListener('click', function () {
        var open = detail.hidden;
        detail.hidden = !open;
        tog.setAttribute('aria-expanded', open ? 'true' : 'false');
        tog.textContent = open ? 'Hide' : 'Details';
      });
      var target;
      if (a.target_user) { target = el('button', { type: 'button', 'class': 'adm-link adm-mono', text: a.target_email || a.target_user }); target.addEventListener('click', function () { openUser(a.target_user, target); }); }
      else target = a.target_email || '-';
      [td(L.formatDateTime(a.at)), td(a.actor_email), td(a.action, 'adm-mono'), td(target), td(a.reason), td(tog)].forEach(function (c) { tr.appendChild(c); });
      var grid = el('div', { 'class': 'adm-detail-grid' }, [
        el('div', null, [el('h4', { text: 'Before' }), el('pre', { 'class': 'adm-json', text: jsonText(a.before) })]),
        el('div', null, [el('h4', { text: 'After' }), el('pre', { 'class': 'adm-json', text: jsonText(a.after) })])
      ]);
      detail.appendChild(el('td', { colspan: 6 }, [grid]));
      tb.appendChild(tr);
      tb.appendChild(detail);
    });
  }

  // ---------- teams: scorecard (S6) ----------
  var tState = { rows: [], sort: { key: 'weekly_active', dir: 'desc' } };
  $('t-refresh').addEventListener('click', function () { loadTeams(); });

  function paintTeams() {
    var head = $('t-head');
    clear(head);
    L.SCORECARD_COLUMNS.forEach(function (c) {
      var on = tState.sort.key === c.key;
      var th = el('th', { scope: 'col', 'class': c.type === 'num' ? 'adm-num' : '', 'aria-sort': on ? (tState.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none' });
      var b = el('button', { type: 'button', 'class': 'adm-link adm-sort', text: c.label + (on ? (tState.sort.dir === 'asc' ? ' ↑' : ' ↓') : '') });
      b.addEventListener('click', function () { tState.sort = L.nextSort(tState.sort, c.key); paintTeams(); });
      th.appendChild(b);
      head.appendChild(th);
    });
    var tb = $('tbl-teams').tBodies[0];
    clear(tb);
    var rows = L.sortScorecard(tState.rows, tState.sort.key, tState.sort.dir);
    if (!rows.length) tb.appendChild(el('tr', null, [el('td', { colspan: L.SCORECARD_COLUMNS.length, 'class': 'adm-muted', text: 'No teams yet.' })]));
    rows.forEach(function (t) {
      var name = el('span', null, [el('strong', { text: t.name || '-' }), el('br'), el('span', { 'class': 'adm-muted', text: t.owner_email || '' })]);
      var inbox = L.formatCount(t.inbox_received_week) + ' (' + L.formatCount(t.inbox_handled_week) + ')' + (t.inbox_addresses ? '' : ' - no address');
      var tr = el('tr', null, [
        td(name), td(t.tier || '-'), td(t.state || '-'), td(t.days_left == null ? '-' : t.days_left, 'adm-num'),
        td(L.formatCount(t.members), 'adm-num'), td(L.formatCount(t.weekly_active), 'adm-num'),
        td(L.formatCount(t.requirements_week), 'adm-num'), td(L.formatCount(t.submissions_week), 'adm-num'),
        td(L.formatCount(t.guard_warned_week), 'adm-num'), td(L.formatCount(t.guard_overrides_week), 'adm-num'),
        td(inbox, 'adm-num'), td(t.last_report_on ? L.formatDate(t.last_report_on) : 'Never')
      ]);
      tb.appendChild(tr);
    });
  }

  async function loadTeams() {
    var mine = nextToken('teams');
    setErr('t-error', '');
    $('t-summary').textContent = 'Loading...';
    var r = await callAdmin(L.scorecardBody());
    if (mine !== tokens.teams) return;
    if (adminFailed(r, 't-error')) { $('t-summary').textContent = ''; return; }
    tState.rows = Array.isArray(r.body.teams) ? r.body.teams : [];
    var tot = L.scorecardTotals(tState.rows);
    $('t-summary').textContent = L.formatCount(tot.teams) + ' teams, ' + L.formatCount(tot.active_teams) + ' active this week, '
      + L.formatCount(tot.pilots) + ' on a pilot. ' + L.formatCount(tot.submissions_week) + ' submissions and '
      + L.formatCount(tot.guard_warned_week) + ' guard warnings in 7 days.';
    paintTeams();
  }

  // ---------- remote config (S7) ----------
  var rState = null;
  function metaText(m) {
    return m && m.updated_at ? 'Last changed ' + L.formatDateTime(m.updated_at) + (m.updated_by_email ? ' by ' + m.updated_by_email : '') : 'Never set.';
  }
  function paintRemote() {
    var box = $('r-features');
    clear(box);
    L.REMOTE_FEATURES.forEach(function (n) {
      var cb = el('input', { type: 'checkbox', id: 'r-f-' + n, value: n });
      cb.checked = rState.features[n] === false;
      box.appendChild(el('label', { 'class': 'adm-inline', 'for': 'r-f-' + n }, [cb, ' Switch off "' + n + '"']));
    });
    $('r-features-meta').textContent = metaText(rState.meta.features);
    $('r-ann-meta').textContent = metaText(rState.meta.announcements);
    var list = $('r-ann-list');
    clear(list);
    var today = L.istToday(Date.now());
    if (!rState.announcements.length) list.appendChild(el('li', { 'class': 'adm-muted', text: 'No announcements.' }));
    rState.announcements.forEach(function (a) {
      var rm = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Remove' });
      rm.addEventListener('click', function () {
        var reason = L.normaliseReason($('r-ann-reason').value);
        if (!reason) { setErr('r-error', 'Write a reason in the announcement form first.'); $('r-ann-reason').focus(); return; }
        saveRemote('announcements', rState.announcements.filter(function (x) { return x.id !== a.id; }), reason, [rm]);
      });
      list.appendChild(el('li', null, [
        el('strong', { text: L.announcementStatus(a, today) + ' (' + a.severity + '), ' + a.starts_on + ' to ' + a.ends_on + ': ' }),
        a.text, a.link ? ' [' + a.link + ']' : '', a.dismissible ? '' : ' (cannot be dismissed) ', ' ', rm
      ]));
    });
    $('r-ann-add').disabled = rState.announcements.length >= L.MAX_ANNOUNCEMENTS;
    $('r-min-version').value = (rState.min_version && rState.min_version.version) || '';
    $('r-min-meta').textContent = metaText(rState.meta.min_version);
  }
  async function loadRemote() {
    var mine = nextToken('remote');
    setErr('r-error', '');
    var r = await callAdmin(L.remoteConfigBody());
    if (mine !== tokens.remote) return;
    if (adminFailed(r, 'r-error')) return;
    rState = L.remoteState(r.body.rows);
    if (!$('r-ann-start').value) $('r-ann-start').value = L.istToday(Date.now());
    if (!$('r-ann-end').value) $('r-ann-end').value = L.addDays(L.istToday(Date.now()), 7);
    paintRemote();
  }
  function saveRemote(key, value, reason, buttons) {
    return guarded('remote-' + key, buttons, async function () {
      setErr('r-error', '');
      var r = await callAdmin(L.setRemoteBody(key, value, reason));
      if (adminFailed(r, 'r-error')) return false;
      setStatus('Saved. The extension picks it up on its next account check.', 'ok');
      await loadRemote();
      return true;
    });
  }
  $('form-r-features').addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (!rState) return;
    var reason = L.normaliseReason($('r-features-reason').value);
    if (!reason) { setErr('r-error', 'Write a reason.'); return; }
    var off = L.REMOTE_FEATURES.filter(function (n) { return $('r-f-' + n).checked; });
    saveRemote('features', L.featuresValue(off), reason, [$('r-features-save')]).then(function (ok) { if (ok) $('r-features-reason').value = ''; });
  });
  $('form-r-ann').addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (!rState) return;
    var reason = L.normaliseReason($('r-ann-reason').value);
    if (!reason) { setErr('r-error', 'Write a reason.'); return; }
    if (rState.announcements.length >= L.MAX_ANNOUNCEMENTS) { setErr('r-error', 'At most ' + L.MAX_ANNOUNCEMENTS + ' announcements. Remove one first.'); return; }
    var v = L.validateAnnouncement({
      id: L.newAnnouncementId(Date.now()), text: $('r-ann-text').value, link: $('r-ann-link').value, severity: $('r-ann-sev').value,
      starts_on: $('r-ann-start').value, ends_on: $('r-ann-end').value, dismissible: $('r-ann-dismiss').checked
    });
    if (!v.ok) { setErr('r-error', v.error); return; }
    saveRemote('announcements', rState.announcements.concat([v.value]), reason, [$('r-ann-add')]).then(function (ok) {
      if (ok) { $('r-ann-text').value = ''; $('r-ann-link').value = ''; $('r-ann-reason').value = ''; }
    });
  });
  $('form-r-min').addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (!rState) return;
    var reason = L.normaliseReason($('r-min-reason').value);
    if (!reason) { setErr('r-error', 'Write a reason.'); return; }
    var v = L.validateMinVersion($('r-min-version').value);
    if (!v.ok) { setErr('r-error', v.error); return; }
    saveRemote('min_version', v.value, reason, [$('r-min-save')]).then(function (ok) { if (ok) $('r-min-reason').value = ''; });
  });

  // ---------- settings ----------
  async function loadSettings() {
    var mine = nextToken('settings');
    var dl = $('set-account');
    clear(dl);
    function row(k, v) { dl.appendChild(el('dt', { text: k })); dl.appendChild(el('dd', { text: v })); }
    var s = loadSession();
    row('Admin email', (s && s.email) || '-');
    row('Session level', s ? (L.tokenAal(s.access_token) === 'aal2' ? 'aal2 (signed in with authenticator code)' : 'aal1 (password only)') : '-');
    var token = await freshToken();
    if (!token) return;
    var u = await authCall('/auth/v1/user', 'GET', token);
    if (mine !== tokens.settings) return;
    if (u.status === 200 && u.body) {
      var f = L.pickFactors(u.body);
      row('Two-step verification', f.verified ? 'On: authenticator app verified' : 'Not set up');
      row('Server rule', REQUIRE_MFA ? 'Admin actions need the authenticator code (aal2)' : 'Authenticator code not enforced');
    } else row('Two-step verification', 'Could not check (' + L.authErrorMessage(u.status, u.body) + ')');
    if (isOwner()) { loadSessions(mine); loadPolicy(); loadRoles(); }
  }

  // admin sign-in history (batch 3): when, who, IP, browser. The browser string is shortened for reading.
  async function loadSessions(mine) {
    setErr('sessions-error', '');
    var r = await callAdmin(L.adminSessionsBody(50));
    if (mine !== tokens.settings) return;
    var host = $('sessions-table');
    clear(host);
    if (adminFailed(r, 'sessions-error')) return;
    var rows = r.body.rows || [];
    if (!rows.length) { host.appendChild(el('p', { 'class': 'adm-muted', text: 'No sign-ins recorded yet.' })); return; }
    host.appendChild(simpleTable(L.SESSION_HEAD, L.sessionRows(rows)));
  }

  // privacy policy versions (batch 3): the "Last updated" dates; consent is derived from the sign-up date
  async function loadPolicy() {
    var mine = nextToken('policy');
    setErr('policy-error', '');
    var r = await callAdmin(L.policyVersionsBody());
    if (mine !== tokens.policy) return;
    var host = $('policy-table');
    clear(host);
    if (adminFailed(r, 'policy-error')) return;
    host.appendChild(simpleTable(L.POLICY_HEAD, L.policyRows(r.body.versions || [], r.body.current)));
  }
  $('policy-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var v = L.validatePolicyForm({ version: $('pv-version').value, effective_from: $('pv-from').value, url: $('pv-url').value, summary: $('pv-summary').value });
    if (!v.ok) { setErr('policy-error', Object.keys(v.errors).map(function (k) { return v.errors[k]; }).join(' ')); return; }
    setErr('policy-error', '');
    guarded('pv-add', [$('pv-add')], async function () {
      var r = await callAdmin(L.addPolicyBody(v.value));
      if (adminFailed(r, 'policy-error')) return;
      $('pv-version').value = ''; $('pv-from').value = ''; $('pv-url').value = ''; $('pv-summary').value = '';
      setStatus('Policy version ' + v.value.version + ' added.', 'ok');
      loadPolicy();
    });
  });

  // ---------- roles (admin v3 batch 4, 2.3) ----------
  // The server decides what a support admin may do (403 owner_only). The console only HIDES owner-only pages and buttons for them.
  // The nav items a support admin cannot use are tagged once; the CSS hides them while body[data-role=support].
  Array.prototype.forEach.call(document.querySelectorAll('.adm-nav a'), function (a) {
    if (!L.routeAllowed('support', a.getAttribute('data-route'))) a.setAttribute('data-owner-only', '');
  });
  async function loadRole() {
    var r = await callAdmin(L.meRoleBody());
    if (r.status === -1) return;
    if (r.status === 200 && r.body && (r.body.role === 'owner' || r.body.role === 'support')) {
      role = r.body.role;
      var f = r.body.features || {};
      features = { replies_on: typeof f.replies_on === 'boolean' ? f.replies_on : null, coupons_on: typeof f.coupons_on === 'boolean' ? f.coupons_on : null };
    } // an older server without me_role: the UI stays as it was; the server still enforces everything
    document.body.setAttribute('data-role', role);
  }
  async function loadRoles() {
    var mine = nextToken('roles');
    setErr('roles-error', '');
    var r = await callAdmin(L.listAdminsBody());
    if (mine !== tokens.roles) return;
    var host = $('roles-table');
    clear(host);
    if (adminFailed(r, 'roles-error')) return;
    var rows = r.body.rows || [];
    var t = el('table', { 'class': 'adm-table' });
    t.appendChild(el('thead', null, [el('tr', null, L.ROLE_HEAD.map(function (h) { return el('th', { scope: 'col', text: h }); }).concat([el('th', { scope: 'col' }, [el('span', { 'class': 'adm-sr', text: 'Change' })])]))]));
    var tb = el('tbody');
    rows.forEach(function (x) {
      var tg = L.roleToggle(x.role);
      var b = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: tg.label, 'aria-label': tg.label + ': ' + (x.email || '') });
      b.addEventListener('click', function () {
        guarded('role-' + x.user_id, [b], async function () {
          var res = await ask({
            title: tg.label, okText: tg.label, danger: tg.next === 'support',
            message: L.roleConfirmText(x.email || 'this admin', tg.next),
            run: function () { return callAdmin(L.setRoleBody(x.user_id, tg.next)); }
          });
          if (!res) return;
          setStatus((x.email || 'The admin') + ' is now ' + L.roleLabel(tg.next).toLowerCase() + '.', 'ok');
          loadRoles();
        });
      });
      tb.appendChild(el('tr', null, [td(x.email || '-'), td(L.roleLabel(x.role)), td(b)]));
    });
    t.appendChild(tb);
    host.appendChild(t);
  }

  // ---------- daily digest preview (2.1) ----------
  $('digest-preview').addEventListener('click', function () {
    guarded('digest', [$('digest-preview')], async function () {
      setErr('digest-error', '');
      var r = await callAdmin(L.digestPreviewBody());
      if (adminFailed(r, 'digest-error')) return;
      var v = L.digestPreviewView(r.body);
      $('digest-note').textContent = v.note; $('digest-note').hidden = false;
      $('digest-text').textContent = v.subject + '\n\n' + v.text; $('digest-text').hidden = false;
    });
  });

  // ---------- reply to feedback by email (2.2) ----------
  async function loadFeedbackReplies(list, mine) {
    var ids = list.filter(function (x) { return L.canReply(x); }).map(function (x) { return x.id; });
    if (!ids.length) return;
    var r = await callAdmin(L.feedbackRepliesBody(ids));
    if (mine !== tokens.feedback || r.status !== 200 || !r.body) return;
    fState.replies = L.repliesById(r.body);
    ids.forEach(function (id) { if (fState.paintReply[id]) fState.paintReply[id](fState.replies[id] || null); });
  }
  function replyBox(rep) {
    var chip = el('span', { 'class': 'adm-badge adm-chip' });
    chip.hidden = true;
    var openBtn = el('button', { type: 'button', 'class': 'adm-btn adm-btn-ghost adm-btn-sm', text: 'Reply by email', 'aria-expanded': 'false' });
    var sel = el('select', { 'aria-label': 'Reply template for report ' + rep.id });
    L.REPLY_TEMPLATES.forEach(function (t) { sel.appendChild(el('option', { value: t[0], text: t[1] })); });
    var ta = el('textarea', { rows: '8', maxlength: String(L.REPLY_MAX), 'aria-label': 'Reply text for report ' + rep.id });
    var off = el('p', { 'class': 'adm-fb-reply-off' });
    off.hidden = true;
    var err = el('p', { 'class': 'adm-err', role: 'alert' });
    err.hidden = true;
    var send = el('button', { type: 'submit', 'class': 'adm-btn adm-btn-primary adm-btn-sm', text: 'Send' });
    var form = el('form', { 'class': 'adm-fb-reply-form', novalidate: '' }, [
      el('label', null, ['Template', sel]), el('label', null, ['Message (you can edit it before sending)', ta]),
      el('div', { 'class': 'adm-row adm-tight' }, [send]), off, err]);
    form.hidden = true;
    function fixedIn() { var l = fState.links[rep.id]; return (l && l.fixed_in) || null; }
    function fill() {
      err.hidden = true;
      var t = L.replyTemplateText(sel.value, fixedIn());
      if (t === null) { ta.value = ''; err.textContent = 'This report has no fixed-in version yet. Use "Link to to-do" to add one first.'; err.hidden = false; } else ta.value = t;
    }
    sel.addEventListener('change', fill);
    openBtn.addEventListener('click', function () {
      form.hidden = !form.hidden;
      openBtn.setAttribute('aria-expanded', form.hidden ? 'false' : 'true');
      if (form.hidden) return;
      fill();
      off.textContent = features.replies_on === false ? L.REPLIES_OFF_TEXT : '';
      off.hidden = features.replies_on !== false;
      send.disabled = features.replies_on === false;
      ta.focus();
    });
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var v = L.validateReplyForm({ template: sel.value, text: ta.value, fixed_in: fixedIn() });
      if (!v.ok) { err.textContent = Object.keys(v.errors).map(function (k) { return v.errors[k]; }).join(' '); err.hidden = false; return; }
      err.hidden = true;
      guarded('reply-' + rep.id, [send], async function () {
        var res = await callAdmin(L.replyBody(rep.id, v.value.template, v.value.text));
        if (res.status === -1) return;
        if (res.status === 401) { toSignin('Your session expired. Please sign in again.'); return; }
        if (res.status !== 200 || !res.body) {
          err.textContent = L.adminErrorMessage(res.status, res.body); err.hidden = false;
          if (res.status === 503 && res.body && res.body.error && res.body.error.code === 'replies_off') features.replies_on = false;
          return;
        }
        var reply = { feedback_id: rep.id, template: res.body.template, sent_at: res.body.sent_at, ok: true };
        fState.replies[rep.id] = reply;
        paint(reply);
        form.hidden = true; openBtn.setAttribute('aria-expanded', 'false');
        setStatus('Reply sent for report #' + rep.id + '.', 'ok');
      });
    });
    function paint(reply) { var t = L.replyChipText(reply); chip.textContent = t; chip.hidden = !t; }
    fState.paintReply[rep.id] = paint;
    paint(fState.replies[rep.id] || null);
    return el('div', null, [el('div', { 'class': 'adm-fb-reply' }, [openBtn, chip]), form]);
  }

  // ---------- coupons (2.4, Revenue page, owner only; BUILT BUT OFF until the server has COUPONS_ON) ----------
  var cState = { plans: [] };
  function paintCouponPlans() {
    var host = $('cp-plans');
    var kept = {};
    Array.prototype.forEach.call(host.querySelectorAll('input'), function (i) { if (i.checked) kept[i.value] = true; });
    clear(host);
    cState.plans.forEach(function (p) {
      var cb = el('input', { type: 'checkbox', value: p.id });
      cb.checked = !!kept[p.id];
      cb.addEventListener('change', updateCouponHint);
      host.appendChild(el('label', { 'class': 'adm-inline' }, [cb, ' ' + p.label + ' (' + L.formatRupees(p.amount) + ')']));
    });
    updateCouponHint();
  }
  function selectedCouponPlans() {
    return Array.prototype.filter.call($('cp-plans').querySelectorAll('input'), function (i) { return i.checked; }).map(function (i) { return i.value; });
  }
  function updateCouponHint() {
    var pct = /^\d{1,2}$/.test($('cp-percent').value.trim()) ? Number($('cp-percent').value.trim()) : NaN;
    var picked = selectedCouponPlans();
    var parts = cState.plans.filter(function (p) { return picked.indexOf(p.id) >= 0; }).map(function (p) {
      var now = L.couponPrice(p.amount, pct);
      return isNaN(now) ? null : p.label + ': ' + L.formatRupees(p.amount) + ' becomes ' + L.formatRupees(now);
    }).filter(Boolean);
    $('cp-hint').textContent = parts.length ? parts.join('. ') + '. Rounded down to whole rupees.' : '';
  }
  $('cp-percent').addEventListener('input', updateCouponHint);
  async function loadCoupons() {
    var mine = nextToken('coupons');
    setErr('coupons-error', '');
    var r = await callAdmin(L.listCouponsBody());
    if (mine !== tokens.coupons) return;
    var host = $('coupons-table');
    clear(host);
    if (adminFailed(r, 'coupons-error')) return;
    var banner = L.couponBanner(r.body.server_on);
    $('coupons-banner').textContent = banner; $('coupons-banner').hidden = !banner;
    cState.plans = r.body.plans || [];
    paintCouponPlans();
    var rows = r.body.rows || [];
    if (!rows.length) { host.appendChild(el('p', { 'class': 'adm-muted', text: 'No coupons yet.' })); return; }
    var today = L.istToday(Date.now());
    var cells = L.couponRows(rows, today);
    var t = el('table', { 'class': 'adm-table' });
    t.appendChild(el('thead', null, [el('tr', null, L.COUPON_HEAD.map(function (h) { return el('th', { scope: 'col', text: h }); }).concat([el('th', { scope: 'col' }, [el('span', { 'class': 'adm-sr', text: 'Change' })])]))]));
    var tb = el('tbody');
    rows.forEach(function (c, i) {
      var label = c.active ? 'Deactivate' : 'Activate';
      var b = el('button', { type: 'button', 'class': 'adm-btn adm-btn-sm ' + (c.active ? 'adm-btn-ghost' : 'adm-btn-primary'), text: label, 'aria-label': label + ' coupon ' + c.code });
      b.addEventListener('click', function () {
        guarded('coupon-' + c.code, [b], async function () {
          var res = await ask({
            title: label + ' coupon', okText: label, danger: false,
            message: c.active ? 'Deactivate ' + c.code + '? New checkouts can no longer use it. Links already made keep their price.'
              : 'Activate ' + c.code + '? It works only while the server has COUPONS_ON switched on. ' + c.percent_off + '% off, up to ' + c.max_uses + ' uses, until ' + L.formatDate(c.valid_to) + '.',
            run: function () { return callAdmin(L.setCouponActiveBody(c.code, !c.active)); }
          });
          if (!res) return;
          setStatus('Coupon ' + c.code + (c.active ? ' deactivated.' : ' activated.'), 'ok');
          loadCoupons();
        });
      });
      tb.appendChild(el('tr', null, cells[i].map(function (v, k) { return td(v, k === 0 ? 'adm-mono' : ''); }).concat([td(b)])));
    });
    t.appendChild(tb);
    host.appendChild(t);
  }
  $('coupon-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var v = L.validateCouponForm({ code: $('cp-code').value, percent_off: $('cp-percent').value, plans: selectedCouponPlans(), max_uses: $('cp-uses').value,
      valid_from: $('cp-from').value, valid_to: $('cp-to').value, note: $('cp-note').value }, cState.plans.map(function (p) { return p.id; }));
    if (!v.ok) { setErr('coupons-error', Object.keys(v.errors).map(function (k) { return v.errors[k]; }).join(' ')); return; }
    setErr('coupons-error', '');
    guarded('coupon-add', [$('cp-add')], async function () {
      var r = await callAdmin(L.createCouponBody(v.value));
      if (adminFailed(r, 'coupons-error')) return;
      ['cp-code', 'cp-percent', 'cp-uses', 'cp-from', 'cp-to', 'cp-note'].forEach(function (id) { $(id).value = ''; });
      setStatus('Coupon ' + v.value.code + ' created, switched off. Press Activate when you want it to work.', 'ok');
      loadCoupons();
    });
  });

  // ---------- startup ----------
  setInterval(function () { // keep the session alive while the page is open; drop to sign-in if it can't be renewed
    var s = loadSession();
    if (s && L.needsRefresh(s)) freshToken();
  }, 30000);

  (async function init() {
    if (!loadSession()) { showView('view-signin'); $('in-email').focus(); return; }
    var token = await freshToken();
    if (token) await route();
  })();
})();
