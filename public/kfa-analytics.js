/*
 * Knowledge Fons Academy — Google Analytics 4 + analytics notice.
 * One file, two copies: landing/js/kfa-analytics.js (www) and
 * public/kfa-analytics.js (app). Keep them identical.
 *
 * - GA4 property: G-DCR9H2ZGW0, shared by www. and app. so a visitor who
 *   lands from an ad and signs up in the app is one journey (GA's cookie is
 *   set on .knowledgefonsacademy.com automatically).
 * - Analytics is opt-out, matching the published Cookie Policy: on by
 *   default, a small notice offers "Decline".
 * - Advertising (ad_storage / ad_user_data / ad_personalization) is opt-IN:
 *   denied until the visitor clicks "OK" on the notice. The Cookie Policy
 *   promises consent before advertising cookies, so never default these on.
 * - Cookie values: 'all' (OK — analytics + ads), 'denied' (Decline), and the
 *   legacy 'granted' (OK clicked before ads existed — analytics only; the
 *   notice is shown again so they can opt in to ads).
 * - The choice lives in a cookie on the parent domain so it carries across
 *   both sites.
 * - App code reports conversions with window.kfaTrack(name, params).
 */
(function () {
  var GA_ID = 'G-DCR9H2ZGW0';
  var CHOICE_COOKIE = 'kfa_analytics';
  var host = location.hostname;
  var isProd = /(^|\.)knowledgefonsacademy\.com$/.test(host);

  function readChoice() {
    var m = document.cookie.match(/(?:^|; )kfa_analytics=(all|granted|denied)/);
    return m ? m[1] : null;
  }
  function writeChoice(value) {
    var domain = isProd ? '; domain=.knowledgefonsacademy.com' : '';
    document.cookie = CHOICE_COOKIE + '=' + value + '; path=/; max-age=' + 60 * 60 * 24 * 365 + domain + '; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');
  }

  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }
  window.gtag = window.gtag || gtag;

  var choice = readChoice();
  var ads = choice === 'all' ? 'granted' : 'denied';
  window.gtag('consent', 'default', {
    analytics_storage: choice === 'denied' ? 'denied' : 'granted',
    ad_storage: ads,
    ad_user_data: ads,
    ad_personalization: ads,
  });

  // Only production domains report — local dev and Vercel preview URLs
  // would otherwise pollute the real numbers.
  if (isProd) {
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA_ID;
    document.head.appendChild(s);
    window.gtag('js', new Date());
    window.gtag('config', GA_ID);
  }

  window.kfaTrack = function (name, params) {
    try { window.gtag('event', name, params || {}); } catch (e) { /* never break the page */ }
  };

  if (choice === 'all' || choice === 'denied') return;

  function showNotice() {
    if (document.getElementById('kfa-analytics-notice')) return;
    var bar = document.createElement('div');
    bar.id = 'kfa-analytics-notice';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Analytics notice');
    bar.style.cssText = 'position:fixed;left:16px;right:16px;bottom:16px;z-index:2147483000;max-width:560px;margin:0 auto;background:#fff;color:#1f2937;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.15);padding:14px 16px;font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;display:flex;flex-wrap:wrap;gap:10px;align-items:center';
    var text = document.createElement('p');
    text.style.cssText = 'margin:0;flex:1 1 260px';
    text.innerHTML = 'We use cookies to understand how families find us, improve the site, and measure our adverts. <a href="https://www.knowledgefonsacademy.com/cookies" style="color:#625d9c;text-decoration:underline">Cookie policy</a>';
    var actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;margin-left:auto';
    function btn(label, primary, onClick) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.style.cssText = 'cursor:pointer;border-radius:8px;padding:8px 14px;font:600 13px system-ui,sans-serif;' + (primary ? 'background:#625d9c;color:#fff;border:1px solid #625d9c' : 'background:#fff;color:#374151;border:1px solid #d1d5db');
      b.addEventListener('click', onClick);
      return b;
    }
    actions.appendChild(btn('Decline', false, function () {
      writeChoice('denied');
      window.gtag('consent', 'update', {
        analytics_storage: 'denied',
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
      });
      bar.remove();
    }));
    actions.appendChild(btn('OK', true, function () {
      writeChoice('all');
      window.gtag('consent', 'update', {
        analytics_storage: 'granted',
        ad_storage: 'granted',
        ad_user_data: 'granted',
        ad_personalization: 'granted',
      });
      bar.remove();
    }));
    bar.appendChild(text);
    bar.appendChild(actions);
    document.body.appendChild(bar);
  }
  if (document.body) showNotice();
  else document.addEventListener('DOMContentLoaded', showNotice);
})();
