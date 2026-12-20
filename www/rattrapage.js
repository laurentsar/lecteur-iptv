/* rattrapage.js — revoir une émission déjà commencée ou passée, quand le
 * fournisseur garde des archives de la chaîne :
 *  - compte Xtream (ou playlist M3U « get.php » du même panel) : champs
 *    tv_archive / tv_archive_duration des chaînes, adresse /timeshift/… ;
 *  - playlist M3U : attributs catchup, catchup-days, catchup-source.
 * Rien n'est proposé pour une chaîne dont on ne sait pas qu'elle a des
 * archives : mieux vaut pas de bouton qu'un bouton qui échoue.
 */
(function (global) {
  'use strict';

  // url du direct -> { mode, jours, source }
  var archives = {};
  var horloge = null; // { zone, decalageMs } du serveur Xtream

  function noter(url, info) { if (url && info && info.jours > 0) archives[url] = info; }
  function noterXtream(url, s) {
    if (Number(s && s.tv_archive) !== 1) return;
    noter(url, { mode: 'xc', jours: Number(s.tv_archive_duration) || 1 });
  }
  function noterM3u(url, a) {
    var mode = String(a.catchup || a['catchup-type'] || '').toLowerCase();
    if (!mode && !a['catchup-source'] && !Number(a.timeshift) && !Number(a['tvg-rec'])) return;
    if (mode === '0' || mode === 'none' || mode === 'disabled') return;
    noter(url, {
      mode: mode || (a['catchup-source'] ? 'default' : 'shift'),
      jours: Number(a['catchup-days'] || a['tvg-rec'] || a.timeshift) || 1,
      source: a['catchup-source'] || ''
    });
  }
  function oublier() { archives = {}; horloge = null; }

  // Heure du serveur : l'adresse d'archive s'écrit dans SON fuseau.
  function reglerHorloge(serveur) {
    if (!serveur) return;
    var decalage = null;
    var m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)/.exec(serveur.time_now || '');
    if (m && Number(serveur.timestamp_now)) {
      var locale = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]);
      // Au quart d'heure : les deux horodatages ne sont pas pris ensemble.
      decalage = Math.round((locale - serveur.timestamp_now * 1000) / 900000) * 900000;
    }
    horloge = { zone: serveur.timezone || '', decalageMs: decalage };
  }
  function horlogeConnue() { return !!horloge; }

  function deux(n) { return (n < 10 ? '0' : '') + n; }
  function champs(ms) {
    // Par le nom du fuseau d'abord : juste aussi de part et d'autre d'un
    // changement d'heure. Sinon, par l'écart constaté.
    if (horloge && horloge.zone) {
      try {
        var p = {};
        new Intl.DateTimeFormat('en-GB', { timeZone: horloge.zone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
          day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
          .formatToParts(new Date(ms)).forEach(function (x) { p[x.type] = x.value; });
        return { Y: p.year, m: p.month, d: p.day, H: p.hour, M: p.minute, S: p.second };
      } catch (e) { /* fuseau inconnu */ }
    }
    var t = new Date(ms + (horloge && horloge.decalageMs != null ? horloge.decalageMs : -new Date(ms).getTimezoneOffset() * 60000));
    return { Y: String(t.getUTCFullYear()), m: deux(t.getUTCMonth() + 1), d: deux(t.getUTCDate()),
      H: deux(t.getUTCHours()), M: deux(t.getUTCMinutes()), S: deux(t.getUTCSeconds()) };
  }

  // Le lecteur natif renvoie l'adresse « vivante » (serveur de secours) : on
  // retrouve alors la chaîne par son adresse d'origine réécrite.
  function trouver(url) {
    if (archives[url] || !global.AppUrlVivante) return archives[url] || null;
    for (var k in archives) if (global.AppUrlVivante(k) === url) return archives[k];
    return null;
  }

  function possible(url, prog, maintenant) {
    var a = trouver(url), t = maintenant || Date.now();
    return !!(a && prog && prog.start && prog.stop && prog.start < t - 30000 && prog.start > t - a.jours * 86400000);
  }

  function remplir(modele, prog, t) {
    var debut = Math.floor(prog.start / 1000), fin = Math.floor(prog.stop / 1000), now = Math.floor(t / 1000), c = champs(prog.start);
    var v = { utc: debut, start: debut, utcend: fin, end: fin, lutc: now, now: now, timestamp: now,
      duration: fin - debut, offset: now - debut, Y: c.Y, m: c.m, d: c.d, H: c.H, M: c.M, S: c.S };
    return modele.replace(/\$?\{(\w+)(?::(\d+))?\}/g, function (tout, nom, diviseur) {
      if (!(nom in v)) return tout;
      return diviseur ? String(Math.ceil(v[nom] / Number(diviseur))) : String(v[nom]);
    });
  }

  function adresse(url, prog, maintenant) {
    var t = maintenant || Date.now(), a = trouver(url);
    if (!possible(url, prog, t)) return null;
    if (a.mode === 'xc' || a.mode === 'xtream') {
      // …/live/U/P/123.m3u8, …/U/P/123.ts ou …/U/P/123
      var m = /^(https?:\/\/[^/]+(?:\/[^?]*?)??)(?:\/live)?\/([^/?]+)\/([^/?]+)\/(\d+)(?:\.\w+)?(?:\?.*)?$/.exec(url);
      if (!m) return null;
      var c = champs(prog.start);
      var minutes = Math.ceil((prog.stop - prog.start) / 60000) + 5;
      return m[1] + '/timeshift/' + m[2] + '/' + m[3] + '/' + minutes + '/' + c.Y + '-' + c.m + '-' + c.d + ':' + c.H + '-' + c.M + '/' + m[4] + '.ts';
    }
    if (a.mode === 'shift') {
      return url + (url.indexOf('?') < 0 ? '?' : '&') + remplir('utc={utc}&lutc={lutc}', prog, t);
    }
    if (!a.source) return null;
    if (a.mode === 'append' || !/^https?:/i.test(a.source)) return url + remplir(a.source, prog, t);
    return remplir(a.source, prog, t);
  }

  var Rattrapage = { noter: noter, noterXtream: noterXtream, noterM3u: noterM3u, oublier: oublier,
    reglerHorloge: reglerHorloge, horlogeConnue: horlogeConnue, possible: possible, adresse: adresse,
    archive: trouver };
  global.Rattrapage = Rattrapage;
  if (typeof module !== 'undefined' && module.exports) module.exports = Rattrapage;
})(typeof window !== 'undefined' ? window : globalThis);
