/*
 * PixelUnion CSAT pop-up (downstream addition, see changes.md).
 *
 * A small feedback card in the PixelUnion / Immich look. No dependencies, no cookies, no
 * user identifiers. The answer (1-5 score + optional comment) is sent anonymously to the
 * PixelUnion API (POST /api/csat).
 *
 * When it asks: on the 3rd visit, after 15s of visible time. After it has been shown it stays
 * away for 120 days, whether it was answered, closed or ignored. "Remind me later" asks
 * again after 14 days instead, as often as the person asks for it.
 *
 * Besides the answer, the pop-up counts what happened to it (shown, answered, snoozed, closed)
 * with anonymous events (POST /api/csat/event). No identifier is attached, so nothing links an
 * event to a person: pu-api only keeps a counter per day and event.
 *
 * nginx caches .js for a year: when this file changes after it has shipped, ship it as
 * csat.v2.js (and update the <script> tag in app.html) instead of editing it in place.
 *
 * Override defaults before this script loads via `window.PU_CSAT = { ... }`.
 * On localhost nothing is sent (the answer is logged to the console), unless
 * `window.PU_CSAT.apiBase` is set.
 */
(function () {
  'use strict';

  var cfg = Object.assign(
    {
      apiBase: '', // empty: derive from the host, like web/src/lib/utils/pu-api.ts
      minVisits: 3,
      delaySeconds: 15,
      cooldownDays: 120, // after the pop-up was shown, whatever the outcome (answered, closed, ignored)
      snoozeDays: 14, // "Remind me later"
      sampleRate: 1, // 1 = everyone, 0.1 = 10% of browsers
      width: 340,
      closeAfterSendMs: 4000, // leave the thank-you visible this long, then close
      maxComment: 1000,
      // Pages that are public or not part of the signed-in experience: never count or ask there.
      skipPaths: /^\/(share|s|auth|maintenance|link)(\/|$)/,
      storageKey: 'pu-csat',
      sessionKey: 'pu-csat-session',
      scriptVersion: 1,
    },
    window.PU_CSAT || {},
  );

  var DAY_MS = 24 * 60 * 60 * 1000;

  var STRINGS = {
    en: {
      title: 'How do you like PixelUnion?',
      low: 'Not good',
      high: 'Great',
      scores: ['Very bad', 'Bad', 'Okay', 'Good', 'Very good'],
      commentLow: 'What could be better? (optional)',
      commentHigh: 'What do you like most? (optional)',
      send: 'Send',
      sending: 'Sending…',
      error: 'Could not send. Try again.',
      thanks: 'Thank you!',
      thanksBody: 'Your feedback helps us improve PixelUnion.',
      remind: 'Remind me later',
      back: 'Previous',
      close: 'Close',
      anonymous: 'Anonymous. We do not store who you are.',
    },
    nl: {
      title: 'Hoe bevalt PixelUnion?',
      low: 'Niet goed',
      high: 'Geweldig',
      scores: ['Heel slecht', 'Slecht', 'Gaat wel', 'Goed', 'Heel goed'],
      commentLow: 'Wat kan beter? (optioneel)',
      commentHigh: 'Wat vind je het fijnst? (optioneel)',
      send: 'Versturen',
      sending: 'Versturen…',
      error: 'Versturen mislukt. Probeer het opnieuw.',
      thanks: 'Bedankt!',
      thanksBody: 'Je feedback helpt ons PixelUnion te verbeteren.',
      remind: 'Herinner me later',
      back: 'Vorige',
      close: 'Sluiten',
      anonymous: 'Anoniem. We slaan niet op wie je bent.',
    },
  };

  function locale() {
    var raw = (document.documentElement.lang || navigator.language || 'en').toLowerCase();
    return raw.slice(0, 2);
  }

  function strings() {
    return STRINGS[locale()] || STRINGS.en;
  }

  function load() {
    try {
      return JSON.parse(localStorage.getItem(cfg.storageKey)) || {};
    } catch (e) {
      return {};
    }
  }

  function save(state) {
    try {
      localStorage.setItem(cfg.storageKey, JSON.stringify(state));
      return true;
    } catch (e) {
      return false;
    }
  }

  function inSession() {
    try {
      return sessionStorage.getItem(cfg.sessionKey) === '1';
    } catch (e) {
      return true; // storage blocked: behave as if already counted, so we never ask
    }
  }

  function markSession() {
    try {
      sessionStorage.setItem(cfg.sessionKey, '1');
    } catch (e) {
      /* ignore */
    }
  }

  // Immich sets this readable cookie while a user is signed in.
  function signedIn() {
    return /(?:^|;\s*)immich_is_authenticated=true/.test(document.cookie);
  }

  function onCooldown(state) {
    return !!state.nextShow && Date.now() < state.nextShow;
  }

  // Same host rule as web/src/lib/utils/pu-api.ts. Returns '' on localhost: nothing is sent.
  function apiBase() {
    if (cfg.apiBase) return cfg.apiBase.replace(/\/$/, '');
    var host = location.hostname;
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || /\.localhost$/.test(host)) return '';
    if (host.indexOf('nonprd.tech.pixelunion.eu') !== -1) return 'https://api.nonprd.tech.pixelunion.eu';
    return 'https://api.prd.tech.pixelunion.eu';
  }

  // Anonymous outcome counter ("shown", "answered", "snoozed", "closed"). Fire and forget:
  // a failure here must never get in the way of the pop-up.
  function track(event) {
    var base = apiBase();
    if (!base) {
      console.info('[csat] localhost: event not sent', event);
      return;
    }
    try {
      fetch(base + '/api/csat/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: event, v: cfg.scriptVersion }),
        keepalive: true,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      }).catch(function () {});
    } catch (e) {
      /* ignore */
    }
  }

  function submit(payload) {
    var base = apiBase();
    if (!base) {
      console.info('[csat] localhost: not sent', payload);
      return Promise.resolve();
    }
    return fetch(base + '/api/csat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    }).then(function (response) {
      if (!response.ok) throw new Error('csat: HTTP ' + response.status);
    });
  }

  // ---- UI -----------------------------------------------------------------------------
  // Tokens come from web/src/app.css (--immich-primary etc.) and the storage-full modal: a
  // rounded-lg card, primary text, round buttons. The card lives in a shadow root so the app's
  // CSS cannot leak in and ours cannot leak out.

  var FACE_MOUTHS = [
    'M8 17.2 Q12 12.4 16 17.2', // very bad
    'M8.6 16.4 Q12 14.2 15.4 16.4', // bad
    'M8.8 15.6 H15.2', // okay
    'M8.6 14.2 Q12 17.2 15.4 14.2', // good
    'M7.8 13.2 Q12 19 16.2 13.2', // very good
  ];

  function faceSvg(index) {
    return (
      '<svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true" fill="none" stroke="currentColor" ' +
      'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
      '<circle cx="12" cy="12" r="10"/>' +
      '<circle cx="8.8" cy="9.4" r="0.6" fill="currentColor"/><circle cx="15.2" cy="9.4" r="0.6" fill="currentColor"/>' +
      '<path d="' +
      FACE_MOUTHS[index] +
      '"/></svg>'
    );
  }

  var CSS =
    ':host{display:block}' +
    '*{box-sizing:border-box}' +
    '.card{--primary:66 80 175;--on-primary:255 255 255;--bg:255 255 255;--panel:245 245 245;' +
    '--fg:0 0 0;--muted:75 85 99;--line:rgb(66 80 175/.2);' +
    'position:fixed;z-index:2147483000;right:20px;bottom:20px;width:min(var(--w),calc(100vw - 24px));' +
    'max-height:calc(100vh - 40px);overflow:auto;padding:16px;border-radius:12px;border:1px solid var(--line);' +
    'background:rgb(var(--bg));color:rgb(var(--fg));box-shadow:0 10px 30px rgba(0,0,0,.18);' +
    'font-size:14px;line-height:1.45;font-family:inherit;animation:in .22s cubic-bezier(.23,1,.32,1)}' +
    '.card.dark{--primary:172 203 250;--on-primary:10 10 10;--bg:10 10 10;--panel:30 33 38;' +
    '--fg:229 231 235;--muted:156 163 175;--line:rgb(172 203 250/.18);' +
    'box-shadow:0 0 0 2px rgb(172 203 250/.18),0 10px 30px rgba(0,0,0,.6)}' +
    '@keyframes in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}' +
    '@media (prefers-reduced-motion:reduce){.card{animation:none}.face{transition:none}}' +
    '@media (max-width:640px){.card{left:12px;right:12px;bottom:12px;width:auto}}' +
    '.head{display:flex;align-items:center;gap:10px}' +
    '.logo{width:30px;height:30px;flex:none}' +
    '.title{flex:1;min-width:0;margin:0;font-size:16px;font-weight:600;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.x{flex:none;width:28px;height:28px;margin:-4px -6px 0 0;border:0;border-radius:999px;background:transparent;' +
    'color:rgb(var(--muted));font-size:20px;line-height:1;cursor:pointer}' +
    '.x:hover{background:rgb(var(--panel))}' +
    'button:focus-visible,textarea:focus-visible{outline:2px solid rgb(var(--primary));outline-offset:2px}' +
    '.body{margin-top:14px}' +
    '.faces{display:flex;gap:6px;justify-content:space-between}' +
    '.face{flex:1;display:flex;align-items:center;justify-content:center;padding:8px 0;border:1px solid transparent;' +
    'border-radius:10px;background:rgb(var(--panel));color:rgb(var(--muted));cursor:pointer;' +
    'transition:transform .14s cubic-bezier(.23,1,.32,1),color .14s,border-color .14s}' +
    '.face:hover{color:rgb(var(--primary));border-color:rgb(var(--primary)/.4)}' +
    '.face:active{transform:scale(.96)}' +
    '.face[aria-checked=true]{color:rgb(var(--primary));border-color:rgb(var(--primary));background:rgb(var(--primary)/.12)}' +
    '.ends{display:flex;justify-content:space-between;margin-top:6px;font-size:12px;color:rgb(var(--muted))}' +
    'textarea{display:block;width:100%;min-height:84px;resize:vertical;padding:10px 12px;border-radius:10px;' +
    'border:1px solid var(--line);background:rgb(var(--panel));color:inherit;font:inherit}' +
    'label{display:block;margin-bottom:6px;font-weight:500}' +
    '.row{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:12px}' +
    '.btn{border:0;border-radius:999px;padding:8px 18px;font:inherit;font-weight:500;cursor:pointer}' +
    '.btn.primary{background:rgb(var(--primary));color:rgb(var(--on-primary))}' +
    '.btn.primary:disabled{opacity:.6;cursor:default}' +
    '.btn.ghost{background:transparent;color:rgb(var(--muted));padding:8px 10px}' +
    '.btn.ghost:hover{background:rgb(var(--panel))}' +
    '.btn.outline{background:transparent;color:rgb(var(--muted));padding:7px 16px;border:1px solid rgb(var(--muted)/.35)}' +
    '.btn.outline:hover{background:rgb(var(--panel));border-color:rgb(var(--muted)/.6)}' +
    '.note{margin:8px 0 0;font-size:9px;line-height:1.35;text-align:center;color:rgb(var(--muted)/.75)}' +
    '.err{margin:8px 0 0;font-size:13px;color:#c0392b}' +
    '.card.dark .err{color:#f19b92}' +
    '.thanks{text-align:center;padding:10px 0 4px}' +
    '.thanks b{display:block;font-size:16px;margin-bottom:2px}' +
    '.thanks span{color:rgb(var(--muted))}';

  function el(tag, props, html) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (key) {
        if (key === 'class') node.className = props[key];
        else node.setAttribute(key, props[key]);
      });
    }
    if (html != null) node.innerHTML = html;
    return node;
  }

  function show(state) {
    var t = strings();
    var dark = document.documentElement.classList.contains('dark');
    var score = 0;
    var draft = '';
    var outcome = null; // the first thing that happened to this card; later ones are not counted
    var timer = null;

    var host = el('div');
    var root = host.attachShadow({ mode: 'open' });
    root.appendChild(el('style', null, CSS));

    var card = el('div', { class: 'card' + (dark ? ' dark' : ''), role: 'dialog', 'aria-labelledby': 'pu-csat-title' });
    card.style.setProperty('--w', cfg.width + 'px');

    var head = el('div', { class: 'head' });
    head.appendChild(el('img', { class: 'logo', src: '/pixelunion.svg', alt: '' }));
    head.appendChild(el('p', { class: 'title', id: 'pu-csat-title' }, null)).textContent = t.title;
    var closeBtn = el('button', { class: 'x', type: 'button', 'aria-label': t.close }, '×');
    head.appendChild(closeBtn);

    var body = el('div', { class: 'body' });
    card.appendChild(head);
    card.appendChild(body);
    root.appendChild(card);

    // Follow the app's light/dark switch while the card is open.
    var themeWatch = new MutationObserver(function () {
      card.classList.toggle('dark', document.documentElement.classList.contains('dark'));
    });
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    function settle(event) {
      if (outcome) return;
      outcome = event;
      track(event);
    }

    function dismiss() {
      if (timer) clearTimeout(timer);
      themeWatch.disconnect();
      document.removeEventListener('keydown', onKey);
      host.remove();
    }

    function close() {
      settle('closed');
      dismiss();
    }

    function onKey(event) {
      if (event.key === 'Escape') close();
    }

    function snooze() {
      // "Remind me later": ask again sooner than the default 120 days.
      var next = load();
      next.nextShow = Date.now() + cfg.snoozeDays * DAY_MS;
      save(next);
      settle('snoozed');
      dismiss();
    }

    function remindButton() {
      var btn = el('button', { class: 'btn outline', type: 'button' });
      btn.textContent = t.remind;
      btn.addEventListener('click', snooze);
      return btn;
    }

    function facesRow() {
      var faces = el('div', { class: 'faces', role: 'radiogroup', 'aria-label': t.title });
      for (var i = 0; i < 5; i++) {
        (function (index) {
          var face = el(
            'button',
            { class: 'face', type: 'button', role: 'radio', 'aria-checked': index + 1 === score ? 'true' : 'false' },
            faceSvg(index),
          );
          face.setAttribute('aria-label', t.scores[index] + ' (' + (index + 1) + '/5)');
          face.title = t.scores[index];
          face.addEventListener('click', function () {
            score = index + 1;
            stepComment();
          });
          faces.appendChild(face);
        })(i);
      }
      return faces;
    }

    function stepScore() {
      body.textContent = '';
      body.appendChild(facesRow());
      var ends = el('div', { class: 'ends' });
      ends.appendChild(el('span')).textContent = t.low;
      ends.appendChild(el('span')).textContent = t.high;
      body.appendChild(ends);
      var row = el('div', { class: 'row' });
      var remind = remindButton();
      if (remind) row.appendChild(remind);
      body.appendChild(row);
      body.appendChild(el('p', { class: 'note' })).textContent = t.anonymous;
    }

    function stepComment() {
      body.textContent = '';
      body.appendChild(facesRow());

      var wrap = el('div', { style: 'margin-top:12px' });
      var label = el('label', { for: 'pu-csat-comment' });
      label.textContent = score <= 3 ? t.commentLow : t.commentHigh;
      var comment = el('textarea', { id: 'pu-csat-comment', maxlength: String(cfg.maxComment) });
      comment.value = draft;
      wrap.appendChild(label);
      wrap.appendChild(comment);
      body.appendChild(wrap);

      var error = el('p', { class: 'err', role: 'alert' });
      error.hidden = true;
      body.appendChild(error);

      var row = el('div', { class: 'row' });
      var back = el('button', { class: 'btn outline', type: 'button' });
      back.textContent = t.back;
      back.addEventListener('click', function () {
        draft = comment.value;
        stepScore();
      });
      row.appendChild(back);
      var send = el('button', { class: 'btn primary', type: 'button' });
      send.textContent = t.send;
      send.style.marginLeft = 'auto';
      row.appendChild(send);
      body.appendChild(row);

      send.addEventListener('click', function () {
        send.disabled = true;
        send.textContent = t.sending;
        error.hidden = true;
        submit({
          score: score,
          comment: comment.value.trim().slice(0, cfg.maxComment),
          locale: locale(),
          v: cfg.scriptVersion,
        }).then(function () {
          settle('answered');
          stepThanks();
        }, function () {
          send.disabled = false;
          send.textContent = t.send;
          error.textContent = t.error;
          error.hidden = false;
        });
      });
      comment.focus();
    }

    function stepThanks() {
      body.textContent = '';
      var thanks = el('div', { class: 'thanks', role: 'status' });
      thanks.appendChild(el('b')).textContent = t.thanks;
      thanks.appendChild(el('span')).textContent = t.thanksBody;
      body.appendChild(thanks);
      timer = setTimeout(dismiss, cfg.closeAfterSendMs);
    }

    closeBtn.addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    stepScore();
    document.body.appendChild(host);
    track('shown');
  }

  function start() {
    // Without working storage we cannot rate-limit, so never ask.
    if (!save(load())) return;

    var elapsed = 0;
    var counted = false;

    var timer = setInterval(function () {
      if (document.visibilityState !== 'visible') return;
      if (!signedIn() || cfg.skipPaths.test(location.pathname)) return;

      var state = load();

      if (!counted) {
        counted = true;
        if (typeof state.sampled !== 'boolean') state.sampled = Math.random() < cfg.sampleRate;
        if (!inSession()) {
          markSession();
          state.visits = (state.visits || 0) + 1;
        }
        save(state);
      }

      if (!state.sampled || onCooldown(state) || (state.visits || 0) < cfg.minVisits) {
        clearInterval(timer);
        return;
      }

      elapsed += 1;
      if (elapsed >= cfg.delaySeconds) {
        clearInterval(timer);
        // Closing, answering and ignoring all land on the default cooldown; a snooze overrides it.
        state.nextShow = Date.now() + cfg.cooldownDays * DAY_MS;
        if (save(state)) show(state);
      }
    }, 1000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
