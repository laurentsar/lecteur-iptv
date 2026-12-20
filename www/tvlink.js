/* tvlink.js — « Envoyer sur la Fire TV » : une chaîne, ou toute la
 * configuration (playlists, favoris, clé TMDB) depuis Réglages.
 *
 * La Fire TV ne sait pas faire Chromecast : elle n'apparaît jamais dans le
 * sélecteur Cast. L'APK, lui, tourne dessus. Le plugin natif TvLink (voir
 * ci/patch_tv_link.py) fait donc écouter l'appli sur la TV et la fait
 * trouver par le téléphone sur le wifi (mDNS) ; ce fichier en est la partie
 * page :
 *  - sur la TV : la chaîne reçue s'ouvre comme si on l'avait choisie, et
 *    Réglages → Infos affiche le nom et l'adresse IP de la TV (repli quand
 *    la box filtre la recherche automatique) ;
 *  - sur le téléphone : la fenêtre de choix de la TV, ouverte par le bouton
 *    📲 du lecteur web (player.js). L'écran de lecture natif a son propre
 *    bouton, entièrement natif.
 * Sans le plugin (PWA, navigateur), rien ne s'affiche : une page web ne peut
 * ni chercher des appareils sur le réseau ni en écouter.
 */
(function (global) {
  'use strict';

  var PORT = 47800;
  var IP_KEY = 'iptv:tvlink:ip';

  function plugin() {
    return (global.Capacitor && global.Capacitor.isNativePlatform && global.Capacitor.isNativePlatform() &&
      global.Capacitor.Plugins && global.Capacitor.Plugins.TvLink) || null;
  }

  // info() est asynchrone : on la demande une fois, et les appelants
  // s'abonnent au résultat.
  var infoPromise = null;
  function info() {
    var P = plugin();
    if (!P) return Promise.resolve(null);
    if (!infoPromise) infoPromise = P.info().catch(function () { return null; });
    return infoPromise;
  }

  // Le bouton d'envoi n'a de sens que sur un appareil qui n'est pas lui-même
  // la TV (téléphone, tablette).
  function whenSender(cb) {
    info().then(function (i) { if (i && !i.tv) cb(); });
  }

  // Appareil Android TV / Google TV / Fire TV (réponse du système, voir
  // TvLink.isTv dans ci/patch_tv_link.py) — jamais appelé ailleurs.
  function whenTv(cb) {
    info().then(function (i) { if (i && i.tv) cb(); });
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function lsGet(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  // « 192.168.1.20 » ou « 192.168.1.20:47800 ».
  function parseAdresse(txt) {
    var s = String(txt || '').trim();
    var m = /^([^:\s]+)(?::(\d{1,5}))?$/.exec(s);
    if (!m) return null;
    return { host: m[1], port: m[2] ? parseInt(m[2], 10) : PORT };
  }

  // Fenêtre de choix : TV trouvées au fil de la recherche + saisie d'IP.
  // media = { url, title, live, logo, epgKey } ; onSent appelé après un
  // envoi accepté par la TV.
  function choisir(media, onSent) {
    var P = plugin();
    if (!P || !media || !media.url) return;
    return fenetre({
      titre: '📲 Diffuser sur la TV',
      partage: true,
      envoi: function (host, port) {
        return P.send({
          host: host, port: port, url: media.url, title: media.title || '',
          live: media.live !== false, logo: media.logo || '', epgKey: media.epgKey || ''
        });
      },
      onSent: onSent
    });
  }

  // Envoi de la configuration (playlists, favoris, clé TMDB) à la TV : rien
  // à retaper à la télécommande. config = texte JSON de Store.exportConfig.
  function envoyerConfig(config, onSent) {
    var P = plugin();
    if (!P || !config) return;
    return fenetre({
      titre: '📲 Envoyer la configuration à la TV',
      envoi: function (host, port) { return P.sendConfig({ host: host, port: port, config: config }); },
      onSent: onSent
    });
  }

  // o = { titre, partage (bouton « Partage d'écran »), envoi(host, port) →
  // promesse, onSent(nom) }
  function fenetre(o) {
    var P = plugin();
    var handles = [];
    var fond = el('div', 'tvlink-fond');
    var carte = el('div', 'remote-panel-card tvlink-carte');
    carte.setAttribute('role', 'dialog');
    carte.setAttribute('aria-label', o.titre.replace(/^\S+\s/, ''));
    carte.appendChild(el('div', 'tracks-title', o.titre));
    // Partage d'écran du téléphone (panneau « Diffuser » d'Android) : seule
    // voie vers une Fire TV sous Vega OS, où Lecteur IPTV ne s'installe pas.
    var partage = el('button', 'version-item tvlink-partage', '🖥 Partage d\'écran (Diffuser)');
    partage.style.display = 'block';
    partage.style.width = '100%';
    if (o.partage) carte.appendChild(partage);
    var statut = el('p', 'hint', 'Recherche des TV équipées de Lecteur IPTV sur le wifi…');
    carte.appendChild(statut);
    var liste = el('div');
    carte.appendChild(liste);

    var ligne = el('div', 'row tvlink-ip');
    var champ = el('input');
    champ.type = 'text';
    champ.inputMode = 'decimal';
    champ.placeholder = 'Adresse IP (ex. 192.168.1.20)';
    champ.value = lsGet(IP_KEY);
    var btnIp = el('button', 'ghost', 'Envoyer');
    ligne.appendChild(champ);
    ligne.appendChild(btnIp);
    carte.appendChild(ligne);
    var annuler = el('button', 'ghost tvlink-annuler', 'Annuler');
    carte.appendChild(annuler);
    fond.appendChild(carte);
    document.body.appendChild(fond);

    var ferme = false;
    function fermer() {
      if (ferme) return;
      ferme = true;
      clearTimeout(minuteur);
      handles.forEach(function (h) { try { h.remove(); } catch (e) {} });
      P.stopDiscovery().catch(function () {});
      if (fond.parentNode) fond.parentNode.removeChild(fond);
    }

    function envoyer(host, port, nom) {
      statut.textContent = 'Envoi vers ' + nom + '…';
      o.envoi(host, port).then(function () {
        fermer();
        if (o.onSent) o.onSent(nom);
      }).catch(function (e) {
        statut.textContent = 'Envoi impossible : ' + ((e && e.message) || e);
      });
    }

    var trouvees = {};
    function ajouter(d) {
      if (!d || !d.name || ferme) return;
      if (trouvees[d.name]) liste.removeChild(trouvees[d.name]);
      var b = el('button', 'version-item', '📺 ' + d.name);
      b.style.display = 'block';
      b.style.width = '100%';
      b.addEventListener('click', function () { envoyer(d.host, d.port, d.name); });
      trouvees[d.name] = b;
      liste.appendChild(b);
      statut.textContent = 'Choisis :';
      if (!liste.querySelector(':focus')) b.focus();
    }
    function retirer(d) {
      if (d && trouvees[d.name]) { liste.removeChild(trouvees[d.name]); delete trouvees[d.name]; }
    }

    partage.addEventListener('click', function () {
      P.openScreenCast().then(function () {
        fermer();
        if (global.AppToast) global.AppToast('Choisis la TV, puis reviens dans Lecteur IPTV.');
      }).catch(function () {
        statut.textContent = 'Ce téléphone n\'ouvre pas le panneau de diffusion depuis une appli : ' +
          'volet du haut → « Diffuser » (ou « Smart View », « Caster »), puis choisis la TV.';
      });
    });

    btnIp.addEventListener('click', function () {
      var a = parseAdresse(champ.value);
      if (!a) { statut.textContent = 'Adresse invalide.'; return; }
      lsSet(IP_KEY, champ.value.trim());
      envoyer(a.host, a.port, a.host);
    });
    annuler.addEventListener('click', fermer);
    fond.addEventListener('click', function (e) { if (e.target === fond) fermer(); });

    var minuteur = setTimeout(function () {
      if (!Object.keys(trouvees).length) {
        statut.textContent = o.partage
          ? 'Aucune TV équipée de Lecteur IPTV trouvée : utilise le partage d\'écran. ' +
            '(Appli ouverte sur la TV mais invisible ? Tape son adresse IP, affichée sur la TV dans Réglages → Infos.)'
          : 'Aucune TV trouvée. Ouvre Lecteur IPTV sur la TV, ou tape son adresse IP, affichée sur la TV dans Réglages → Infos.';
      }
    }, 8000);

    Promise.all([P.addListener('device', ajouter), P.addListener('deviceLost', retirer)]).then(function (hs) {
      if (ferme) { hs.forEach(function (h) { h.remove(); }); return; }
      handles = hs;
      return P.startDiscovery();
    }).catch(function () {
      statut.textContent = 'Recherche automatique impossible : tape l\'adresse IP de la TV.';
    });
    (o.partage ? partage : champ).focus();
    return { fermer: fermer };
  }

  // ---------- côté téléphone : télécommande de la TV ----------
  // Choix de la TV (même fenêtre que l'envoi), puis un pavé : flèches, OK,
  // Retour, chaînes, volume, et surtout un champ pour écrire sur la TV avec
  // le clavier du téléphone. Les touches sont rejouées sur l'écran affiché
  // par la TV (ci/patch_tv_link.py, /telecommande).
  function telecommande() {
    var P = plugin();
    if (!P || !P.telecommande) return;
    var cible = null;
    fenetre({
      titre: '📲 Télécommande : choisis la TV',
      // Ordre vide : simple vérification que la TV répond.
      envoi: function (host, port) {
        cible = { host: host, port: port };
        return P.telecommande({ host: host, port: port, touche: '' });
      },
      onSent: function (nom) { pave(cible, nom); }
    });
  }

  function pave(cible, nom) {
    var P = plugin();
    var fond = el('div', 'tvlink-fond');
    var carte = el('div', 'remote-panel-card tvlink-carte pave-carte');
    carte.setAttribute('role', 'dialog');
    carte.appendChild(el('div', 'tracks-title', '📲 ' + nom));
    var statut = el('p', 'hint', '');
    function envoyer(o) {
      o.host = cible.host; o.port = cible.port;
      return P.telecommande(o).then(function () { statut.textContent = ''; }).catch(function (e) {
        statut.textContent = 'TV injoignable : ' + ((e && e.message) || e);
      });
    }
    function bouton(texte, touche, cls) {
      var b = el('button', 'pave-touche' + (cls ? ' ' + cls : ''), texte);
      b.type = 'button';
      b.addEventListener('click', function () { envoyer({ touche: touche }); });
      return b;
    }
    var grille = el('div', 'pave-grille');
    [['', ''], ['▲', 'UP'], ['', ''], ['◀', 'LEFT'], ['OK', 'OK'], ['▶', 'RIGHT'], ['', ''], ['▼', 'DOWN'], ['', '']].forEach(function (c) {
      grille.appendChild(c[1] ? bouton(c[0], c[1], c[1] === 'OK' ? 'pave-ok' : '') : el('span'));
    });
    carte.appendChild(grille);
    var ligne1 = el('div', 'pave-ligne');
    ligne1.appendChild(bouton('↩ Retour', 'BACK'));
    ligne1.appendChild(bouton('🏠 Accueil', 'HOME'));
    ligne1.appendChild(bouton('⏯', 'PLAYPAUSE'));
    carte.appendChild(ligne1);
    var ligne2 = el('div', 'pave-ligne');
    ligne2.appendChild(bouton('CH −', 'CH_DOWN'));
    ligne2.appendChild(bouton('CH +', 'CH_UP'));
    ligne2.appendChild(bouton('🔉', 'VOL_DOWN'));
    ligne2.appendChild(bouton('🔊', 'VOL_UP'));
    carte.appendChild(ligne2);
    var ecrire = el('div', 'row tvlink-ip');
    var champ = el('input');
    champ.type = 'text';
    champ.placeholder = 'Écrire sur la TV (champ sélectionné)';
    champ.setAttribute('autocapitalize', 'off');
    var btnEcrire = el('button', 'ghost', 'Envoyer');
    btnEcrire.addEventListener('click', function () {
      if (!champ.value) return;
      envoyer({ texte: champ.value }).then(function () { champ.value = ''; });
    });
    ecrire.appendChild(champ);
    ecrire.appendChild(btnEcrire);
    carte.appendChild(ecrire);
    carte.appendChild(statut);
    var fermer = el('button', 'ghost tvlink-annuler', 'Fermer');
    fermer.addEventListener('click', function () { if (fond.parentNode) fond.parentNode.removeChild(fond); });
    carte.appendChild(fermer);
    fond.appendChild(carte);
    document.body.appendChild(fond);
  }

  // ---------- côté TV : saisie par QR code ----------
  // La TV sert elle-même une page de formulaire (ci/patch_tv_link.py,
  // /saisie) : le téléphone la scanne et l'ouvre dans son navigateur, sans
  // appli à installer. Code à usage unique dans l'adresse ; la playlist
  // reçue passe par la même confirmation que l'envoi depuis l'appli.
  var fenetreQr = null;

  function fermerQr() {
    var P = plugin();
    if (P && P.oublierSaisie) P.oublierSaisie().catch(function () {});
    if (fenetreQr && fenetreQr.parentNode) fenetreQr.parentNode.removeChild(fenetreQr);
    fenetreQr = null;
  }

  function saisieQr() {
    var P = plugin();
    if (!P || !P.saisieUrl || fenetreQr) return;
    P.saisieUrl().then(function (r) {
      var fond = el('div', 'tvlink-fond');
      var carte = el('div', 'remote-panel-card tvlink-carte qr-carte');
      carte.setAttribute('role', 'dialog');
      carte.appendChild(el('div', 'tracks-title', '📱 Saisir depuis le téléphone'));
      carte.appendChild(el('p', 'hint', 'Scanne ce code avec l\'appareil photo du téléphone (même wifi que la TV), ' +
        'remplis la page qui s\'ouvre, puis accepte sur la TV.'));
      var zone = el('div', 'qr-zone');
      if (global.qrcode) {
        var qr = global.qrcode(0, 'M');
        qr.addData(r.url);
        qr.make();
        zone.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 3, scalable: true });
      }
      carte.appendChild(zone);
      carte.appendChild(el('p', 'hint qr-url', 'Ou tape cette adresse dans le navigateur : ' + r.url));
      var fermer = el('button', 'ghost', 'Fermer');
      fermer.addEventListener('click', fermerQr);
      carte.appendChild(fermer);
      fond.appendChild(carte);
      fond.addEventListener('click', function (e) { if (e.target === fond) fermerQr(); });
      document.body.appendChild(fond);
      fenetreQr = fond;
      fermer.focus();
    }).catch(function (e) {
      if (global.AppToast) global.AppToast('QR code indisponible : ' + ((e && e.message) || e));
    });
  }

  // Le bouton n'a de sens que sur la TV qui reçoit (appli ouverte, wifi).
  function whenReceiver(cb) {
    info().then(function (i) { if (i && i.tv && i.receiving) cb(); });
  }

  // ---------- côté TV : réception ----------
  // Configuration reçue du téléphone : gardée jusqu'à ce que l'appli
  // (app.js) s'abonne, elle demande alors confirmation avant d'importer.
  var configRecue = null;
  var surConfig = null;
  function onConfig(cb) {
    surConfig = cb;
    if (configRecue) { var c = configRecue; configRecue = null; cb(c); }
  }

  function initReception() {
    var P = plugin();
    if (!P) return;
    P.addListener('config', function (c) {
      if (!c || !c.config) return;
      fermerQr();
      if (surConfig) surConfig(c); else configRecue = c;
    });
    P.addListener('play', function (m) {
      if (!m || !m.url || !global.Player) return;
      global.Player.open(m.url, m.title || '', { live: m.live !== false, logo: m.logo || '', epgKey: m.epgKey || '' });
    });
    info().then(function (i) {
      var box = document.getElementById('tvLinkInfo');
      if (!box || !i || !i.tv) return;
      var txt = document.getElementById('tvLinkInfoTxt');
      if (i.receiving) {
        txt.textContent = 'Cette TV s\'appelle « ' + i.name + ' » sur le réseau. Depuis le téléphone : bouton 📲 du lecteur ' +
          'pour une chaîne, Réglages → « 📲 Envoyer à la TV » pour les playlists' +
          (i.ip ? ' — ou adresse IP à saisir : ' + i.ip + (i.port !== PORT ? ':' + i.port : '') : '') + '.';
      } else {
        txt.textContent = 'Réception indisponible (port réseau occupé ?). Relance l\'appli.';
      }
      box.style.display = '';
    });
  }

  initReception();

  global.TvLinkUI = { whenTv: whenTv, whenSender: whenSender, choisir: choisir, envoyerConfig: envoyerConfig, onConfig: onConfig,
    telecommande: telecommande, saisieQr: saisieQr, fermerQr: fermerQr, qrOuvert: function () { return !!fenetreQr; }, whenReceiver: whenReceiver, parseAdresse: parseAdresse };
})(window);
