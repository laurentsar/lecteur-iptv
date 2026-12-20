/* agenda.js — ce que l'appli fait d'un programme à venir, sans affichage :
 *  - ceSoir() : l'émission de la soirée d'une chaîne ;
 *  - rappels  : « Me prévenir », gardés jusqu'au début de l'émission ;
 *  - séries   : « Enregistrer la série », règles rejouées à chaque chargement
 *    du guide pour programmer les épisodes qui viennent d'y apparaître ;
 *  - recherche d'émissions dans tout le guide, par leur titre.
 */
(function (global) {
  'use strict';

  var K_RAPPELS = 'iptv:rappels', K_SERIES = 'iptv:series';
  var MIN = 60000;
  var AVANCE_MS = MIN;            // prévenir une minute avant
  var RETARD_MS = 5 * MIN;        // au-delà, le rappel n'a plus d'intérêt
  var CRENEAU_MIN = 90;           // écart d'horaire accepté entre deux épisodes
  var ENCHAINE_MS = 10 * MIN;     // deux épisodes à la suite : un seul enregistrement
  var MARGE_FIN_MS = 5 * MIN;     // les émissions finissent souvent en retard
  var MEME_MS = 2 * 60 * MIN;     // décalage d'une même diffusion dans le guide

  function lire(k) {
    try { var v = JSON.parse(global.localStorage.getItem(k) || '[]'); return Array.isArray(v) ? v : []; }
    catch (e) { return []; }
  }
  function ecrire(k, v) { try { global.localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }

  // ---------- ce soir ----------
  // L'émission principale : la plus longue de celles qui commencent entre
  // 20 h 45 et 21 h 45, sinon celle qui est à l'antenne à 21 h 10.
  function ceSoir(progs, now) {
    var d = new Date(now); d.setHours(20, 45, 0, 0);
    var debut = d.getTime(), fin = debut + 60 * MIN, repere = debut + 25 * MIN;
    var choix = null, antenne = null;
    (progs || []).forEach(function (p) {
      if (!p || !p.titre) return;
      if (p.start >= debut && p.start <= fin && (!choix || p.stop - p.start > choix.stop - choix.start)) choix = p;
      if (p.start <= repere && p.stop > repere) antenne = p;
    });
    var p = choix || antenne;
    return p && p.start > now ? p : null;   // déjà commencée : « En ce moment » la montre
  }

  // ---------- rappels ----------
  function memeRappel(r, url, debut) { return r.url === url && r.debut === debut; }
  function rappels() { return lire(K_RAPPELS); }
  function aRappel(url, debut) { return rappels().some(function (r) { return memeRappel(r, url, debut); }); }
  function poserRappel(item, prog) {
    var liste = rappels().filter(function (r) { return !memeRappel(r, item.url, prog.start); });
    liste.push({ url: item.url, name: item.name || '', logo: item.logo || '', epgKey: item.epgKey || '', titre: prog.titre || item.name || '', debut: prog.start });
    return ecrire(K_RAPPELS, liste);
  }
  function oterRappel(url, debut) { ecrire(K_RAPPELS, rappels().filter(function (r) { return !memeRappel(r, url, debut); })); }
  // Le prochain rappel à montrer, ou null. Les périmés sont effacés ; celui
  // rendu reste en place tant que oterRappel() n'a pas confirmé l'affichage.
  function rappelDu(now) {
    var tous = rappels(), vivants = tous.filter(function (r) { return r && r.debut + RETARD_MS > now; });
    if (vivants.length !== tous.length) ecrire(K_RAPPELS, vivants);
    return vivants.filter(function (r) { return r.debut - AVANCE_MS <= now; })
      .sort(function (a, b) { return a.debut - b.debut; })[0] || null;
  }

  // ---------- séries ----------
  // « Koh-Lanta (S25 E3) », « Koh-Lanta S25E4 » et « Koh-Lanta » : même titre.
  function cleTitre(t) {
    return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/\bs\d+\s*[-.:,]?\s*ep?\s*\d+.*$/, ' ')
      .replace(/\b(saison|episode|ep\.?)\s*\d+.*$/, ' ')
      .replace(/[^a-z0-9]+/g, '');
  }
  function minuteDuJour(ms) { var d = new Date(ms); return d.getHours() * 60 + d.getMinutes(); }
  function series() { return lire(K_SERIES); }
  function trouver(liste, url, titre) {
    var c = cleTitre(titre);
    for (var i = 0; i < liste.length; i++) if (liste[i].url === url && liste[i].cle === c) return i;
    return -1;
  }
  function serieDe(url, titre) { var l = series(), i = trouver(l, url, titre); return i < 0 ? null : l[i]; }
  function poserSerie(item, prog, playlistId) {
    var liste = series(), i = trouver(liste, item.url, prog.titre);
    if (!cleTitre(prog.titre)) return null;
    if (i >= 0) liste.splice(i, 1);
    var regle = { url: item.url, name: item.name || '', epgKey: item.epgKey || '', titre: prog.titre, cle: cleTitre(prog.titre),
      minute: minuteDuJour(prog.start), playlistId: playlistId || '', exclus: [] };
    liste.push(regle);
    return ecrire(K_SERIES, liste) ? regle : null;
  }
  function oterSerie(url, titre) {
    var liste = series(), i = trouver(liste, url, titre);
    if (i >= 0) { liste.splice(i, 1); ecrire(K_SERIES, liste); }
  }
  // Épisode annulé à la main : la règle ne doit pas le reprogrammer.
  function exclure(prevu, now) {
    var liste = series(), i = trouver(liste, prevu.url, prevu.title);
    if (i < 0) return false;
    liste[i].exclus = (liste[i].exclus || []).filter(function (t) { return t > now - 24 * 60 * MIN; }).concat(prevu.startAtMs);
    return ecrire(K_SERIES, liste);
  }
  function estEpisode(regle, prog) {
    if (cleTitre(prog.titre) !== regle.cle) return false;
    var ecart = Math.abs(minuteDuJour(prog.start) - regle.minute);
    return Math.min(ecart, 1440 - ecart) <= CRENEAU_MIN;
  }

  /* Ce qu'il faut changer aux enregistrements programmés pour une règle.
   * progs : programmes de sa chaîne ; prevus : Recorder.listScheduled().
   * Rend { ajouter: [{titre,start,stop}], retirer: [prevu], conflits: [...] }.
   * Un seul enregistrement à la fois (RecordingService) : un épisode qui en
   * chevauche un autre n'est pas programmé, il est signalé. */
  function aProgrammer(regle, progs, prevus, now) {
    var blocs = [];
    (progs || []).filter(function (p) { return p.stop > now && estEpisode(regle, p); })
      .sort(function (a, b) { return a.start - b.start; })
      .forEach(function (p) {
        var b = blocs[blocs.length - 1];
        if (b && p.start - b.stop <= ENCHAINE_MS) b.stop = Math.max(b.stop, p.stop);
        else blocs.push({ titre: p.titre, start: p.start, stop: p.stop });
      });
    var r = { ajouter: [], retirer: [], conflits: [] }, restants = (prevus || []).slice();
    blocs.forEach(function (b) {
      if (b.start <= now) return;   // déjà commencé : laissé au bouton « Enregistrer »
      if ((regle.exclus || []).some(function (t) { return Math.abs(t - b.start) < MEME_MS; })) return;
      var stop = b.stop + MARGE_FIN_MS;
      var deja = restants.filter(function (s) {
        return s.url === regle.url && cleTitre(s.title) === regle.cle && Math.abs(s.startAtMs - b.start) < MEME_MS;
      })[0];
      if (deja && Math.abs(deja.startAtMs - b.start) < MIN && deja.endAtMs >= b.stop) return;
      var gene = restants.filter(function (s) {
        return s !== deja && s.startAtMs < b.stop && s.endAtMs - MARGE_FIN_MS > b.start;
      })[0];
      if (gene) { r.conflits.push({ titre: b.titre, start: b.start, avec: gene.title }); return; }
      if (deja) { r.retirer.push(deja); restants.splice(restants.indexOf(deja), 1); }   // horaire changé dans le guide
      r.ajouter.push({ titre: b.titre, start: b.start, stop: stop });
      restants.push({ url: regle.url, title: b.titre, startAtMs: b.start, endAtMs: stop });
    });
    return r;
  }

  // ---------- recherche dans les titres ----------
  var titresNormes = new Map();   // les mêmes titres reviennent sans cesse
  function norme(t) {
    var n = titresNormes.get(t);
    if (n === undefined) {
      n = ' ' + String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
      if (titresNormes.size > 60000) titresNormes.clear();
      titresNormes.set(t, n);
    }
    return n;
  }
  // Chaque programme une seule fois : les versions HD, FHD… d'une chaîne
  // partagent la même liste. La première chaîne trouvée la représente.
  function listesUniques(chaines, progsDe) {
    var vues = new Set(), r = [];
    (chaines || []).forEach(function (c) {
      var progs = progsDe(c);
      if (!progs || !progs.length || vues.has(progs)) return;
      vues.add(progs); r.push({ chaine: c, progs: progs });
    });
    return r;
  }
  // Émissions en cours ou à venir dont le titre contient le début de chaque
  // mot cherché : « foot » trouve « Football », « one » ne trouve pas « Champions ».
  function chercherEmissions(listes, texte, now) {
    var mots = norme(texte).split(' ').filter(Boolean), r = [];
    if (mots.join('').length < 3) return r;
    listes.forEach(function (l) {
      l.progs.forEach(function (p) {
        if (!p.titre || !(p.stop > now)) return;
        var t = norme(p.titre);
        if (mots.every(function (m) { return t.indexOf(' ' + m) >= 0; })) r.push({ chaine: l.chaine, prog: p });
      });
    });
    return r;
  }
  // Par heure ; la même diffusion sur des chaînes régionales compte une fois.
  function trierEmissions(trouvees) {
    var vues = new Set();
    return trouvees.filter(function (e) {
      var k = norme(e.prog.titre) + '|' + e.prog.start;
      return !vues.has(k) && vues.add(k);
    }).sort(function (a, b) { return a.prog.start - b.prog.start; });
  }

  var Agenda = {
    listesUniques: listesUniques, chercherEmissions: chercherEmissions, trierEmissions: trierEmissions,
    ceSoir: ceSoir, rappels: rappels, aRappel: aRappel, poserRappel: poserRappel, oterRappel: oterRappel, rappelDu: rappelDu,
    cleTitre: cleTitre, series: series, serieDe: serieDe, poserSerie: poserSerie, oterSerie: oterSerie, exclure: exclure, aProgrammer: aProgrammer
  };
  global.Agenda = Agenda;
  if (typeof module !== 'undefined' && module.exports) module.exports = Agenda;
})(typeof window !== 'undefined' ? window : globalThis);
