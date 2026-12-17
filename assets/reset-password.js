(function () {
  'use strict';
  var SUPABASE_URL = 'https://uhgtlyxarozzdgdizoaz.supabase.co';
  var ANON_KEY = 'sb_publishable_pV2FThlwZ8OnVXEQqVXDJg_9mDrC2q4'; // public by design

  // ── Pure helpers (tested in website/test/reset-password.test.js) ──────────
  // Accounts with an authenticator app (two-step sign-in) need an aal2 session before Supabase
  // lets them change the password. The recovery link only gives aal1, so for those accounts the
  // page asks for the 6-digit code, verifies it (challenge + verify) and then changes the password.

  /** The verified authenticator (TOTP) factor of a GoTrue user, or null. */
  function verifiedTotp(user) {
    var all = (user && Array.isArray(user.factors)) ? user.factors : [];
    for (var i = 0; i < all.length; i++) {
      var f = all[i];
      if (f && f.factor_type === 'totp' && f.status === 'verified' && typeof f.id === 'string') return f;
    }
    return null;
  }

  /** "123 456" -> "123456"; null when it is not exactly 6 digits. */
  function cleanCode(raw) {
    var c = String(raw == null ? '' : raw).replace(/\s+/g, '');
    return /^\d{6}$/.test(c) ? c : null;
  }

  /** Checks the two password boxes; returns an error message or null. */
  function validatePasswords(p1, p2) {
    if (String(p1 || '').length < 8) return 'Use at least 8 characters.';
    if (p1 !== p2) return 'The two passwords do not match.';
    return null;
  }

  /** GoTrue error body -> { kind, message } for the page. */
  function describeError(body) {
    var b = body || {};
    var code = b.error_code || b.code;
    var msg = b.msg || b.message || b.error_description;
    if (code === 'insufficient_aal' || /aal2/i.test(String(msg || ''))) return { kind: 'need_code', message: 'Enter the 6-digit code from your authenticator app, then press Update password again.' };
    if (code === 'mfa_verification_failed' || code === 'invalid_code') return { kind: 'bad_code', message: 'That code is not right. Check the newest code in your authenticator app and try again.' };
    if (code === 'mfa_challenge_expired') return { kind: 'bad_code', message: 'That code expired. Enter the newest code from your authenticator app.' };
    if (code === 'same_password') return { kind: 'error', message: 'Choose a password different from your old one.' };
    if (code === 'weak_password') return { kind: 'error', message: msg || 'That password is too weak. Try a longer one.' };
    if (code === 'bad_jwt' || code === 'session_not_found' || code === 'session_expired' || b.error === 'invalid_token') return { kind: 'invalid', message: '' };
    if (code === 'over_request_rate_limit' || code === 'over_email_send_rate_limit') return { kind: 'error', message: 'Too many attempts. Please wait a few minutes and try again.' };
    return { kind: 'error', message: msg || 'Could not update the password. Request a new reset link and try again.' };
  }

  /**
   * Changes the password. `call(path, method, token, body)` returns { ok, body }.
   * With a factorId and code, it first raises the session to aal2.
   * Resolves { ok: true } or { ok: false, kind, message }.
   */
  async function changePassword(call, opts) {
    var token = opts.token;
    if (opts.factorId) {
      var code = cleanCode(opts.code);
      if (!code) return { ok: false, kind: 'need_code', message: 'Enter the 6-digit code from your authenticator app.' };
      var path = '/auth/v1/factors/' + encodeURIComponent(opts.factorId);
      var ch = await call(path + '/challenge', 'POST', token, {});
      if (!ch.ok || !ch.body || !ch.body.id) return Object.assign({ ok: false }, describeError(ch.body));
      var vr = await call(path + '/verify', 'POST', token, { challenge_id: ch.body.id, code: code });
      if (!vr.ok || !vr.body || typeof vr.body.access_token !== 'string') return Object.assign({ ok: false }, describeError(vr.body));
      token = vr.body.access_token;
    }
    var r = await call('/auth/v1/user', 'PUT', token, { password: opts.password });
    if (r.ok) return { ok: true };
    var fail = Object.assign({ ok: false }, describeError(r.body));
    // The code was accepted but the password was refused (e.g. too weak): keep the aal2 token so the
    // next try does not need a fresh code.
    if (opts.factorId) fail.aal2Token = token;
    return fail;
  }

  var api = { verifiedTotp: verifiedTotp, cleanCode: cleanCode, validatePasswords: validatePasswords, describeError: describeError, changePassword: changePassword };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return;

  // ── Page ────────────────────────────────────────────────────────────────────
  var $ = function (id) { return document.getElementById(id); };
  function show(id) {
    ['state-form', 'state-success', 'state-pkce', 'state-invalid'].forEach(function (s) { $(s).hidden = s !== id; });
  }

  function call(path, method, token, body) {
    var headers = { 'apikey': ANON_KEY, 'Authorization': 'Bearer ' + token };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(SUPABASE_URL + path, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body) })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (b) { return { ok: r.ok, body: b || {} }; });
      });
  }

  var hash = new URLSearchParams((location.hash || '').replace(/^#/, ''));
  var query = new URLSearchParams(location.search);
  var accessToken = hash.get('access_token');
  var type = hash.get('type');
  var errDesc = hash.get('error_description') || query.get('error_description');
  var hasCode = query.has('code');
  var factorId = null;

  // Clear the token from the address bar and history as soon as it has been read.
  try { if (location.hash || location.search) history.replaceState(null, '', location.pathname); } catch (e) {}

  function askForCode() {
    $('otp-row').hidden = false;
    $('otp').required = true;
  }

  // Find out whether this account uses an authenticator app; if so, show the code box.
  // quiet: on page load a network error is ignored (the submit handler reports it); on submit it reaches the .catch.
  function loadFactors(quiet) {
    var p = call('/auth/v1/user', 'GET', accessToken).then(function (res) {
      if (!res.ok) { if (describeError(res.body).kind === 'invalid') show('state-invalid'); return; }
      var f = verifiedTotp(res.body);
      if (f) { factorId = f.id; askForCode(); }
    });
    return quiet ? p.catch(function () {}) : p;
  }

  if (errDesc) {
    $('invalid-msg').textContent = errDesc.replace(/\+/g, ' ').slice(0, 200) + ' Request a new reset link from BenchPilot (Forgot password).';
    show('state-invalid');
  } else if (accessToken && (!type || type === 'recovery')) {
    show('state-form');
    loadFactors(true);
  } else if (hasCode) {
    show('state-pkce');
  } else {
    show('state-invalid');
  }

  function showError(msg) { var e = $('rp-error'); e.textContent = msg; e.hidden = false; }

  $('rp-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    $('rp-error').hidden = true;
    var p1 = $('pw1').value, p2 = $('pw2').value;
    var bad = validatePasswords(p1, p2);
    if (bad) return showError(bad);
    var btn = $('rp-submit');
    btn.disabled = true;
    changePassword(call, { token: accessToken, factorId: factorId, code: $('otp').value, password: p1 }).then(function (res) {
      if (res.ok) {
        accessToken = null; $('pw1').value = ''; $('pw2').value = ''; $('otp').value = '';
        show('state-success');
        return;
      }
      btn.disabled = false;
      if (res.aal2Token) {
        accessToken = res.aal2Token; factorId = null;
        $('otp').value = ''; $('otp').required = false; $('otp-row').hidden = true;
      }
      if (res.kind === 'invalid') { show('state-invalid'); return; }
      if (res.kind === 'need_code' && !factorId) {
        // The server says a code is needed but the factor list was not loaded yet: load it and ask.
        return loadFactors().then(function () {
          if (factorId) { showError(res.message); $('otp').focus(); }
          else showError('This account needs an authenticator code, but none was found. Write to us for help.');
        });
      }
      showError(res.message);
      if (res.kind === 'bad_code' || res.kind === 'need_code') { $('otp').value = ''; $('otp').focus(); }
    }).catch(function () {
      showError('Cannot reach the server. Check your internet connection and try again.');
      btn.disabled = false;
    });
  });
})();
