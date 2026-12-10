// website/survey.html: a short survey for current users (Nick, 10 Dec 2026: "i want to send survey to the current users now").
// Linked from an announcement in the extension (admin → Remote config). Sends one anonymous "idea" report to the feedback function,
// the same way the uninstall survey does (goodbye.js). Only the survey id and, when the link has one, the version (?v=1.24.0) go with
// it. No cookies, no ids, no email, no sign-in. Answers appear in admin → Feedback (surface "survey").
(function () {
  'use strict';
  var URL_ = 'https://uhgtlyxarozzdgdizoaz.supabase.co/functions/v1/feedback';
  var KEY = 'sb_publishable_pV2FThlwZ8OnVXEQqVXDJg_9mDrC2q4';   // the public (publishable) key, the same one the extension ships
  var SURVEY_ID = 'dec2026';
  var $ = function (id) { return document.getElementById(id); };
  // The pay answers that ask a follow-up (max 300 characters).
  var PAY_FOLLOW_UP = { 'Maybe, if it had more': true, 'No, only if it is free': true };
  function clean(v, max) { return String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max); }
  // a = { often, helps: [], missing, pay, payText, nps } -> one line for the feedback table (5-2000 characters).
  function messageOf(a) {
    var parts = ['Survey ' + SURVEY_ID, 'Uses: ' + clean(a.often, 60)];
    var helps = (a.helps || []).map(function (h) { return clean(h, 60); }).filter(Boolean);
    if (helps.length) parts.push('Helps most: ' + helps.join(', '));
    var missing = clean(a.missing, 600);
    if (missing) parts.push('Missing: ' + missing);
    if (a.pay) parts.push('Would pay: ' + clean(a.pay, 60));
    var pt = clean(a.payText, 300);
    if (pt && PAY_FOLLOW_UP[a.pay]) parts.push('Worth paying if: ' + pt);
    if (/^(?:10|[0-9])$/.test(String(a.nps || ''))) parts.push('Recommend: ' + a.nps + '/10');
    return parts.join(' | ').slice(0, 1900);
  }
  if (typeof module !== 'undefined' && module.exports) { module.exports = { messageOf: messageOf, SURVEY_ID: SURVEY_ID, PAY_FOLLOW_UP: PAY_FOLLOW_UP }; return; }

  var v = (new URLSearchParams(location.search).get('v') || '').trim();
  var version = /^\d+(?:\.\d+){1,3}$/.test(v) ? v : '';

  function picked(name) { var el = document.querySelector('input[name="' + name + '"]:checked'); return el ? el.value : ''; }
  function syncPay() {
    var show = Boolean(PAY_FOLLOW_UP[picked('pay')]);
    $('pay-more').hidden = !show;
    if (!show) $('pay-text').value = '';
  }
  Array.prototype.forEach.call(document.querySelectorAll('input[name="pay"]'), function (r) { r.addEventListener('change', syncPay); });

  $('survey').addEventListener('submit', function (e) {
    e.preventDefault();
    var often = picked('often');
    if (!often) { $('survey-msg').textContent = 'Please answer question 1 first.'; return; }
    var helps = Array.prototype.map.call(document.querySelectorAll('input[name="helps"]:checked'), function (c) { return c.value; });
    $('survey-send').disabled = true;
    $('survey-msg').textContent = 'Sending…';
    var context = { surface: 'survey' };
    if (version) context.version = version;
    var body = { kind: 'idea', message: messageOf({ often: often, helps: helps, missing: $('missing').value, pay: picked('pay'), payText: $('pay-text').value, nps: $('nps').value }), context: context };
    fetch(URL_, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: KEY }, body: JSON.stringify(body) })
      .then(function (r) {
        if (!r.ok) throw new Error(r.status === 429 ? 'busy' : String(r.status));
        $('survey').hidden = true;
        $('survey-done').hidden = false;
      })
      .catch(function (err) {
        $('survey-send').disabled = false;
        // The feedback function allows 5 anonymous answers an hour per network, so colleagues in one office can hit it.
        $('survey-msg').textContent = err && err.message === 'busy'
          ? 'Many answers came from your network in the last hour. Please keep this page open and press Send again in an hour.'
          : 'Could not send just now. Please try again in a minute.';
      });
  });
})();
