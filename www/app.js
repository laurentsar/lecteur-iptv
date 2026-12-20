/* app.js — interface du Lecteur IPTV : onglets, playlists, grilles de
 * chaînes/films/séries, favoris, lecture. Toutes les données (playlists,
 * identifiants, favoris) restent en local (localStorage / IndexedDB). */
(function () {
  'use strict';

  var PAGE_SIZE = 60;
  var GUIDE_PAGE = 40;
  var PX_PER_MIN = 2; // échelle de l'agenda : 1h = 120px, 24h = 2880px
  var DAY_MS = 86400000;

  var state = {
    playlist: null,
    m3uData: null,        // { epgUrl, items }
    epgMap: null,          // XMLTV : { channelId: [{start,stop,titre}] }
    epgLoading: false,
    epgError: null,        // message si le chargement du guide TV a échoué (voir kickEpg), affiché dans l'onglet Guide
    epgFailedUrl: null,    // dernière URL EPG en échec, pour ne pas la retenter à chaque rendu du Guide
    epgDebug: null,        // { url, channelCount } — diagnostic affiché dans le Guide (chargement réussi mais sans correspondance)
    xtreamCats: { direct: null, films: null, series: null }, // [{id,label}]
    activeCategory: { direct: '', films: '', series: '' },
    shown: { direct: PAGE_SIZE, films: PAGE_SIZE, series: PAGE_SIZE, guide: GUIDE_PAGE, radio: PAGE_SIZE },
    xtreamItems: { direct: null, films: null, series: null }, // chargés à la demande par catégorie
    directView: 'bouquets',   // 'liste' | 'bouquets'
    guideDayOffset: 0,
    unlockedAdult: {}, // catégories « adulte » déverrouillées cette session (code PIN) — remis à zéro à chaque lancement de l'app
    zapSource: [], // chaînes en direct actuellement listées (Direct + Guide), telles quelles
    zapList: null, // version prête pour le zapping du lecteur, construite à la demande (voir zapList())
    groupesM3u: {}, // groupes d'une playlist M3U par type, triés une fois (voir renderKind)
    searchCache: {}, // pools chargés pour la recherche universelle (Accueil), par kindKey — voir searchPool()
    xtreamAllDirectCache: null, // Promise mémorisée du fetch « toutes les chaînes » (Xtream), voir ensureAllDirectItems()
    bouquetsAllCountries: false // vue Bouquets : false = seulement les bouquets français par défaut (voir renderBouquetTiles)
  };

  // Liste consultée par player.js pour zapper à la chaîne suivante/précédente
  // (swipe, télécommande virtuelle, numéro de chaîne) : mise à jour à chaque
  // rendu d'une liste de chaînes en direct, dans l'ordre affiché.
  // Construite à la DEMANDE : elle n'est lue que par le lecteur (zapping), et
  // la fabriquer à chaque rendu allouait dix mille objets pour une liste que
  // l'on ne consulte qu'en ouvrant une chaîne — filtrage et copie compris.
  // On garde ici la source, et la liste n'est calculée qu'au premier accès.
  function setZapList(items) {
    state.zapSource = items;
    state.zapList = null;
  }
  function zapList() {
    if (!state.zapList) {
      state.zapList = (state.zapSource || [])
        .filter(function (it) { return it.url && !looksLikeSeparator(it.name); })
        .map(function (it) { return { url: it.url, name: it.name, epgKey: it.epgKey || null, logo: it.logo || null, chno: it.chno || '' }; });
    }
    return state.zapList;
  }
  // Chaînes favorites (direct uniquement), pour la section « Favoris » de la
  // télécommande virtuelle du lecteur — toujours disponible via Store, même
  // si l'onglet Direct/Guide n'a pas encore été ouvert cette session.
  function zapFavoris() {
    return Store.getFavoris()
      .filter(function (f) { return (f.kind === 'direct' || f.kind === 'live') && !isHiddenChannel(f.name); })
      .map(function (f) { return { url: f.url, name: f.name, logo: f.logo || null }; });
  }
  // Utilisés par hasync.js (synchronisation des favoris via Home Assistant) :
  // il tourne en tâche de fond et doit pouvoir prévenir l'utilisateur et
  // rafraîchir la liste quand la fusion change quelque chose.
  window.AppToast = toast;
  window.AppFavoris = {
    refresh: function () {
      if (isTabActive('maliste')) renderFavoris();
      renderAccueil();
    }
  };

  window.AppZap = {
    list: zapList,
    favoris: zapFavoris,
    epgNow: function (epgKey, name) { return (epgKey || name) ? Epg.nowNext(state.epgMap, epgKey, name) : null; },
    byNumber: function (num) {
      num = String(num).replace(/^0+(?=\d)/, '');
      return zapList().filter(function (it) { return it.chno; })
        .find(function (it) { return String(it.chno).replace(/^0+(?=\d)/, '') === num; }) || null;
    },
    // Même recherche, mais dans TOUT le catalogue direct (voir
    // chaineParNumero) : utilisée quand le numéro n'est pas dans la liste
    // affichée.
    byNumberPartout: function (num) { return chaineParNumero(num); },
    // Pour le lecteur natif (voir l'évènement « number » dans player.js).
    catalogue: function () { return catalogueNumerote(); },
    setListe: function (items) { setZapList(items); },
    // Une chaîne vient d'être ouverte : la rangée « Dernières chaînes » suit.
    chaineOuverte: function () { setTimeout(function () { if (isTabActive('accueil')) majAccueil(); }, 400); },
    // Émission en cours reprise au début, depuis le lecteur natif.
    revoirPossible: function (url, epgKey, name) {
      var e = window.AppZap.epgNow(epgKey, name);
      return !!(e && e.now && Rattrapage.possible(url, e.now));
    },
    revoir: function (url, epgKey, name, logo) {
      var e = window.AppZap.epgNow(epgKey, name);
      if (e && e.now) revoirEmission({ url: url, name: name, epgKey: epgKey, logo: logo }, e.now);
    },
    // Rappel accepté depuis le lecteur natif, qui vient de se refermer.
    ouvrirRappel: function () { if (dernierRappel) ouvrirChaineRappel(dernierRappel); }
  };

  // Menus du cinéma VR (vr.html les appelle par window.opener) :
  // www/vr-menus.js, avec ce dont ils ont besoin de l'application.
  (function () {
    var menus = VrMenus.creer({
      playlist: function () { return state.playlist; },
      ensureM3uLoaded: ensureM3uLoaded, ensureXtreamCats: ensureXtreamCats,
      ensureXtreamItems: ensureXtreamItems, xtreamCfg: xtreamCfg,
      zapFavoris: zapFavoris, looksLikeSeparator: looksLikeSeparator
    });
    Object.keys(menus).forEach(function (k) { window.AppZap[k] = menus[k]; });
  })();

  /* Numérotation des chaînes, pour le zapping au numéro.
   *
   * La numérotation du fournisseur est prise quand elle existe (« num » d'un
   * compte Xtream, tvg-chno d'une M3U). Sinon — beaucoup de M3U n'en ont
   * pas —, le numéro est la position de la chaîne dans la playlist (1, 2, 3…),
   * pour que les touches chiffres de la télécommande servent quand même. Le
   * catalogue complet est celui déjà mis en cache (24 h, voir xtream.js) :
   * aucune requête de plus en usage normal. */
  function catalogueNumerote() {
    var pl = state.playlist;
    if (!pl) return Promise.resolve([]);
    var p = pl.type === 'm3u'
      ? ensureM3uLoaded().then(function (data) {
          return (data.items || []).filter(function (it) { return it.kind === 'live' && it.url && !looksLikeSeparator(it.name); })
            .map(function (it) { return { url: it.url, name: it.name, epgKey: it.tvgId || null, logo: it.tvgLogo || null, chno: it.tvgChno || '' }; });
        })
      : ensureAllDirectItems().then(function (items) {
          return items.filter(function (it) { return it.kind === 'direct' && it.url; });
        });
    return p.then(function (items) {
      var avecNumero = items.some(function (it) { return it.chno; });
      return avecNumero ? items : items.map(function (it, i) { return Object.assign({}, it, { chno: String(i + 1) }); });
    });
  }

  function chaineParNumero(num) {
    num = String(num).replace(/^0+(?=\d)/, '');
    return catalogueNumerote().then(function (items) {
      return items.find(function (it) { return it.chno && String(it.chno).replace(/^0+(?=\d)/, '') === num; }) || null;
    }).catch(function () { return null; });
  }

  // Touches chiffres HORS du lecteur (listes, accueil) : comme sur un
  // décodeur, on tape le numéro et la chaîne se lance après une courte pause.
  // Le lecteur, lui, gère ses propres chiffres (voir player.js).
  (function () {
    var tampon = '', minuteur = null;
    document.addEventListener('keydown', function (e) {
      if (e.key < '0' || e.key > '9' || e.key.length !== 1) return;
      var ae = document.activeElement;
      if (ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.isContentEditable)) return;
      var ov = document.querySelector('.player-overlay.show, #playerOverlay.show');
      if (ov) return;
      if (!state.playlist) return;
      e.preventDefault();
      tampon += e.key;
      toast('📺 Chaîne n° ' + tampon);
      clearTimeout(minuteur);
      minuteur = setTimeout(function () {
        var n = tampon; tampon = '';
        chaineParNumero(n).then(function (item) {
          if (!item) { toast('Aucune chaîne n° ' + n); return; }
          // Zapping (+/−, chiffres, y compris dans le lecteur natif) sur tout
          // le catalogue numéroté, pas seulement sur la dernière liste vue.
          return catalogueNumerote().then(function (tout) {
            setZapList(tout);
            Player.open(item.url, item.name, { live: true, epgKey: item.epgKey, logo: item.logo });
          });
        });
      }, 1500);
    });
  })();

  // Noms de chaînes, bouquets et radios par défaut : www/catalogue.js.
  var isHiddenChannel = Catalogue.isHiddenChannel, resetNameCaches = Catalogue.resetNameCaches,
    channelFamilyKey = Catalogue.channelFamilyKey, excludeRadio = Catalogue.excludeRadio,
    excludeHidden = Catalogue.excludeHidden, groupChannels = Catalogue.groupChannels,
    iconFor = Catalogue.iconFor, iconForBouquet = Catalogue.iconForBouquet,
    isFrenchBouquet = Catalogue.isFrenchBouquet, isAdultGroup = Catalogue.isAdultGroup,
    matchesSearch = Catalogue.matchesSearch;

  // Cases à cocher des Réglages qui ne touchent qu'au stockage et à
  // l'affichage : www/options.js.
  var setupModeTv = Options.setupModeTv, setupFiltreNuit = Options.setupFiltreNuit,
    setupLecteurNatif = Options.setupLecteurNatif, setupReprendreChaine = Options.setupReprendreChaine,
    setupFondSonore = Options.setupFondSonore;

  // ---------- utilitaires ----------
  function $(sel) { return document.querySelector(sel); }
  function $id(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  // Rend un <div> cliquable navigable au clavier/D-pad (télécommande TV) :
  // un <div> n'entre pas dans l'ordre de tabulation par défaut, contrairement
  // à <button>. Entrée/Espace déclenchent le clic, comme un vrai bouton.
  var LONG_PRESS_MS = 550;
  function isSelectKey(e) { return e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar'; }

  function makeFocusable(node) {
    node.tabIndex = 0;
    var downAt = 0, longFired = false;
    node.addEventListener('keydown', function (e) {
      if (!isSelectKey(e)) return;
      e.preventDefault();
      // Sans appui long déclaré, on garde le comportement d'un vrai bouton :
      // action dès l'enfoncement.
      if (!node._longPress) { node.click(); return; }
      if (e.repeat) {
        if (!downAt) return;   // touche enfoncée ailleurs, voir keyup
        // Les télécommandes qui répètent la touche permettent de déclencher
        // l'appui long sans attendre le relâchement (retour immédiat).
        if (!longFired && Date.now() - downAt >= LONG_PRESS_MS) { longFired = true; node._longPress(); }
        return;
      }
      downAt = Date.now();
      longFired = false;
    });
    node.addEventListener('keyup', function (e) {
      if (!isSelectKey(e) || !node._longPress) return;
      // OK enfoncé sur un AUTRE élément (onglet, bouquet) qui a donné le
      // focus à celui-ci avant le relâchement : sans cette garde, downAt = 0
      // passait pour un appui très long — favori ajouté ou menu « Masquer »
      // ouvert sans qu'on l'ait demandé.
      var depuis = downAt;
      downAt = 0;
      if (longFired) { longFired = false; return; }
      if (!depuis) return;
      // Filet pour les télécommandes qui n'émettent aucune répétition.
      if (Date.now() - depuis >= LONG_PRESS_MS) node._longPress();
      else node.click();
    });
    return node;
  }

  // Appui long (doigt, souris ou touche OK de la télécommande) sur un élément
  // par ailleurs cliquable. Le clic qui suit un appui long est annulé, sinon
  // un ajout aux favoris ouvrirait la chaîne dans la foulée.
  function setLongPress(node, fn) {
    var timer = null, fired = false, x0 = 0, y0 = 0;
    function start(e) {
      fired = false;
      x0 = e.clientX || 0; y0 = e.clientY || 0;
      clearTimeout(timer);
      timer = setTimeout(function () { fired = true; fn(); }, LONG_PRESS_MS);
    }
    function cancel() { clearTimeout(timer); }
    node.addEventListener('pointerdown', start);
    node.addEventListener('pointerup', cancel);
    node.addEventListener('pointercancel', cancel);
    node.addEventListener('pointerleave', cancel);
    // Défilement de la liste au doigt : ce n'est pas un appui long.
    node.addEventListener('pointermove', function (e) {
      if (Math.abs((e.clientX || 0) - x0) > 10 || Math.abs((e.clientY || 0) - y0) > 10) cancel();
    });
    node.addEventListener('click', function (e) {
      if (!fired) return;
      fired = false;
      e.preventDefault();
      e.stopPropagation();
    }, true);
    node._longPress = fn;
  }
  var toastTimer;
  function toast(msg) {
    var t = $id('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }
  // Exposé pour player.js (chargé avant app.js, mais n'appelle ceci qu'en
  // réaction à un évènement plus tard — window.AppToast existe déjà à ce
  // moment-là) : le bouton Cast de l'en-tête est utilisable en parcourant les
  // listes, sans chaîne ouverte ni survol du lecteur — #toast est le seul
  // retour visible dans ce cas, la barre de statut du lecteur étant masquée.
  window.AppToast = toast;

  // ---------- onglets ----------
  function goTab(name) {
    document.documentElement.dataset.onglet = name;
    document.querySelectorAll('.tab').forEach(function (b) { b.classList.toggle('active', b.dataset.tab === name); });
    document.querySelectorAll('.panel').forEach(function (p) { p.classList.toggle('active', p.id === 'tab-' + name); });
    ouvrirPlus(/^(radio|youtube|jeux)$/.test(name));
    if (name === 'accueil') renderAccueil();
    else if (name === 'direct') renderKind('direct');
    else if (name === 'films') { $id('filmDetail').style.display = 'none'; $id('filmsRacine').style.display = ''; renderKind('films'); }
    else if (name === 'series') { $id('serieDetail').style.display = 'none'; $id('seriesRacine').style.display = ''; renderKind('series'); }
    else if (name === 'guide') renderGuide(true);
    else if (name === 'radio') renderRadio();
    else if (name === 'youtube') { if (window.YouTubeTab) YouTubeTab.render(); }
    else if (name === 'maliste') { renderFavoris(); renderEnregistrements(); }
    else if (name === 'reglages') { afficherJournal(); renderPlaylists(); renderGroupesPerso(); if (window.HaSync) HaSync.mount($id('haSyncPanel')); }
    scheduleStartFocus();
  }
  // Télécommande TV : livré à lui-même, le WebView place le curseur dans le
  // premier champ de recherche de la page au démarrage. Le clavier virtuel
  // s'ouvre alors par-dessus l'interface, et le D-pad n'en sort qu'au prix de
  // plusieurs pressions — l'appli paraît bloquée dans la barre de recherche.
  // On place donc le focus sur la première tuile du panneau (bouquet ou
  // chaîne), à défaut sur l'onglet actif (un <button> : jamais de clavier
  // virtuel), au démarrage puis après chaque changement d'onglet. Le
  // rattrapage du démarrage cesse dès que l'utilisateur a agi lui-même — il
  // peut vouloir chercher aussitôt.
  var userActed = false;
  ['pointerdown', 'keydown'].forEach(function (evt) {
    document.addEventListener(evt, function () { userActed = true; }, true);
  });

  // Première tuile réellement utile du panneau affiché : un bouquet ou une
  // chaîne plutôt que la barre de recherche (qui ouvre le clavier virtuel)
  // ou un onglet (qui demande une descente de plus au D-pad).
  function firstContentItem() {
    var panel = document.querySelector('.panel.active');
    if (!panel) return null;
    // Fiche film ou série ouverte : « Regarder », ou la première saison.
    var fiche = panel.querySelector('#filmDetail, #serieDetail');
    if (fiche && fiche.style.display !== 'none') return pick(fiche.querySelectorAll('button.primary, summary'));
    // Android TV, onglet Direct : on entre par le bouquet affiché.
    if (panel.id === 'tab-direct' && estAtv()) return bouquetActifTv();
    // Une tuile d'abord ; à défaut seulement (liste encore vide), un filtre.
    var found = pick(panel.querySelectorAll('.scene3d')) ||
      pick(panel.querySelectorAll('.now-ligne, .carte')) ||
      pick(panel.querySelectorAll('.guide-chan')) ||
      pick(panel.querySelectorAll('.chip, .version-item')) ||
      // Les Réglages n'ont ni tuile ni filtre : leur contenu, ce sont les
      // catégories (<summary>). Sans cette ligne, le focus retombait sur
      // l'onglet actif, et depuis la barre d'onglets la télécommande ne
      // trouvait plus comment entrer dans la page — les réglages étaient
      // inatteignables (constaté sur les deux télés).
      pick(panel.querySelectorAll('summary'));
    return found;

    function pick(nodes) {
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (n.tabIndex < 0 || n.disabled || !n.offsetParent) continue;
        return n;
      }
      return null;
    }
  }

  // Le focus n'est jamais volé à autre chose qu'un champ de recherche, un
  // onglet ou le néant : un champ de saisie ouvert dans une fenêtre (phrase
  // secrète d'import, code PIN) garde le sien.
  function focusStart() {
    var ae = document.activeElement;
    var estRecherche = ae && ae.tagName === 'INPUT' && ae.type === 'search';
    var estOnglet = !!(ae && ae.classList && ae.classList.contains('tab'));
    if (ae && ae !== document.body && !estRecherche && !estOnglet) return;
    if (estRecherche) ae.blur();
    var cible = firstContentItem() || document.querySelector('.tab.active');
    if (cible && cible !== ae) cible.focus();
  }

  // Les listes arrivent après coup (playlist M3U chargée en tâche de fond) :
  // on retente le placement du focus quelques fois plutôt qu'une seule, et on
  // abandonne dès que l'utilisateur navigue lui-même.
  var focusToken = 0;
  var dernierGeste = 0;
  ['pointerdown', 'keydown'].forEach(function (evt) {
    document.addEventListener(evt, function () { focusToken++; dernierGeste = Date.now(); }, true);
  });

  // Filet valable pour TOUTE l'appli : dès qu'un champ de recherche récupère
  // le focus sans qu'on l'ait visé (le WebView le fait de lui-même après
  // chaque gros rendu — entrée dans un bouquet, changement d'onglet, retour
  // d'un détail), on le rend à la première tuile. Le clavier virtuel ne
  // s'ouvre donc jamais tout seul.
  //
  // « Sans qu'on l'ait visé » = aucun geste de l'utilisateur dans les
  // dernières 400 ms : atteindre le champ au D-pad (une flèche) ou le
  // toucher du doigt reste possible, c'est le focus spontané qui est repris.
  var FOCUS_GESTE_MS = 400;
  document.addEventListener('focusin', function (e) {
    var t = e.target;
    if (!t || t.tagName !== 'INPUT' || t.type !== 'search') return;
    if (Date.now() - dernierGeste < FOCUS_GESTE_MS) return;
    t.blur();
    var cible = firstContentItem() || document.querySelector('.tab.active');
    if (cible) cible.focus();
  });

  // Clavier virtuel qui recouvre le champ actif (constaté sur le formulaire
  // « Ajouter une playlist », assez bas dans l'onglet Réglages) : en renfort
  // de android:windowSoftInputMode="adjustResize" côté natif (voir
  // ci/patch_manifest.py, qui laisse la WebView se redimensionner
  // correctement quand le clavier apparaît), on fait aussi remonter
  // explicitement le champ visé une fois le clavier animé à l'écran —
  // utile aussi sur la PWA, où adjustResize n'existe pas.
  document.addEventListener('focusin', function (e) {
    var t = e.target;
    if (!t || !/^(INPUT|TEXTAREA)$/.test(t.tagName)) return;
    setTimeout(function () { t.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 300);
  });

  // Liste arrivée après la dernière tentative (gros compte Xtream, guide) :
  // elle prend le focus, sauf si l'utilisateur a bougé entre-temps.
  var jetonAttendu = -1;
  function focusSiLibre() { if (jetonAttendu === focusToken) focusStart(); }

  function scheduleStartFocus() {
    var jeton = ++focusToken;
    jetonAttendu = jeton;
    [0, 150, 400, 900, 1600].forEach(function (d) {
      setTimeout(function () { if (jeton === focusToken) focusStart(); }, d);
    });
  }

  document.getElementById('tabs').addEventListener('click', function (e) {
    var b = e.target.closest('.tab');
    if (!b) return;
    if (b.id === 'tabPlus') { ouvrirPlus(!$id('tabs').classList.contains('plus')); return; }
    goTab(b.dataset.tab);
  });
  function ouvrirPlus(ouvert) {
    $id('tabs').classList.toggle('plus', ouvert);
    $id('tabPlus').setAttribute('aria-expanded', String(ouvert));
  }
  // Logo/titre de l'en-tête : retour à l'accueil en un tap, comme le logo
  // d'un site web — makeFocusable() lui donne aussi Entrée/Espace (clavier,
  // D-pad TV), un <div> n'étant pas nativement activable au clavier.
  document.documentElement.dataset.onglet = 'accueil';
  $id('btnRetour').addEventListener('click', goBack);   // casque VR : pas de touche Retour
  makeFocusable($id('brandHome')).addEventListener('click', function () { goTab('accueil'); });
  window.AppNav = { goHome: function () { goTab('accueil'); }, premier: firstContentItem };

  // Touche « Maison » (clavier physique/Bluetooth, ou télécommande TV quand
  // le navigateur/WebView la reçoit encore comme un évènement clavier — le
  // vrai bouton HOME Android est intercepté par le système avant l'appli et
  // ne peut pas être capté ici) : ramène directement à l'onglet Accueil,
  // comme le bouton 🏠 du lecteur.
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Home') return;
    if (document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) return;
    if (window.Player) Player.close();
    goTab('accueil');
  });

  // Bouton « retour » matériel — téléphone (bouton/geste système Android)
  // ou télécommande (touche Retour), les deux envoient le même évènement
  // système KEYCODE_BACK côté Android, relayé ici par le plugin Capacitor
  // « App » (contrairement à Maison ci-dessus, jamais reçu comme un simple
  // évènement clavier) : ferme d'abord le lecteur ou le détail ouvert,
  // sinon revient à l'onglet Accueil, sinon quitte l'appli.
  // Ordre du plus « au-dessus » au plus « en dessous » : chaque étape ne
  // referme QUE l'élément le plus haut actuellement visible, jamais deux
  // d'un coup — un retour = un pas en arrière, jamais un saut qui
  // surprend l'utilisateur. Chaque cas est vérifié par sa propre
  // condition de visibilité plutôt que supposé à partir d'un autre état,
  // pour rester correct même si plusieurs éléments se retrouvaient
  // ouverts en même temps.
  function goBack() {
    if (window.ClavierEcran && ClavierEcran.estOuvert()) { ClavierEcran.fermer(false); return; }
    if (window.TvLinkUI && TvLinkUI.qrOuvert && TvLinkUI.qrOuvert()) { TvLinkUI.fermerQr(); return; }
    var confirmModal = $id('confirmModal');
    if (confirmModal && confirmModal.style.display !== 'none') { closeConfirmModal(false); return; }
    var pinModal = $id('pinModal');
    if (pinModal && pinModal.style.display !== 'none') { closePinModal(false); return; }
    if ($id('rappelModal').style.display !== 'none') { fermerRappel(); return; }
    if ($id('progModal').style.display !== 'none') { closeProgModal(); return; }
    var versionPicker = $id('versionPicker');
    if (versionPicker && versionPicker.style.display !== 'none') { hideVersionPicker(); return; }
    if (window.Player && Player.isOpen && Player.isOpen()) {
      // Sous-panneaux internes au lecteur (télécommande, menu Sources/
      // Qualité/Audio/Sous-titres) : un premier retour les referme sans
      // quitter la lecture, un second ferme le lecteur lui-même.
      if (Player.closeTopOverlay && Player.closeTopOverlay()) return;
      Player.close();
      return;
    }
    var filmDetail = $id('filmDetail');
    if (filmDetail && filmDetail.style.display !== 'none') { filmDetail.style.display = 'none'; $id('filmsRacine').style.display = ''; rendreFocus('filmsRacine'); return; }
    var serieDetail = $id('serieDetail');
    if (serieDetail && serieDetail.style.display !== 'none') { serieDetail.style.display = 'none'; $id('seriesRacine').style.display = ''; rendreFocus('seriesRacine'); return; }
    var activeTab = document.querySelector('.tab.active');
    // Depuis la liste des chaînes d'un bouquet (onglet Direct), un premier
    // retour ramène à la grille des bouquets — l'étape de navigation
    // intermédiaire équivalente aux fiches film/série ci-dessus — avant de
    // quitter l'onglet au retour suivant.
    if (activeTab && activeTab.dataset.tab === 'direct' && estAtv()) {
      // Deux volets : des chaînes, Retour ramène au bouquet ; du bouquet, à l'accueil.
      var ae = document.activeElement, actif = bouquetActifTv();
      if (actif && ae && ae.closest('#listeDirect, #scene3d, #tab-direct .toolbar, #plusDirect')) { actif.focus(); return; }
      goTab('accueil');
      return;
    }
    if (activeTab && activeTab.dataset.tab === 'direct' && (state.directView === 'liste' || state.directView === '3d')) {
      // Le focus revient sur le bouquet quitté (voir renderBouquetTiles), et
      // les bouquets étrangers restent dépliés s'ils l'étaient.
      var tous = state.bouquetsAllCountries;
      state.bouquetRetour = state.activeCategory.direct;
      switchDirectView('bouquets', tous);
      scheduleStartFocus();
      return;
    }
    if (activeTab && activeTab.dataset.tab !== 'accueil') { goTab('accueil'); return; }
    quitterAppli();
  }

  // Fiche film/série refermée : le focus revient sur la carte qui l'avait
  // ouverte (encore en place), sinon la télécommande repartait du haut.
  var derniereCarte = {};
  document.addEventListener('focusin', function (e) {
    var t = e.target;
    var racine = t && t.closest && t.closest('.carte') && t.closest('#filmsRacine, #seriesRacine');
    if (racine) derniereCarte[racine.id] = { grille: t.parentNode, rang: Array.prototype.indexOf.call(t.parentNode.children, t) };
  });
  function rendreFocus(racineId) {
    // Par rang : la grille est redessinée pendant que la fiche est ouverte.
    var d = derniereCarte[racineId], c = d && d.grille.children[d.rang];
    if (c && c.tabIndex >= 0 && c.offsetParent) { c.focus(); return; }
    scheduleStartFocus();
  }

  // Quitter ferme l'appli pour de bon : processus et radio en arrière-plan
  // compris, rien ne reste derrière (voir ci/patch_exit.py côté Android).
  // Un enregistrement en cours, lui, continue jusqu'au bout.
  function quitterAppli() {
    if (window.TizenTV && TizenTV.actif) { TizenTV.quitter(); return; }
    if (window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.App && Capacitor.Plugins.App.exitApp) Capacitor.Plugins.App.exitApp();
  }
  // Touche Retour de la télécommande Samsung (voir tizen-tv.js).
  window.AppNav.back = goBack;
  if (window.Capacitor && Capacitor.isNativePlatform && Capacitor.isNativePlatform() && Capacitor.Plugins && Capacitor.Plugins.App) {
    Capacitor.Plugins.App.addListener('backButton', goBack);
  }

  // ---------- chargement de la playlist active ----------
  function xtreamCfg(pl) {
    // Playlist active : l'adresse retenue (secours éventuel), sinon la
    // dernière qui a marché, sinon celle saisie.
    var serveur = (state.playlist && pl.id === state.playlist.id && state.serveur) || pl.serveurOk || pl.serveur;
    return { serveur: serveur, utilisateur: pl.utilisateur, motDePasse: pl.motDePasse };
  }

  // Après un import (restauration sur un appareil vide), les playlists sont
  // en mémoire mais aucune n'est active : l'appli continue d'afficher « Aucune
  // playlist », comme si l'import avait échoué. On en active donc une
  // d'office, sauf si l'utilisateur en avait déjà choisi une.
  function activerPremierePlaylist() {
    // Store.addPlaylist() désigne déjà la première playlist comme active en
    // mémoire persistante, mais l'état de l'appli (state.playlist), lui, reste
    // vide : l'en-tête affiche « Aucune playlist » et les onglets sont vides
    // jusqu'au prochain démarrage. C'est donc state.playlist — et pas
    // l'identifiant stocké — qui dit s'il reste quelque chose à faire.
    if (state.playlist) return;
    var pls = Store.getPlaylists();
    if (!pls.length) return;
    var id = Store.getActivePlaylistId();
    if (!pls.some(function (p) { return p.id === id; })) id = pls[0].id;
    setActivePlaylist(id);
    refreshOnOpen();
    renderPlaylists();
    renderAccueil();
  }

  // ---------- adresse du serveur (secours, voir serveurs.js) ----------
  // Adresse retenue pour la playlist active pendant cette session, et
  // adresses vues en panne (exclues au prochain choix).
  function serveurActif() {
    var pl = state.playlist;
    if (!pl) return Promise.resolve(null);
    if (!state.serveurPromise) {
      state.serveurPromise = Serveurs.choisir(pl, function (o) { return Net.joignable(o + '/'); }, state.serveursHS)
        .then(function (o) {
          state.serveur = o;
          if (o && o !== Serveurs.origine(pl.serveurOk) && Serveurs.candidats(pl).length > 1) {
            Store.updatePlaylist(pl.id, { serveurOk: o });
            pl.serveurOk = o;
            Net.note('↪ serveur retenu : ' + o);
          }
          return o;
        });
    }
    return state.serveurPromise;
  }
  // Une requête a échoué sur l'adresse retenue : on l'exclut et on en
  // choisit une autre. Rend true s'il reste une autre adresse à essayer.
  function basculerServeur() {
    var pl = state.playlist;
    if (!pl || !state.serveur || Serveurs.candidats(pl).length < 2) return Promise.resolve(false);
    var hs = state.serveur;
    state.serveursHS = (state.serveursHS || []).concat([hs]);
    if (Serveurs.candidats(pl).every(function (o) { return state.serveursHS.indexOf(o) >= 0; })) return Promise.resolve(false);
    state.serveurPromise = null;
    Net.note('✖ serveur en panne : ' + hs + ' — essai des adresses de secours');
    return serveurActif().then(function (o) { return !!o && o !== hs; });
  }
  // Lien de lecture réécrit vers l'adresse retenue (voir player.js).
  window.AppUrlVivante = function (url) {
    var pl = state.playlist;
    return pl ? Serveurs.reecrire(url, pl, state.serveur || Serveurs.origine(pl.serveurOk)) : url;
  };

  function setActivePlaylist(id) {
    Store.setActivePlaylistId(id);
    state.serveur = null; state.serveurPromise = null; state.serveursHS = [];
    state.playlist = Store.getPlaylists().find(function (p) { return p.id === id; }) || null;
    state.m3uData = null; state.epgMap = null; state.epgLoading = false; state.epgError = null; state.epgFailedUrl = null; state.epgDebug = null; state.epgEchecs = 0; clearTimeout(essaiGuide);
    state.xtreamCats = { direct: null, films: null, series: null };
    state.xtreamItems = { direct: null, films: null, series: null };
    state.activeCategory = { direct: '', films: '', series: '' };
    state.shown = { direct: PAGE_SIZE, films: PAGE_SIZE, series: PAGE_SIZE, guide: GUIDE_PAGE, radio: PAGE_SIZE };
    state.guideDayOffset = 0;
    state.searchCache = {};
    Rattrapage.oublier();
    state.archivesPretes = false;
    state.xtreamAllDirectCache = null;
    state.bouquetsAllCountries = false;
    state.abonnement = null; state.abonnementFin = null;
    verifierAbonnement();
    state.groupesM3u = {};
    resetNameCaches();
    updateHeader();
  }

  // Recharge la playlist active depuis le fournisseur : pour le M3U, le
  // fichier n'est sinon jamais re-téléchargé après le premier ajout (mis en
  // cache indéfiniment) ; pour le Xtream, les catégories/chaînes ne sont
  // gardées qu'en mémoire le temps de la session, donc vider ce cache
  // suffit à forcer un nouvel appel au serveur au prochain affichage.
  function refreshActivePlaylist() {
    var pl = state.playlist;
    if (!pl) return;
    toast('Actualisation…');
    var afterRefresh = function () {
      state.xtreamCats = { direct: null, films: null, series: null };
      state.xtreamItems = { direct: null, films: null, series: null };
      state.searchCache = {};
      state.xtreamAllDirectCache = null;
      state.shown = { direct: PAGE_SIZE, films: PAGE_SIZE, series: PAGE_SIZE, guide: GUIDE_PAGE, radio: PAGE_SIZE };
      renderAccueil();
      toast('Playlist actualisée');
    };
    if (pl.type === 'm3u') {
      ensureM3uLoaded(true).then(afterRefresh).catch(function (err) { toast('Erreur : ' + err.message); });
    } else {
      Xtream.oublier(xtreamCfg(pl)).then(afterRefresh);
    }
  }

  // Comme refreshActivePlaylist, mais silencieux et déclenché tout seul à
  // l'ouverture de l'appli (le Xtream, lui, a son propre cache de 24 h dans
  // xtream.js) : sans ce rafraîchissement, le M3U resterait en cache
  // indéfiniment. Se fait en tâche de fond, sans bloquer
  // l'affichage initial (qui utilise le cache existant) ; si l'onglet
  // concerné est déjà ouvert quand les données fraîches arrivent, on le
  // re-affiche pour qu'elles apparaissent sans action de l'utilisateur.
  function refreshOnOpen() {
    var pl = state.playlist;
    if (!pl || pl.type !== 'm3u' || pl.m3uUpload) return;
    // Une fois par 24 h au plus : retélécharger toute la playlist à chaque
    // ouverture était perçu comme « la playlist se synchronise à chaque
    // ouverture ». Le bouton 🔄 reste là pour forcer.
    Store.cacheGet(pl.id).then(function (c) {
      if (c && c.fetchedAt && Date.now() - c.fetchedAt < 24 * 3600 * 1000) return;
      return ensureM3uLoaded(true).then(function () {
      state.searchCache = {};
      if (isTabActive('direct')) renderKind('direct');
      else if (isTabActive('films')) renderKind('films');
      else if (isTabActive('series')) renderKind('series');
      else if (isTabActive('radio')) renderRadio();
      else if (isTabActive('guide')) renderGuide(false);
      });
    }).catch(function () {}); // échec silencieux : on garde les données déjà affichées
  }

  function updateHeader() {
    $id('activePlaylistLabel').textContent = state.playlist
      ? state.playlist.nom + ' · ' + (state.playlist.type === 'xtream' ? 'Xtream Codes' : 'M3U')
      : 'Aucune playlist';
  }

  // Playlist M3U complète, sur l'adresse retenue ; en cas d'échec, on
  // essaie les adresses de secours une à une. Grosse playlist : 3 min.
  function telechargerM3u(pl) {
    return serveurActif().then(function (o) {
      return Net.fetchText(o ? Serveurs.remplacerOrigine(pl.m3uUrl, o) : pl.m3uUrl, 180000);
    }).catch(function (err) {
      return basculerServeur().then(function (ok) {
        if (!ok) throw err;
        return telechargerM3u(pl);
      });
    });
  }

  function ensureM3uLoaded(force) {
    var pl = state.playlist;
    if (!pl || pl.type !== 'm3u') return Promise.resolve(null);
    if (force) { state.groupesM3u = {}; resetNameCaches(); }
    if (state.m3uData && !force) return Promise.resolve(state.m3uData);
    var got = force ? Promise.resolve(null) : Store.cacheGet(pl.id);
    return got.then(function (cached) {
      if (cached && !force) { state.m3uData = cached; kickEpg(); return cached; }
      var textPromise = pl.m3uUpload
        ? Store.rawGet(pl.id).then(function (t) { if (!t) throw new Error('Fichier introuvable — réimporte la playlist.'); return t; })
        : telechargerM3u(pl);
      return textPromise.then(function (text) {
        var parsed = M3U.parse(text);
        var data = { epgUrl: parsed.epgUrl || pl.epgUrl || null, items: parsed.items, fetchedAt: Date.now() };
        state.m3uData = data;
        Store.cacheSet(pl.id, data);
        kickEpg();
        return data;
      });
    });
  }

  // Source EPG : XMLTV déclaré par la playlist M3U (url-tvg), ou export
  // XMLTV standard des panels Xtream Codes (xmltv.php) — une seule requête
  // couvrant toutes les chaînes, indexée par id de chaîne (= stream_id pour
  // Xtream, selon la convention standard de ces panels).
  var essaiGuide = null;
  function kickEpg(relance) {
    var pl = state.playlist;
    if (!pl || (state.epgMap && !relance) || state.epgLoading) return;
    var url = pl.type === 'm3u'
      // state.m3uData peut encore être vide à ce stade (kickEpg est appelé
      // au tout début de renderGuide(), avant même que ensureM3uLoaded()
      // n'ait fini de parser la playlist) : dans ce cas rien à faire ici,
      // ensureM3uLoaded() rappelle kickEpg() lui-même une fois les données
      // (et l'éventuelle URL EPG déclarée en tête de M3U) disponibles.
      // Dernier recours avant d'abandonner : beaucoup de playlists M3U sont
      // servies par un panel Xtream Codes (.../get.php?username=...) sans
      // déclarer d'url-tvg. Le guide existe pourtant, au même endroit
      // (.../xmltv.php) — c'est le cas le plus fréquent de « Guide vide ».
      ? ((state.m3uData && state.m3uData.epgUrl) || pl.epgUrl || Xtream.xmltvFromM3uUrl(pl.m3uUrl))
      : Xtream.xmltvUrl(xtreamCfg(pl));
    if (!url) {
      state.epgError = (pl.type === 'm3u' && !state.m3uData) ? null // pas encore su, pas la peine d'inquiéter pour rien
        : pl.type === 'm3u' ? 'Aucune URL de guide TV (EPG) trouvée — ni dans la playlist, ni déduite du serveur, ni renseignée dans Réglages.'
        : 'Guide TV indisponible sur ce compte Xtream.';
      return;
    }
    // Une URL en échec n'est pas retentée à chaque rendu (renderGuide()
    // appelle kickEpg() à chaque affichage), mais par essaiGuide, plus tard.
    if (state.epgFailedUrl === url && !relance) return;
    state.epgLoading = true;
    state.epgError = null;
    state.epgFailedUrl = null;
    clearTimeout(essaiGuide);
    // Filet de sécurité si aucune réponse n'arrivait jamais. Plus long que
    // les délais de la couche réseau (net.js, telechargerGuide), qui donnent
    // un message plus précis.
    var EPG_TIMEOUT_MS = 15 * 60000;
    var fini = false;
    function encoreUtile() { return !fini && state.playlist === pl; }
    var timeoutId = setTimeout(function () { rate(new Error('le serveur ne répond pas (délai dépassé)')); }, EPG_TIMEOUT_MS);
    function rate(err) {
      if (!encoreUtile()) return;
      fini = true;
      clearTimeout(timeoutId);
      state.epgLoading = false;
      state.epgFailedUrl = url;
      // Un guide plus ancien est affiché : pas d'alerte, juste un autre essai.
      state.epgError = state.epgMap ? null : 'Chargement du guide TV impossible : ' + err.message;
      Net.note('✖ guide : ' + err.message);
      console.warn('EPG', err.message);
      // 1 min, 5 min, puis toutes les 15 min.
      var attente = [1, 5][state.epgEchecs || 0] || 15;
      state.epgEchecs = (state.epgEchecs || 0) + 1;
      state.epgProchain = Date.now() + attente * 60000;
      essaiGuide = setTimeout(function () { if (state.playlist === pl) kickEpg(true); }, attente * 60000);
      if (isTabActive('guide')) renderGuide(false);
      if (isTabActive('accueil')) majAccueil();
    }
    function poser(map) {
      state.epgMap = map; state.epgFailedUrl = null; state.epgError = null;
      // Diagnostic affiché dans le Guide (voir renderGuide) : le
      // chargement peut réussir (pas d'erreur réseau/XML) tout en ne
      // contenant aucun programme exploitable pour ces chaînes
      // précisément (identifiants/noms qui ne concordent pas avec la
      // source EPG) — sans ce chiffre, ce cas est indiscernable d'un
      // guide qui n'a simplement pas encore chargé.
      state.epgDebug = { url: url, channelCount: Object.keys(map).length, leger: leger };
      if (isTabActive('direct')) renderKind('direct');
      if (isTabActive('guide')) renderGuide(false);
      if (isTabActive('accueil')) majAccueil();
      if (completerRecherche) completerRecherche();
      if (isTabActive('maliste')) majListe('listeFavoris', renderFavoris);
      preparerArchives();
    }
    // Même adresse de serveur que la playlist (secours compris).
    function telecharger(opts) {
      return serveurActif().then(function () { return Epg.fetchXmltv(window.AppUrlVivante(url), opts); }).catch(function (err) {
        return basculerServeur().then(function (ok) { if (!ok) throw err; return telecharger(opts); });
      });
    }
    // Guide déjà analysé et encore frais : on repart de la copie locale
    // (IndexedDB) plutôt que de retélécharger et réanalyser des dizaines de
    // mégaoctets de XMLTV à chaque lancement — voir Store.epgGet/epgSet.
    // Périmée, elle est montrée en attendant la nouvelle.
    // Guide allégé : seulement les chaînes de la playlist, et sur un appareil
    // à petite mémoire (Fire TV Stick) seulement aujourd'hui et demain. La
    // copie locale dépend des deux : sa clé change si la playlist change.
    var leger = Epg.appareilLeger();
    chainesPourEpg().then(function (items) {
      var voulues = Epg.chainesVoulues(items);
      var cle = url + '#' + (voulues ? voulues.signature : 'tout') + (leger ? '#leger' : '');
      return Store.epgGet(cle).then(function (cached) {
        if (cached) { Net.note('✔ cache EPG (' + Object.keys(cached).length + ' chaînes)'); return cached; }
        Net.note('… EPG absent du cache ou périmé : téléchargement' +
          (voulues ? ' (filtré sur ' + items.length + ' chaînes)' : '') + (leger ? ', aujourd\'hui et demain' : ''));
        return Store.epgVieux(cle).then(function (vieux) {
          if (vieux && encoreUtile() && !state.epgMap) { Net.note('… ancien guide affiché en attendant'); poser(vieux); }
          return telecharger({ voulues: voulues, leger: leger });
        }).then(function (map) {
          // Réponse sans aucun programme (page d'erreur du serveur) : ne
          // doit pas remplacer un guide valable.
          if (!Object.keys(map).length) throw new Error('le serveur a renvoyé un guide vide');
          // écriture en tâche de fond ; un échec est noté dans le journal réseau
          Store.epgSet(cle, map).then(function () { Net.note('✔ EPG enregistré en cache'); },
            function (e) { Net.note('✖ EPG NON enregistré en cache : ' + ((e && e.message) || e)); });
          return map;
        });
      });
    }).then(function (map) {
      if (!encoreUtile()) return;   // délai dépassé, ou playlist changée entre-temps
      fini = true;
      clearTimeout(timeoutId);
      state.epgLoading = false;
      state.epgEchecs = 0;
      poser(map);
      suivreSeries();
      // Appli laissée ouverte : guide renouvelé de temps en temps.
      essaiGuide = setTimeout(function () { if (state.playlist === pl) kickEpg(true); }, 6.5 * 3600 * 1000);
    }).catch(rate);
  }

  // Chaînes en direct de la playlist active ({ epgKey, epgId, name }), pour
  // ne garder du guide que leurs programmes. [] si la liste n'est pas
  // disponible : le guide est alors gardé en entier.
  function chainesPourEpg() {
    var pl = state.playlist;
    if (pl && pl.type === 'm3u') {
      var items = (state.m3uData && state.m3uData.items) || [];
      return Promise.resolve(items.map(function (it) { return { epgKey: it.tvgId || null, name: it.name }; }));
    }
    return ensureAllDirectItems().then(function (list) {
      return (list || []).map(function (it) { return { epgKey: it.epgKey, epgId: it.epgId, name: it.name }; });
    }).catch(function () { return []; });
  }

  // Les favoris enregistrés avant la v3.22 n'ont pas de clé de guide : celle
  // d'un compte Xtream est le numéro du flux, sinon le nom de la chaîne suffit.
  function cleEpg(item) { return item.epgKey || (item.streamId != null ? String(item.streamId) : null); }
  function nowNextFor(item) {
    if (!state.epgMap || (!cleEpg(item) && !item.name)) return null;
    return Epg.nowNext(state.epgMap, cleEpg(item), item.name);
  }

  /* Archives du fournisseur (bouton « Revoir »), une fois le guide chargé.
   * Compte Xtream : déjà notées avec les chaînes. M3U : attributs catchup, et
   * si la playlist vient d'un panel Xtream, la liste des chaînes de ce panel,
   * seul endroit où les archives sont indiquées. */
  function preparerArchives() {
    var pl = state.playlist;
    if (!pl || pl.type !== 'm3u' || state.archivesPretes || !state.m3uData) return;
    state.archivesPretes = true;
    var items = state.m3uData.items || [];
    items.forEach(function (it) { if (it.archive) Rattrapage.noterM3u(it.url, it.archive); });
    var cfg = Xtream.cfgFromM3uUrl(pl.m3uUrl);
    if (!cfg) return;
    Xtream.liveStreams(cfg).then(function (liste) {
      if (state.playlist !== pl || !Array.isArray(liste)) return;
      var parId = {};
      liste.forEach(function (x) { if (Number(x.tv_archive) === 1) parId[x.stream_id] = x; });
      items.forEach(function (it) {
        var m = it.kind === 'live' && /\/(\d+)(?:\.\w+)?(?:\?.*)?$/.exec(it.url || '');
        if (m && parId[m[1]]) Rattrapage.noterXtream(it.url, parId[m[1]]);
      });
    }).catch(function () { /* pas d'API : pas de bouton « Revoir » */ });
  }

  function revoirEmission(item, prog) {
    var lien = Rattrapage.adresse(item.url, prog);
    if (!lien) { toast('Cette émission n’est plus disponible chez le fournisseur.'); return; }
    Player.open(lien, prog.titre + ' · ' + item.name, { live: false, logo: item.logo });
  }

  function epgBadge(item) {
    var info = nowNextFor(item);
    if (!info || !info.now) return null;
    // Seulement l'émission en cours : la suivante encombrait les vignettes
    // pour une information qu'on ne cherche pas en zappant. Elle est
    // affichée dans le Guide (ligne « Ensuite », voir renderGuide).
    return el('div', 'carte-epg', '▶ ' + info.now.titre);
  }

  function isTabActive(name) { var p = $id('tab-' + name); return p && p.classList.contains('active'); }

  function ensureXtreamCats(kindKey, dejaBascule) {
    var pl = state.playlist;
    if (state.xtreamCats[kindKey]) return Promise.resolve(state.xtreamCats[kindKey]);
    return serveurActif().then(function () { return chargerXtreamCats(kindKey); }).catch(function (err) {
      if (dejaBascule) throw err;
      return basculerServeur().then(function (ok) { if (!ok) throw err; return ensureXtreamCats(kindKey, true); });
    });
  }
  function chargerXtreamCats(kindKey) {
    var pl = state.playlist;
    var cfg = xtreamCfg(pl);
    var call = kindKey === 'direct' ? Xtream.liveCategories(cfg)
      : kindKey === 'films' ? Xtream.vodCategories(cfg)
      : Xtream.seriesCategories(cfg);
    return call.then(function (cats) {
      var list = (Array.isArray(cats) ? cats : []).map(function (c) { return { id: c.category_id, label: c.category_name }; });
      state.xtreamCats[kindKey] = list;
      return list;
    });
  }

  function ensureXtreamItems(kindKey, categoryId, dejaBascule) {
    return serveurActif().then(function () { return chargerXtreamItems(kindKey, categoryId); }).catch(function (err) {
      if (dejaBascule) throw err;
      return basculerServeur().then(function (ok) { if (!ok) throw err; return ensureXtreamItems(kindKey, categoryId, true); });
    });
  }
  function chargerXtreamItems(kindKey, categoryId) {
    var pl = state.playlist;
    var cfg = xtreamCfg(pl);
    var call = kindKey === 'direct' ? Xtream.liveStreams(cfg, categoryId)
      : kindKey === 'films' ? Xtream.vodStreams(cfg, categoryId)
      : Xtream.seriesList(cfg, categoryId);
    return call.then(function (raw) {
      var list = Array.isArray(raw) ? raw : [];
      var catLabel = (state.xtreamCats[kindKey] || []).reduce(function (acc, c) { acc[c.id] = c.label; return acc; }, {});
      return list.map(function (s) {
        if (kindKey === 'direct') {
          var groupLabel = catLabel[s.category_id] || '';
          var adresse = Xtream.streamUrl(cfg, 'live', s.stream_id, 'm3u8');
          Rattrapage.noterXtream(adresse, s);
          return { key: 'xt:live:' + pl.id + ':' + s.stream_id, kind: /radio/i.test(groupLabel) ? 'radio' : 'direct', name: s.name,
            logo: s.stream_icon, group: groupLabel, url: adresse,
            streamId: s.stream_id, epgKey: String(s.stream_id), epgId: s.epg_channel_id || '',
            chno: s.num != null ? String(s.num) : '' };
        }
        if (kindKey === 'films') {
          return { key: 'xt:vod:' + pl.id + ':' + s.stream_id, kind: 'films', name: s.name,
            logo: s.stream_icon, group: catLabel[s.category_id] || '', url: Xtream.streamUrl(cfg, 'vod', s.stream_id, s.container_extension || 'mp4'),
            streamId: s.stream_id };
        }
        return { key: 'xt:series:' + pl.id + ':' + s.series_id, kind: 'series', name: s.name,
          logo: s.cover, group: catLabel[s.category_id] || '', seriesId: s.series_id };
      });
    });
  }

  // Fetch « toutes les chaînes » (Xtream, sans filtre de catégorie) partagé
  // et mémorisé pour toute la session (jusqu'au changement de playlist) —
  // sinon chaque usage (sélection « Tous les bouquets », vue Bouquets,
  // Guide, recherche universelle) déclenchait son propre appel réseau
  // complet, lent sur une grosse playlist. Attend d'abord les catégories
  // (mémorisées elles aussi) pour que les libellés de groupe/la détection
  // radio soient correctement renseignés.
  function ensureAllDirectItems() {
    if (!state.xtreamAllDirectCache) {
      state.xtreamAllDirectCache = ensureXtreamCats('direct').then(function () { return ensureXtreamItems('direct', ''); });
    }
    return state.xtreamAllDirectCache;
  }

  // ---------- rendu générique d'une grille ----------
  // Anti-rebond des champs de recherche : chaque frappe relançait un rendu
  // complet (filtrage du pool entier, puis reconstruction de la grille), et
  // ces rendus se cumulaient au rythme des frappes — très sensible au clavier
  // virtuel d'une télé, où chaque lettre se saisit à la télécommande. On
  // attend une courte pause de saisie, et on ne fait rien du tout si le texte
  // n'a pas changé (répétition de touche, touches de navigation).
  var SEARCH_DEBOUNCE_MS = 220;
  function onSearchInput(inputId, fn) {
    var input = $id(inputId);
    if (!input) return;
    var timer = null;
    var dernier = input.value;
    var croix = ajouterBoutonEffacer(input, function () { dernier = ''; fn(); });
    input.addEventListener('input', function () {
      if (croix) croix.classList.toggle('on', !!input.value);
      if (input.value === dernier) return;
      dernier = input.value;
      clearTimeout(timer);
      timer = setTimeout(fn, SEARCH_DEBOUNCE_MS);
    });
  }

  // Croix d'effacement : indispensable à la télécommande, où vider un champ
  // revient sinon à appuyer autant de fois qu'il y a de caractères. La
  // WebView Android n'affiche pas la croix native de <input type="search">.
  function ajouterBoutonEffacer(input, apres) {
    if (!input || !input.parentNode) return null;
    var wrap = el('div', 'champ-rech');
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    var b = el('button', 'rech-clear', '✕');
    b.type = 'button';
    b.setAttribute('aria-label', 'Effacer la recherche');
    if (input.value) b.classList.add('on');
    b.addEventListener('click', function () {
      input.value = '';
      b.classList.remove('on');
      input.focus();
      apres();
    });
    wrap.appendChild(b);
    return b;
  }


  // Les catégories ne bougent pas d'un rendu à l'autre (seule la sélection
  // change), alors que renderKind() est rappelé à chaque frappe de recherche :
  // on reconstruit les puces seulement quand la LISTE change vraiment, sinon
  // on se contente de déplacer la surbrillance.
  function signatureCats(cats, kindKey) {
    return kindKey + '|' + (cats || []).map(function (c) { return c.id; }).join('~');
  }

  function renderChips(container, cats, kindKey, onPick) {
    var sig = signatureCats(cats, kindKey);
    var actif = state.activeCategory[kindKey] || '';
    if (container.dataset.catsSig === sig) {
      Array.prototype.forEach.call(container.children, function (b) {
        b.classList.toggle('active', (b.dataset.catId || '') === actif);
      });
      return;
    }
    container.innerHTML = '';
    container.dataset.catsSig = sig;
    if (!cats || !cats.length) return;
    var all = el('button', 'chip' + (actif === '' ? ' active' : ''), 'Toutes');
    all.dataset.catId = '';
    all.addEventListener('click', function () { onPick(''); });
    container.appendChild(all);
    cats.forEach(function (c) {
      var b = el('button', 'chip' + (actif === c.id ? ' active' : ''), c.label || c.id);
      b.dataset.catId = c.id;
      b.addEventListener('click', function () { onPick(c.id); });
      container.appendChild(b);
    });
  }

  // Menu dépliant (natif <select>) pour choisir un bouquet en mode Liste/
  // Tuile — plus maniable qu'une rangée de puces quand une playlist compte
  // des dizaines de catégories. Utilisé pour En direct uniquement (voir
  // #chipsDirect dans index.html, un <select> plutôt qu'un <div class="chips">).
  function renderCategorySelect(select, cats, kindKey, onPick) {
    select.style.display = '';
    var sig = signatureCats(cats, kindKey);
    // Mêmes catégories : une playlist en compte parfois plusieurs centaines,
    // inutile de recréer toutes les <option> à chaque frappe de recherche.
    if (select.dataset.catsSig !== sig) {
      select.innerHTML = '';
      select.dataset.catsSig = sig;
      var optAll = document.createElement('option');
      optAll.value = ''; optAll.textContent = 'Tous les bouquets';
      select.appendChild(optAll);
      (cats || []).forEach(function (c) {
        var o = document.createElement('option');
        o.value = c.id; o.textContent = c.label || c.id;
        select.appendChild(o);
      });
    }
    select.value = state.activeCategory[kindKey] || '';
    select.onchange = function () { onPick(select.value); };
  }

  // ---------- code PIN (bouquets/catégories « adulte ») ----------
  // Facultatif : tant qu'aucun code PIN n'est défini, rien n'est masqué.
  // Détection par nom de catégorie (groupe M3U ou catégorie Xtream) —
  // aucune liste de contenus, juste une heuristique sur le nom.

  // Masqués (retirés de partout) et verrouillés par l'utilisateur (appui
  // long sur un bouquet), en plus de la détection « adulte » par le nom.
  function groupesPerso() {
    return state.playlist ? Store.groupesDe(state.playlist.id) : { masques: {}, verrouilles: {} };
  }

  function filterAdultLocked(items) {
    var pin = Store.getParentalPin();
    var perso = groupesPerso();
    var aMasquer = Object.keys(perso.masques).length > 0;
    if (!pin && !aMasquer) return { visible: items, locked: {} };
    var visible = [], locked = {};
    items.forEach(function (it) {
      var groupName = (it.group || it.groupTitle || '').trim();
      var key = groupName.toLowerCase();
      if (groupName && perso.masques[key]) return;
      if (pin && groupName && (isAdultGroup(groupName) || perso.verrouilles[key]) && !state.unlockedAdult[key]) {
        if (!locked[key]) locked[key] = { label: groupName, count: 0 };
        locked[key].count++;
      } else {
        visible.push(it);
      }
    });
    return { visible: visible, locked: locked };
  }

  function appendLockedCards(container, locked, onUnlock) {
    Object.keys(locked).forEach(function (key) {
      var info = locked[key];
      var card = el('div', 'carte-lock');
      card.appendChild(el('div', 'carte-lock-ico', '🔒'));
      var txt = el('div', 'carte-lock-txt');
      txt.appendChild(el('div', 'carte-lock-nom', info.label));
      txt.appendChild(el('div', 'hint', info.count + ' élément(s) protégé(s) par code PIN — toucher pour déverrouiller'));
      card.appendChild(txt);
      card.addEventListener('click', function () {
        askPin('Code PIN pour « ' + info.label + ' »').then(function (ok) {
          if (ok) { state.unlockedAdult[key] = true; onUnlock(); }
        });
      });
      container.appendChild(makeFocusable(card));
    });
  }

  var pinResolveCallback = null;
  function askPin(message) {
    return new Promise(function (resolve) {
      $id('pinModalMsg').textContent = message;
      $id('pinInput').value = '';
      $id('pinError').textContent = '';
      $id('pinModal').style.display = 'flex';
      pinResolveCallback = resolve;
      setTimeout(function () { $id('pinInput').focus(); }, 50);
    });
  }
  function closePinModal(result) {
    $id('pinModal').style.display = 'none';
    var cb = pinResolveCallback;
    pinResolveCallback = null;
    if (cb) cb(result);
  }
  $id('pinCancel').addEventListener('click', function () { closePinModal(false); });
  $id('pinConfirm').addEventListener('click', function () {
    var v = $id('pinInput').value.trim();
    if (v && v === Store.getParentalPin()) { closePinModal(true); }
    else { $id('pinError').textContent = 'Code incorrect.'; }
  });
  $id('pinInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') $id('pinConfirm').click(); });

  // Modale de confirmation maison plutôt que window.confirm() : dans la
  // WebView Android de Capacitor, confirm()/alert()/prompt() ne montrent
  // souvent aucune boîte de dialogue (pas de gestionnaire onJsConfirm natif)
  // et la promesse implicite se résout silencieusement à false — le bouton
  // de suppression semble alors ne rien faire, alors que le clic est bien
  // reçu. Même modale que pour le code PIN (askPin ci-dessus).
  var confirmResolveCallback = null;
  function askConfirm(message, title) {
    return new Promise(function (resolve) {
      $id('confirmModalTitle').textContent = title || 'Confirmer';
      $id('confirmModalMsg').textContent = message;
      $id('confirmModal').style.display = 'flex';
      confirmResolveCallback = resolve;
    });
  }
  function closeConfirmModal(result) {
    $id('confirmModal').style.display = 'none';
    var cb = confirmResolveCallback;
    confirmResolveCallback = null;
    if (cb) cb(result);
  }
  $id('progModalCancel').addEventListener('click', closeProgModal);
  $id('rappelNon').addEventListener('click', fermerRappel);
  $id('rappelOui').addEventListener('click', function () { $id('rappelModal').style.display = 'none'; ouvrirChaineRappel(dernierRappel); });
  $id('confirmModalCancel').addEventListener('click', function () { closeConfirmModal(false); });
  $id('confirmModalOk').addEventListener('click', function () { closeConfirmModal(true); });

  // Export / import chiffré de la configuration, envoi au wifi et réception
  // depuis un téléphone (QR code, télécommande) : www/transfert.js.
  Transfert.monter({
    etat: state, toast: toast, askConfirm: askConfirm, goTab: goTab, isTabActive: isTabActive,
    renderAccueil: renderAccueil, renderPlaylists: renderPlaylists,
    activerPremierePlaylist: activerPremierePlaylist
  });

  // Beaucoup de playlists IPTV insèrent des entrées purement décoratives
  // entre les groupes de chaînes (ex. « ||--- |FR| GENERALISTES |FR| ---|| »)
  // sans flux valide derrière : elles bloquent le lecteur indéfiniment sans
  // jamais renvoyer d'erreur claire. Heuristique : beaucoup de caractères de
  // séparation (-=#*_|~) par rapport à la longueur du nom.
  function looksLikeSeparator(name) {
    if (!name) return false;
    var decorative = (name.match(/[-=#*_|~]/g) || []).length;
    return decorative / name.length > 0.25;
  }

  // Lecture directe même quand plusieurs sources sont regroupées sous cette
  // chaîne : plus de sélecteur bloquant avant lecture — le choix de la
  // source se fait depuis l'interface du lecteur (bouton ⚙️ → Sources),
  // pendant que ça joue déjà.
  function openChannelVersions(item) {
    var versions = item.versions && item.versions.length > 1 ? item.versions : null;
    Player.open(item.url, item.name, { live: true, epgKey: item.epgKey, logo: item.logo, versions: versions });
  }

  function showVersionPicker(item, isLive) {
    var modal = $id('versionPicker');
    $id('versionPickerTitle').textContent = item.name;
    var list = $id('versionPickerList');
    list.innerHTML = '';
    item.versions.forEach(function (v) {
      var b = el('button', 'version-item', v.name);
      b.addEventListener('click', function () { hideVersionPicker(); Player.open(v.url, v.name, { live: !!isLive }); });
      list.appendChild(b);
    });
    modal.style.display = 'flex';
  }

  function hideVersionPicker() { $id('versionPicker').style.display = 'none'; }

  $id('versionPickerClose').addEventListener('click', hideVersionPicker);
  $id('versionPicker').addEventListener('click', function (e) { if (e.target.id === 'versionPicker') hideVersionPicker(); });

  function card(item, opts) {
    opts = opts || {};
    var card = el('div', 'carte');
    var thumb = el('div', 'carte-thumb');
    if (item.logo) {
      var img = document.createElement('img');
      img.loading = 'lazy';
      img.src = item.logo;
      img.alt = '';
      img.onerror = function () { thumb.classList.add('vide'); img.remove(); };
      thumb.appendChild(img);
    } else {
      thumb.classList.add('vide');
    }
    if (!item.logo) thumb.textContent = item.icon || iconFor(item.kind);
    if (item.versions && item.versions.length > 1) thumb.appendChild(el('div', 'carte-versions', item.versions.length + ' sources'));
    // Reprise de lecture : barre de progression sur les cartes films dont on
    // a déjà vu une partie (voir Store.setProgress dans player.js).
    if (item.kind === 'films' && item.url) {
      var prog = Store.getProgress(item.url);
      if (prog && prog.duration) {
        var ratio = Math.min(1, Math.max(0, prog.position / prog.duration));
        if (ratio > 0.03 && ratio < 0.95) {
          var fill = el('div', 'carte-progress-fill');
          fill.style.width = Math.round(ratio * 100) + '%';
          var bar = el('div', 'carte-progress');
          bar.appendChild(fill);
          thumb.appendChild(bar);
        }
      }
    }
    card.appendChild(thumb);

    var body = el('div', 'carte-corps');
    body.appendChild(el('div', 'carte-nom', item.name));
    if (item.group) body.appendChild(el('div', 'carte-groupe', item.group));
    // Badge « émission en cours » : calculé ICI, donc uniquement pour les
    // cartes réellement construites. Il l'était auparavant pour la liste
    // filtrée ENTIÈRE (jusqu'à plusieurs milliers de chaînes) avant d'en
    // afficher soixante, et refait à chaque frappe dans la recherche.
    if (opts.epgBadge) {
      var badge = opts.epgBadge(item);
      if (badge) body.appendChild(badge);
    }
    card.appendChild(body);

    if (item.url && !opts.sansFavori) {
      var star = el('button', 'carte-star', Store.isFavori(item.key) ? '★' : '☆');
      star.setAttribute('aria-label', 'Favori');
      // Hors du parcours D-pad : sur la télé, l'étoile obligeait à un arrêt
      // supplémentaire à chaque chaîne en descendant la liste. Elle reste
      // cliquable au doigt/souris, et l'appui long sur la carte fait le
      // même travail à la télécommande.
      star.tabIndex = -1;
      function toggleFavori() {
        var justAdded = Store.toggleFavori({ key: item.key, kind: item.kind, name: item.name, logo: item.logo, group: item.group, url: item.url, streamId: item.streamId, epgKey: item.epgKey || null });
        star.textContent = justAdded ? '★' : '☆';
        toast(justAdded ? '★ ' + item.name + ' ajouté aux favoris' : '☆ ' + item.name + ' retiré des favoris');
        if (isTabActive('maliste')) renderFavoris();
        if (window.HaSync) HaSync.sync(true);
        majAccueilTv();
      }
      star.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleFavori();
      });
      card.appendChild(star);
      setLongPress(card, toggleFavori);
    } else if (opts.onLongPress) {
      setLongPress(card, function () { opts.onLongPress(item); });
    }

    // item.kind vaut 'direct' (Xtream) ou 'live' (M3U, voir m3u.js
    // classifyGroup) selon la source — les deux désignent une chaîne en direct.
    card.addEventListener('click', function () {
      if (opts.onOpen) { opts.onOpen(item); return; }
      var isLive = item.kind === 'direct' || item.kind === 'live' || item.kind === 'radio';
      Player.open(item.url, item.name, { live: isLive, radio: item.kind === 'radio', epgKey: item.epgKey, logo: item.logo });
    });
    return makeFocusable(card);
  }


  // Titre de section (ex. "titre de section" au lieu de carte) : voir
  // looksLikeSeparator(name).
  function sectionTitle(name) {
    var clean = name.replace(/[-=#*_|~]+/g, ' ').replace(/\s+/g, ' ').trim();
    return el('div', 'carte-section', clean || name);
  }

  // Signature d'une liste : sert à reconnaître, d'un rendu à l'autre, qu'on
  // affiche bien la MÊME liste (les objets, eux, sont recréés à chaque fois
  // par renderKind — comparer les références ne dirait rien). Longueur plus
  // trois clés échantillonnées : assez pour distinguer deux filtres
  // différents, et de coût constant même sur un bouquet de 10 000 chaînes.
  // Remplace le texte « Chargement… » : même forme que les cartes à venir,
  // donc la page ne saute pas quand les vraies arrivent.
  function afficherSquelettes(container, combien) {
    container.innerHTML = '';
    container._listeSig = null;
    var frag = document.createDocumentFragment();
    for (var i = 0; i < (combien || 8); i++) {
      var c = el('div', 'carte squelette');
      c.appendChild(el('div', 'carte-thumb sq-thumb'));
      var corps = el('div', 'carte-corps');
      corps.appendChild(el('div', 'sq-l1'));
      corps.appendChild(el('div', 'sq-l2'));
      c.appendChild(corps);
      frag.appendChild(c);
    }
    container.appendChild(frag);
  }

  function signatureListe(items) {
    function cle(i) { var it = items[i]; return it ? (it.key || it.name || '') : ''; }
    return items.length + '·' + cle(0) + '·' + cle(items.length >> 1) + '·' + cle(items.length - 1);
  }

  function renderList(container, moreBtn, items, shownKey, opts) {
    var shown = state.shown[shownKey];
    if (shownKey === 'direct') setZapList(items);
    if (!items.length) {
      container.innerHTML = '';
      container._listeSig = null;
      container.appendChild(el('div', 'hint', 'Aucun résultat.'));
      moreBtn.style.display = 'none';
      return;
    }

    // « Charger plus » ne reconstruisait pas que les nouvelles cartes : il
    // vidait la grille et refabriquait aussi les 60, 120, 180... déjà
    // affichées — images re-décodées, et focus de la télécommande renvoyé en
    // haut de page à chaque fois. Quand c'est la même liste et qu'on ne fait
    // que l'allonger, on n'ajoute donc que la tranche manquante.
    var sig = signatureListe(items);
    var deja = (container._listeSig === sig && container._nbCartes < shown) ? container._nbCartes : 0;
    // Même liste redessinée (guide TV arrivé entre-temps) : le focus garde sa
    // ligne au lieu de se perdre avec l'ancienne carte.
    var ae = document.activeElement, rangFocus = -1;
    if (container._listeSig === sig && ae && ae.parentNode === container) rangFocus = Array.prototype.indexOf.call(container.children, ae);
    if (ae === moreBtn) rangFocus = container._nbCartes || 0;
    // Le conteneur a pu être vidé entre-temps par l'appelant (message
    // « Chargement… » pendant une requête Xtream, par exemple) : la
    // signature seule ne suffit pas, on vérifie que les cartes sont
    // réellement encore là avant de se contenter d'ajouter la suite.
    if (deja && container.children.length < deja) deja = 0;
    if (deja) {
      // Les cartes verrouillées (code PIN) sont ajoutées APRÈS les cartes par
      // l'appelant : on les retire d'abord, il les remettra.
      while (container.children.length > deja) container.removeChild(container.lastChild);
    } else {
      container.innerHTML = '';
    }

    var frag = document.createDocumentFragment();
    items.slice(deja, shown).forEach(function (item) {
      frag.appendChild(item.url && looksLikeSeparator(item.name) ? sectionTitle(item.name) : card(item, opts));
    });
    container.appendChild(frag);
    container._listeSig = sig;
    container._nbCartes = Math.min(shown, items.length);
    moreBtn.style.display = items.length > shown ? '' : 'none';
    if (rangFocus >= 0 && !container.contains(document.activeElement) && container.children[rangFocus]) container.children[rangFocus].focus();
    if (shownKey === 'direct') focusListeTv();
    focusSiLibre();
  }

  // ---------- En direct / Films (M3U ou Xtream) ----------
  var renduXtream = {};
  function renderKind(kindKey) {
    var pl = state.playlist;
    var listId = kindKey === 'direct' ? 'listeDirect' : kindKey === 'films' ? 'listeFilms' : 'listeSeries';
    var moreId = kindKey === 'direct' ? 'plusDirect' : kindKey === 'films' ? 'plusFilms' : 'plusSeries';
    var chipsId = kindKey === 'direct' ? 'chipsDirect' : kindKey === 'films' ? 'chipsFilms' : 'chipsSeries';
    var searchId = kindKey === 'direct' ? 'rechDirect' : kindKey === 'films' ? 'rechFilms' : 'rechSeries';
    var container = $id(listId), moreBtn = $id(moreId), chips = $id(chipsId), search = $id(searchId);
    var atv = kindKey === 'direct' && estAtv();
    if (atv && state.directView === 'bouquets') state.directView = 'liste';   // les bouquets ont leur volet
    if (kindKey === 'direct') {
      $id('directViewToggle').querySelector('[data-view="3d"]').classList.toggle('active', state.directView === '3d');
      var en3d = state.directView === '3d';
      $id('scene3d').style.display = en3d ? '' : 'none';
      container.style.display = en3d ? 'none' : '';
      container.classList.toggle('liste', state.directView === 'liste');
      container.classList.toggle('bouquets', state.directView === 'bouquets');
      kickEpg();
    }

    if (!pl) {
      container.innerHTML = ''; container._listeSig = null;
      container.appendChild(el('div', 'hint', 'Choisis ou ajoute une playlist dans l’onglet Playlists.'));
      moreBtn.style.display = 'none';
      chips.innerHTML = ''; chips.dataset.catsSig = '';
      return;
    }

    if (kindKey === 'direct' && state.directView === 'bouquets') { renderBouquets(); return; }

    // Deux volets : le volet des bouquets d'abord, qui choisit le bouquet à
    // afficher si aucun ne l'est encore.
    if (atv) {
      var volet = renderPaneTv();
      if (!state.activeCategory.direct) {
        if (!container.querySelector('.squelette')) afficherSquelettes(container, 8);
        volet.then(function () {
          if (state.playlist !== pl || !isTabActive('direct')) return;
          if (state.activeCategory.direct) renderKind('direct');
          else { container.innerHTML = ''; container.appendChild(el('div', 'hint', 'Aucun bouquet.')); }
        }, function (err) {
          container.innerHTML = '';
          container.appendChild(el('div', 'hint', 'Chargement impossible : ' + err.message));
        });
        return;
      }
      volet.catch(function () {});
    }
    // Sur la télé, la recherche porte sur toutes les chaînes, pas sur le seul
    // bouquet affiché à côté.
    var partout = atv && !!search.value.trim();

    if (pl.type === 'm3u') {
      var m3uKind = kindKey === 'direct' ? 'live' : kindKey === 'films' ? 'vod' : 'series';
      ensureM3uLoaded().then(function (data) {
        var pool = data.items.filter(function (it) { return it.kind === m3uKind; });
        // Le tri des groupes passe par localeCompare (coûteux) sur des
        // centaines de catégories : refait à chaque rendu, donc à chaque
        // frappe de recherche, alors que la playlist n'a pas bougé.
        var groups = state.groupesM3u[m3uKind];
        if (!groups) {
          groups = uniqueSorted(pool.map(function (it) { return it.groupTitle; }));
          state.groupesM3u[m3uKind] = groups;
        }
        var onPickCat = function (g) { state.activeCategory[kindKey] = g; state.shown[kindKey] = PAGE_SIZE; renderKind(kindKey); };
        if (kindKey === 'direct') renderCategorySelect(chips, groups.map(function (g) { return { id: g, label: g }; }), kindKey, onPickCat);
        else renderChips(chips, groups.map(function (g) { return { id: g, label: g }; }), kindKey, onPickCat);
        var cat = partout ? '' : state.activeCategory[kindKey];
        var q = search.value.trim().toLowerCase();
        if (kindKey === 'series') {
          var series = M3U.groupSeries(pool.filter(function (it) { return !cat || it.groupTitle === cat; }))
            .filter(function (s) { return matchesSearch({ name: s.nom }, q); })
            .map(function (s) {
              return { key: 'serie:' + pl.id + ':' + s.nom, kind: 'series', name: s.nom, logo: s.logo, group: s.groupTitle, saisons: s.saisons };
            });
          var seriesLock = filterAdultLocked(series);
          renderList(container, moreBtn, seriesLock.visible, kindKey, { onOpen: openSerieM3u });
          appendLockedCards(container, seriesLock.locked, function () { renderKind(kindKey); });
        } else {
          var items = pool.filter(function (it) { return (!cat || it.groupTitle === cat) && matchesSearch(it, q) && !isHiddenChannel(it.name); })
            .map(function (it) {
              return Object.assign({}, it, { epgKey: it.tvgId || null, group: it.groupTitle, logo: it.tvgLogo, chno: it.tvgChno || '' });
            });
          var itemsLock = filterAdultLocked(items);
          items = itemsLock.visible;
          if (kindKey === 'direct' || kindKey === 'films') items = groupChannels(items);
          if (afficheImmersion(kindKey, items, { onOpen: openChannelVersions }, moreBtn)) return;
          renderList(container, moreBtn, items, kindKey, {
            onOpen: kindKey === 'films' ? openFilm : kindKey === 'direct' ? openChannelVersions : null,
            epgBadge: epgBadge
          });
          appendLockedCards(container, itemsLock.locked, function () { renderKind(kindKey); });
        }
      }).catch(function (err) { container.innerHTML = ''; container.appendChild(el('div', 'hint', 'Impossible de charger la playlist : ' + err.message)); moreBtn.style.display = 'none'; });
      return;
    }

    // Xtream
    ensureXtreamCats(kindKey).then(function (cats) {
      if (kindKey === 'direct') cats = cats.filter(function (c) { return !/radio/i.test(c.label || ''); });
      var onPickCatXt = function (id) { state.activeCategory[kindKey] = id; state.shown[kindKey] = PAGE_SIZE; state.xtreamItems[kindKey] = null; renderKind(kindKey); };
      if (kindKey === 'direct') renderCategorySelect(chips, cats, kindKey, onPickCatXt);
      else renderChips(chips, cats, kindKey, onPickCatXt);
      var catId = partout ? '' : state.activeCategory[kindKey];
      // Réponse d'un bouquet quitté entre-temps : ignorée.
      var rendu = renduXtream[kindKey] = (renduXtream[kindKey] || 0) + 1;
      var enMemoire = !partout && !!state.xtreamItems[kindKey];
      var load = enMemoire ? Promise.resolve(state.xtreamItems[kindKey])
        : (kindKey === 'direct' && !catId) ? ensureAllDirectItems()
        : ensureXtreamItems(kindKey, catId);
      if (!enMemoire) afficherSquelettes(container, state.shown[kindKey] > 12 ? 12 : 8);
      load.then(function (items) {
        if (rendu !== renduXtream[kindKey]) return;
        if (!partout) state.xtreamItems[kindKey] = items;
        var q = search.value.trim().toLowerCase();
        var filtered = items.filter(function (it) { return matchesSearch(it, q) && !isHiddenChannel(it.name); });
        if (kindKey === 'direct') filtered = excludeRadio(filtered);
        var xtreamLock = filterAdultLocked(filtered);
        filtered = xtreamLock.visible;
        if (kindKey === 'direct' || kindKey === 'films') filtered = groupChannels(filtered);
        if (afficheImmersion(kindKey, filtered, { onOpen: openChannelVersions }, moreBtn)) return;
        renderList(container, moreBtn, filtered, kindKey, {
          onOpen: kindKey === 'series' ? openSerieXtream : kindKey === 'films' ? openFilm : kindKey === 'direct' ? openChannelVersions : null,
          epgBadge: kindKey === 'direct' ? epgBadge : null
        });
        appendLockedCards(container, xtreamLock.locked, function () { renderKind(kindKey); });
      }).catch(function (err) { container.innerHTML = ''; container.appendChild(el('div', 'hint', 'Connexion au serveur impossible : ' + err.message)); moreBtn.style.display = 'none'; });
    }).catch(function (err) { container.innerHTML = ''; container.appendChild(el('div', 'hint', 'Connexion au serveur impossible : ' + err.message)); moreBtn.style.display = 'none'; });
  }


  // ---------- Immersion 3D (onglet En direct) ----------
  // Troisième façon de parcourir les chaînes, à côté de Bouquets et Liste :
  // un carrousel en perspective, une chaîne à la fois et en grand, avec son
  // émission en cours. Pensé pour la télé et la télécommande, où une grille de
  // vignettes de 13 px se lit mal à trois mètres et où le pouce n'existe pas.
  //
  // Le point clé : seules les quelques cartes autour de la position courante
  // existent dans le DOM (VOISINS_3D de chaque côté). Un bouquet de dix mille
  // chaînes coûte donc exactement autant qu'un bouquet de dix — sans quoi cette
  // vue aurait réintroduit, en pire, le problème que la v2.14 venait de
  // supprimer. C'est aussi pourquoi elle n'a pas de « Charger plus » : la
  // pagination n'a plus de raison d'être quand rien n'est construit d'avance.
  var VOISINS_3D = 4;
  var etat3d = { items: [], index: 0, onOpen: null, nodes: {}, sig: null };

  function scene3dEls() {
    var scene = $id('scene3d');
    if (scene._piste) return scene;
    scene.tabIndex = 0;   // cible du curseur D-pad : c'est elle qui reçoit les flèches
    scene._piste = el('div', 'scene3d-piste');
    scene.appendChild(scene._piste);

    var prec = el('button', 'scene3d-nav prec', '‹');
    prec.type = 'button'; prec.setAttribute('aria-label', 'Chaîne précédente');
    prec.addEventListener('click', function (e) { e.stopPropagation(); aller3d(-1); });
    scene.appendChild(prec);
    var suiv = el('button', 'scene3d-nav suiv', '›');
    suiv.type = 'button'; suiv.setAttribute('aria-label', 'Chaîne suivante');
    suiv.addEventListener('click', function (e) { e.stopPropagation(); aller3d(1); });
    scene.appendChild(suiv);
    scene._prec = prec; scene._suiv = suiv;

    var info = el('div', 'scene3d-info');
    scene._prog = el('div', 'scene3d-prog');
    scene._pos = el('div', 'scene3d-pos');
    info.appendChild(scene._prog); info.appendChild(scene._pos);
    scene.appendChild(info);

    scene.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); aller3d(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); aller3d(1); }
      else if (e.key === 'PageUp') { e.preventDefault(); aller3d(-10); }
      else if (e.key === 'PageDown') { e.preventDefault(); aller3d(10); }
      else if (isSelectKey(e)) { e.preventDefault(); ouvrir3d(); }
    });

    // Molette et pavé tactile : un geste horizontal comme vertical fait
    // défiler le carrousel, sans emporter la page avec lui.
    var rouleAt = 0;
    scene.addEventListener('wheel', function (e) {
      var d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!d) return;
      e.preventDefault();
      var now = Date.now();
      if (now - rouleAt < 140) return;   // une molette crante bien plus vite qu'on ne lit
      rouleAt = now;
      aller3d(d > 0 ? 1 : -1);
    }, { passive: false });

    // Balayage au doigt. Seuil à 40 px pour ne pas confondre avec le
    // défilement vertical de la page, laissé libre (touch-action: pan-y).
    var x0 = null, y0 = null;
    scene.addEventListener('pointerdown', function (e) { x0 = e.clientX; y0 = e.clientY; });
    scene.addEventListener('pointerup', function (e) {
      if (x0 === null) return;
      var dx = e.clientX - x0, dy = e.clientY - y0;
      x0 = null;
      if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy)) return;
      aller3d(dx < 0 ? 1 : -1);
    });
    scene.addEventListener('pointercancel', function () { x0 = null; });
    return scene;
  }

  function carte3d(item, i) {
    var c = el('div', 'carte3d');
    var thumb = el('div', 'carte3d-thumb');
    if (item.logo) {
      var img = document.createElement('img');
      img.loading = 'lazy'; img.src = item.logo; img.alt = '';
      img.onerror = function () { img.remove(); thumb.textContent = iconFor(item.kind); };
      thumb.appendChild(img);
    } else {
      thumb.textContent = iconFor(item.kind);
    }
    c.appendChild(thumb);
    if (item.chno) c.appendChild(el('div', 'carte3d-chno', String(item.chno)));
    c.appendChild(el('div', 'carte3d-nom', item.name));
    c.addEventListener('click', function () {
      // Une carte de côté sert de raccourci : on s'y rend, on ne la lance pas.
      if (i === etat3d.index) ouvrir3d(); else { etat3d.index = i; dessiner3d(); }
    });
    return c;
  }

  function placer3d(node, d) {
    var abs = Math.abs(d);
    node.style.transform = 'translateX(' + (d * 58) + '%) translateZ(' + (-abs * 130) + 'px) rotateY(' + (-d * 34) + 'deg)';
    node.style.opacity = String(Math.max(0, 1 - abs * 0.2));
    node.style.zIndex = String(50 - abs);
    node.classList.toggle('actif', d === 0);
  }

  function dessiner3d() {
    var scene = scene3dEls();
    var n = etat3d.items.length;
    if (etat3d.index < 0) etat3d.index = 0;
    if (etat3d.index > n - 1) etat3d.index = Math.max(0, n - 1);
    var vus = {};
    for (var d = -VOISINS_3D; d <= VOISINS_3D; d++) {
      var i = etat3d.index + d;
      if (i < 0 || i >= n) continue;
      vus[i] = true;
      var node = etat3d.nodes[i];
      if (!node) {
        node = carte3d(etat3d.items[i], i);
        etat3d.nodes[i] = node;
        // Positionnée AVANT l'insertion : un noeud qui entre en scène ne doit
        // pas s'animer depuis le centre.
        placer3d(node, d);
        scene._piste.appendChild(node);
      } else {
        placer3d(node, d);
      }
    }
    Object.keys(etat3d.nodes).forEach(function (k) {
      if (vus[k]) return;
      var nd = etat3d.nodes[k];
      if (nd.parentNode) nd.parentNode.removeChild(nd);
      delete etat3d.nodes[k];
    });
    scene._prec.disabled = etat3d.index <= 0;
    scene._suiv.disabled = etat3d.index >= n - 1;
    majInfo3d();
  }

  function majInfo3d() {
    var scene = $id('scene3d');
    var item = etat3d.items[etat3d.index];
    if (!item) { scene._prog.textContent = ''; scene._pos.textContent = ''; return; }
    var info = nowNextFor(item);
    scene._prog.textContent = info && info.now ? '▶ ' + info.now.titre : item.group || '';
    scene._pos.textContent = (etat3d.index + 1) + ' / ' + etat3d.items.length;
  }

  function aller3d(delta) {
    var n = etat3d.items.length;
    if (!n) return;
    // Bornée plutôt que circulaire : un carrousel qui saute de la dernière
    // chaîne à la première donne l'impression d'avoir raté quelque chose.
    var i = Math.min(n - 1, Math.max(0, etat3d.index + delta));
    if (i === etat3d.index) return;
    etat3d.index = i;
    dessiner3d();
  }

  function ouvrir3d() {
    var item = etat3d.items[etat3d.index];
    if (!item) return;
    if (etat3d.onOpen) etat3d.onOpen(item);
    else Player.open(item.url, item.name, { live: true, epgKey: item.epgKey, logo: item.logo });
  }

  function render3d(items, opts) {
    var scene = scene3dEls();
    etat3d.onOpen = (opts && opts.onOpen) || null;
    var sig = signatureListe(items);
    if (etat3d.sig !== sig) {
      // Liste différente (autre bouquet, autre recherche) : on repart du début
      // et on jette les cartes, qui ne correspondent plus à rien.
      etat3d.sig = sig;
      etat3d.index = 0;
      scene._piste.innerHTML = '';
      etat3d.nodes = {};
    }
    etat3d.items = items;
    if (!items.length) {
      scene._piste.innerHTML = '';
      etat3d.nodes = {};
      scene._prog.textContent = 'Aucune chaîne à afficher.';
      scene._pos.textContent = '';
      scene._prec.disabled = scene._suiv.disabled = true;
      return;
    }
    dessiner3d();
  }

  // Aiguillage commun aux deux sources (M3U et Xtream) : la vue Immersion
  // remplace la grille, sans toucher au reste du pipeline (catégories,
  // recherche, regroupement des doublons s'appliquent de la même façon).
  function afficheImmersion(kindKey, items, opts, moreBtn) {
    if (kindKey !== 'direct' || state.directView !== '3d') return false;
    setZapList(items);
    render3d(items, opts);
    moreBtn.style.display = 'none';
    focusListeTv();
    return true;
  }

  // ---------- Vue « Bouquets » (En direct) ----------
  // Une grosse tuile par catégorie plutôt qu'une liste de chaînes, avec un
  // petit descriptif (nombre de chaînes). Toucher un bouquet filtre dessus
  // et bascule automatiquement en mode Liste pour voir les chaînes.
  function openBouquet(g) {
    state.activeCategory.direct = g.id;
    state.shown.direct = PAGE_SIZE;
    // Chaînes du bouquet précédent (Xtream) : sans cette remise à zéro, elles
    // se réaffichaient à la place de celles du bouquet ouvert.
    state.xtreamItems.direct = null;
    if (estAtv()) {
      var liste = $id('listeDirect');
      liste.innerHTML = ''; liste._listeSig = null;
      if ($id('rechDirect').value) { $id('rechDirect').value = ''; $id('rechDirect').dispatchEvent(new Event('input', { bubbles: true })); }
      window.scrollTo(0, 0);
      jetonListe = focusToken;
      renderKind('direct');
      return;
    }
    state.directView = 'liste';
    Array.prototype.forEach.call(document.querySelectorAll('#directViewToggle .view-btn'), function (x) {
      x.classList.toggle('active', x.dataset.view === 'liste');
    });
    renderKind('direct');
    scheduleStartFocus();
  }

  // ---------- Android TV : bouquets à gauche, chaînes à droite ----------
  // Le casque VR reprend ces deux volets (voir .casque dans styles.css).
  function estAtv() { var c = document.documentElement.classList; return c.contains('atv') || c.contains('casque'); }
  function bouquetActifTv() {
    var v = $id('bouquetsTv');
    var b = v && (v.querySelector('.bq-tv.actif') || v.querySelector('.bq-tv'));
    return b && b.offsetParent ? b : null;
  }
  // Bouquet ouvert par OK : le focus passe à sa première chaîne dès qu'elle
  // est là, sauf si l'utilisateur a bougé entre-temps.
  var jetonListe = -1;
  function focusListeTv() {
    if (jetonListe !== focusToken) return;
    jetonListe = -1;
    var sc = $id('scene3d');
    var c = sc.style.display !== 'none' ? sc : $id('listeDirect').querySelector('.carte[tabindex="0"], .carte-lock');
    if (c) c.focus();
  }
  function renderPaneTv() {
    var pl = state.playlist, volet = $id('bouquetsTv');
    return chargerGroupes().then(function (groups) {
      if (pl !== state.playlist) return;
      var f = filtrerGroupes(groups, '');
      var courant = String(state.activeCategory.direct || '');
      if (!f.liste.some(function (g) { return String(g.id) === courant; })) {
        // Bouquet ouvert ailleurs mais replié ici (autre pays) : on déplie.
        if (courant && f.autres && groups.some(function (g) { return String(g.id) === courant; }) && !f.masques[courant]) {
          state.bouquetsAllCountries = true;
          f = filtrerGroupes(groups, '');
        } else {
          var premier = f.liste.filter(function (g) { return !bouquetVerrouille(g); })[0];
          state.activeCategory.direct = premier ? premier.id : '';
          state.xtreamItems.direct = null;
          courant = String(state.activeCategory.direct);
        }
      }
      var sig = JSON.stringify([pl.id, f.autres, f.liste.map(function (g) { return [g.id, g.label, g.count, bouquetVerrouille(g)]; })]);
      if (volet._sig !== sig || !volet.children.length) {
        var avaitFocus = volet.contains(document.activeElement);
        volet._sig = sig;
        volet.innerHTML = '';
        f.liste.forEach(function (g) {
          var b = el('div', 'bq-tv');
          b.setAttribute('role', 'button');
          b.dataset.bouquet = String(g.id);
          b.appendChild(el('span', 'bq-tv-nom', (bouquetVerrouille(g) ? '🔒 ' : '') + g.label));
          b.appendChild(el('span', 'bq-tv-nb', String(g.count)));
          b.addEventListener('click', function () { ouvrirAvecPin(g); });
          setLongPress(b, function () { menuBouquet(g); });
          volet.appendChild(makeFocusable(b));
        });
        if (f.autres) {
          var plus = el('div', 'bq-tv bq-tv-plus', '＋ ' + f.autres + ' autres bouquets');
          plus.addEventListener('click', function () {
            state.bouquetsAllCountries = true;
            renderPaneTv().then(function () { var b = bouquetActifTv(); if (b) b.focus(); });
          });
          volet.appendChild(makeFocusable(plus));
        }
        if (avaitFocus) jetonAttendu = focusToken;
      }
      Array.prototype.forEach.call(volet.children, function (b) { b.classList.toggle('actif', b.dataset.bouquet === courant); });
      focusSiLibre();
    });
  }
  // Interface TV activée ou coupée (détection au démarrage, case des Réglages).
  window.addEventListener('interfacetv', function () {
    if (!estAtv() && state.directView === 'liste') state.directView = 'bouquets';
    if (isTabActive('direct')) renderKind('direct');
  });

  /* Appui long sur un bouquet : le masquer (il disparaît des listes, du
   * Guide et du zapping), ou le verrouiller par code PIN. Annulable dans
   * Réglages → Infos → Code PIN. */
  function menuBouquet(g) {
    var pl = state.playlist;
    if (!pl) return;
    var key = g.label.trim().toLowerCase();
    var verrouille = !!groupesPerso().verrouilles[key];
    var fond = el('div', 'version-picker');
    var carte = el('div', 'version-picker-card');
    carte.appendChild(el('h3', null, g.label));
    function fermer() { if (fond.parentNode) fond.parentNode.removeChild(fond); }
    function bouton(texte, action) {
      var b = el('button', 'version-item', texte);
      b.style.display = 'block'; b.style.width = '100%';
      b.addEventListener('click', function () { fermer(); action(); });
      carte.appendChild(b);
    }
    bouton('🙈 Masquer ce bouquet', function () {
      Store.setGroupe(pl.id, 'masques', g.label, true);
      toast('« ' + g.label + ' » masqué — à réafficher dans Réglages → Infos → Code PIN');
      renderBouquets();
    });
    bouton(verrouille ? '🔓 Retirer le code PIN' : '🔒 Verrouiller par code PIN', function () {
      if (!verrouille && !Store.getParentalPin()) {
        askConfirm('Définis d’abord un code PIN dans Réglages → Infos → Code PIN, puis recommence.', 'Code PIN')
          .then(function (ok) { if (ok) goTab('reglages'); });
        return;
      }
      Store.setGroupe(pl.id, 'verrouilles', g.label, !verrouille);
      if (verrouille) delete state.unlockedAdult[key];
      toast(verrouille ? '« ' + g.label + ' » n’est plus verrouillé' : '🔒 « ' + g.label + ' » verrouillé par code PIN');
      renderBouquets();
    });
    var annuler = el('button', 'ghost', 'Annuler');
    annuler.style.marginTop = '8px';
    annuler.addEventListener('click', fermer);
    carte.appendChild(annuler);
    fond.appendChild(carte);
    fond.addEventListener('click', function (e) { if (e.target === fond) fermer(); });
    document.body.appendChild(fond);
  }

  function bouquetVerrouille(g) {
    return !!groupesPerso().verrouilles[g.label.trim().toLowerCase()] && !!Store.getParentalPin();
  }
  function ouvrirAvecPin(g) {
    var key = g.label.trim().toLowerCase();
    if (bouquetVerrouille(g) && !state.unlockedAdult[key]) {
      askPin('Code PIN pour « ' + g.label + ' »').then(function (ok) {
        if (ok) { state.unlockedAdult[key] = true; openBouquet(g); }
      });
      return;
    }
    openBouquet(g);
  }

  // Bouquets à montrer : sans les masqués, et français seulement tant que
  // les autres n'ont pas été demandés.
  function filtrerGroupes(groups, q) {
    var perso = groupesPerso();
    var nbMasques = 0, masques = {};
    groups = groups.filter(function (g) {
      var masque = !!perso.masques[g.label.trim().toLowerCase()];
      if (masque) { nbMasques++; masques[g.id] = true; }
      return !masque;
    });
    var filtered = groups.filter(function (g) { return !q || g.label.toLowerCase().indexOf(q) !== -1; });
    // Par défaut (pas de recherche en cours), on n'affiche que les bouquets
    // français pour éviter une liste de centaines de bouquets étrangers —
    // le bouton « Charger plus » révèle le reste.
    var hiddenOthers = 0;
    if (!q && !state.bouquetsAllCountries) {
      var fr = filtered.filter(function (g) { return isFrenchBouquet(g.label); });
      if (fr.length) { hiddenOthers = filtered.length - fr.length; filtered = fr; }
    }
    return { liste: filtered, autres: hiddenOthers, nbMasques: nbMasques, masques: masques };
  }

  function renderBouquetTiles(container, moreBtn, groups, q) {
    var f = filtrerGroupes(groups, q);
    var filtered = f.liste, hiddenOthers = f.autres, nbMasques = f.nbMasques;
    container.innerHTML = '';
    container._listeSig = null;   // vue Bouquets : la grille de renderList n'est plus en place
    if (!filtered.length) { container.appendChild(el('div', 'hint', 'Aucun résultat.')); moreBtn.style.display = 'none'; return; }
    filtered.forEach(function (g) {
      var item = { key: 'bouquet:' + g.id, kind: 'bouquet', name: g.label, logo: g.logo, icon: iconForBouquet(g.label),
        group: g.count + ' chaîne' + (g.count > 1 ? 's' : '') };
      var verrouille = bouquetVerrouille(g);
      if (verrouille) item.group += ' · 🔒';
      var tuile = card(item, {
        onOpen: function () { ouvrirAvecPin(g); },
        onLongPress: function () { menuBouquet(g); }
      });
      tuile.dataset.bouquet = String(g.id);
      container.appendChild(tuile);
    });
    if (nbMasques) {
      container.appendChild(el('div', 'hint', '🙈 ' + nbMasques + ' bouquet(s) masqué(s) — Réglages → Infos → Code PIN pour les réafficher. Appui long sur un bouquet pour le masquer ou le verrouiller.'));
    }
    if (hiddenOthers > 0) {
      moreBtn.textContent = 'Charger plus (' + hiddenOthers + ' autres bouquets)';
      moreBtn.style.display = '';
    } else {
      moreBtn.textContent = 'Charger plus';
      moreBtn.style.display = 'none';
    }
    // Retour depuis un bouquet : focus sur sa tuile, pas en haut de page.
    if (state.bouquetRetour != null) {
      var retour = String(state.bouquetRetour);
      state.bouquetRetour = null;
      var t = Array.prototype.filter.call(container.children, function (c) { return c.dataset.bouquet === retour; })[0];
      if (t) t.focus();
    }
    focusSiLibre();
  }

  function renderBouquets() {
    if (estAtv()) { renderKind('direct'); return; }
    var container = $id('listeDirect'), moreBtn = $id('plusDirect'), chips = $id('chipsDirect'), search = $id('rechDirect');
    $id('scene3d').style.display = 'none';
    container.style.display = '';
    moreBtn.style.display = 'none';
    chips.innerHTML = '';
    chips.style.display = 'none';
    container.innerHTML = ''; container.appendChild(el('div', 'hint', 'Chargement…'));
    var q = search.value.trim().toLowerCase();
    chargerGroupes().then(function (groups) {
      if (state.directView === 'bouquets') renderBouquetTiles(container, moreBtn, groups, q);
    }).catch(function (err) { container.innerHTML = ''; container.appendChild(el('div', 'hint', 'Chargement impossible : ' + err.message)); });
  }

  // Bouquets de la playlist active : [{ id, label, count, logo }].
  function chargerGroupes() {
    var pl = state.playlist;
    if (pl.type === 'm3u') {
      return ensureM3uLoaded().then(function (data) {
        // Les lignes de separation du fournisseur sont comptees et affichees
        // comme des entrees ordinaires : c'est le comportement demande (elles
        // servent de reperes dans la liste, et le compte de la tuile doit
        // correspondre a ce que la liste contient, separateurs inclus).
        var pool = data.items.filter(function (it) { return it.kind === 'live' && !isHiddenChannel(it.name); });
        var byGroup = {};
        pool.forEach(function (it) {
          var g = it.groupTitle || 'Sans groupe';
          if (!byGroup[g]) byGroup[g] = { id: g, label: g, count: 0, logo: null };
          byGroup[g].count++;
          if (!byGroup[g].logo && it.tvgLogo) byGroup[g].logo = it.tvgLogo;
        });
        return Object.keys(byGroup).sort(function (a, b) { return a.localeCompare(b); }).map(function (k) { return byGroup[k]; });
      });
    } else {
      return Promise.all([ensureXtreamCats('direct'), ensureAllDirectItems()]).then(function (r) {
        // Meme regle que la branche M3U ci-dessus : les separateurs comptent
        // comme des entrees, et le logo de la tuile reste celui de la premiere
        // entree du bouquet (souvent le drapeau du pays, porte par le
        // separateur) -- c'est le reperage voulu.
        var cats = r[0].filter(function (c) { return !/radio/i.test(c.label || ''); }),
            items = excludeHidden(excludeRadio(r[1]));
        var countByLabel = {}, logoByLabel = {};
        items.forEach(function (it) {
          var g = it.group || '';
          countByLabel[g] = (countByLabel[g] || 0) + 1;
          if (!logoByLabel[g] && it.logo) logoByLabel[g] = it.logo;
        });
        return cats.map(function (c) {
          return { id: c.id, label: c.label, count: countByLabel[c.label] || 0, logo: logoByLabel[c.label] || null };
        });
      });
    }
  }

  // ---------- Radio ----------
  // Détectée par nom de catégorie (M3U : kind:'radio' via m3u.js
  // classifyGroup ; Xtream : catégorie dont le libellé contient « radio »,
  // voir ensureXtreamItems) — pas de distinction native dans l'API Xtream
  // classique entre chaînes TV et radios, donc heuristique comme pour le
  // reste (VOD/séries).

  // Beaucoup d'abonnements IPTV ne proposent aucune radio (l'onglet reste
  // alors vide) : quelques grandes stations françaises en flux public,
  // toujours disponibles en plus de celles éventuellement fournies par la
  // playlist active — mêmes flux que ceux utilisés par les lecteurs web
  // officiels de ces stations, vérifiés joignables.
  // Logos : fichiers officiels/Wikimedia stables (URL "Special:FilePath" ou
  // upload.wikimedia.org résolue vers le fichier courant), chacun vérifié
  // joignable (HTTP 200) avant ajout. En cas d'échec de chargement (logo
  // déplacé, offline...), le lecteur retombe déjà sur l'icône 📻 — voir
  // radioCoverLogo.addEventListener('error', ...) dans player.js.
  var DEFAULT_RADIOS = Catalogue.DEFAULT_RADIOS;

  function renderRadio() {
    var pl = state.playlist;
    var container = $id('listeRadio'), moreBtn = $id('plusRadio'), search = $id('rechRadio');
    if (!pl) { container.innerHTML = ''; container.appendChild(el('div', 'hint', 'Choisis ou ajoute une playlist dans l’onglet Réglages.')); moreBtn.style.display = 'none'; return; }
    afficherSquelettes(container, 6);
    moreBtn.style.display = 'none';
    var q = search.value.trim().toLowerCase();

    function finish(items) {
      var filtered = items.concat(DEFAULT_RADIOS).filter(function (it) { return matchesSearch(it, q) && !isHiddenChannel(it.name); });
      filtered = groupChannels(filtered);
      var lock = filterAdultLocked(filtered);
      renderList(container, moreBtn, lock.visible, 'radio', { onOpen: function (item) {
        var versions = item.versions && item.versions.length > 1 ? item.versions : null;
        Player.open(item.url, item.name, { live: true, radio: true, epgKey: item.epgKey, logo: item.logo, versions: versions });
      } });
      appendLockedCards(container, lock.locked, renderRadio);
    }

    if (pl.type === 'm3u') {
      ensureM3uLoaded().then(function (data) {
        var items = data.items.filter(function (it) { return it.kind === 'radio' && it.url && !looksLikeSeparator(it.name); })
          .map(function (it) { return Object.assign({}, it, { group: it.groupTitle, logo: it.tvgLogo }); });
        finish(items);
      }).catch(function (err) { container.innerHTML = ''; container.appendChild(el('div', 'hint', 'Impossible de charger la playlist : ' + err.message)); });
    } else {
      ensureXtreamItems('direct', '').then(function (items) {
        finish(items.filter(function (it) { return it.kind === 'radio'; }));
      }).catch(function (err) { container.innerHTML = ''; container.appendChild(el('div', 'hint', 'Connexion au serveur impossible : ' + err.message)); });
    }
  }
  onSearchInput('rechRadio', function () { state.shown.radio = PAGE_SIZE; renderRadio(); });
  $id('plusRadio').addEventListener('click', function () { state.shown.radio += PAGE_SIZE; renderRadio(); });

  function uniqueSorted(arr) {
    var set = {}; arr.forEach(function (v) { if (v) set[v] = true; });
    return Object.keys(set).sort(function (a, b) { return a.localeCompare(b); });
  }

  onSearchInput('rechDirect', function () { state.shown.direct = PAGE_SIZE; renderKind('direct'); });
  onSearchInput('rechFilms', function () { state.shown.films = PAGE_SIZE; renderKind('films'); });
  onSearchInput('rechSeries', function () { state.shown.series = PAGE_SIZE; renderKind('series'); });
  // Arriver en bas d'une grille charge la suite tout seul, comme le Guide le
  // fait déjà : le bouton « Charger plus » est sous la liste, donc sous la
  // barre d'onglets fixe, et devoir le viser pour chaque page de soixante
  // cartes casse le parcours — à la télécommande comme au doigt. Le bouton
  // reste en place, il sert de repli et de repère.
  function autoCharger(boutonId) {
    var btn = $id(boutonId);
    if (!btn || !window.IntersectionObserver) return;
    var enCours = false;
    // Placée AVANT la rangée du bouton, pas dedans : dans un conteneur flex,
    // un élément vide n'a aucune surface et ne croise donc jamais la vue.
    var rangee = btn.parentNode;
    var sentinelle = el('div', 'auto-sentinelle');
    rangee.parentNode.insertBefore(sentinelle, rangee);
    new IntersectionObserver(function (entries) {
      if (!entries[0].isIntersecting || enCours) return;
      if (btn.style.display === 'none') return;   // plus rien à charger
      // Vue Bouquets : le même bouton sert à révéler les bouquets étrangers,
      // volontairement masqués au départ. Les faire apparaître d'eux-mêmes en
      // arrivant en bas viderait ce filtre de son sens.
      if (boutonId === 'plusDirect' && state.directView === 'bouquets') return;
      enCours = true;
      btn.click();
      // Le rendu qui suit peut être asynchrone (requête Xtream) : on rouvre
      // la porte un peu après, sinon un seul passage enchaînerait dix pages.
      setTimeout(function () { enCours = false; }, 600);
    }, { rootMargin: '300px' }).observe(sentinelle);
  }

  $id('plusDirect').addEventListener('click', function () {
    if (state.directView === 'bouquets') { state.bouquetsAllCountries = true; scheduleStartFocus(); }
    else state.shown.direct += PAGE_SIZE;
    renderKind('direct');
  });
  $id('plusFilms').addEventListener('click', function () { state.shown.films += PAGE_SIZE; renderKind('films'); });
  $id('plusSeries').addEventListener('click', function () { state.shown.series += PAGE_SIZE; renderKind('series'); });

  function switchDirectView(view, garderTous) {
    state.directView = view;
    if (view === 'bouquets') state.bouquetsAllCountries = !!garderTous;
    Array.prototype.forEach.call(document.querySelectorAll('#directViewToggle .view-btn'), function (x) { x.classList.toggle('active', x.dataset.view === view); });
    renderKind('direct');
    if (view === '3d') {
      // Après le rendu : la scène n'est visible qu'à ce moment-là.
      setTimeout(function () { var sc = $id('scene3d'); if (sc && sc.style.display !== 'none') sc.focus(); }, 60);
    }
  }
  $id('directViewToggle').addEventListener('click', function (e) {
    var b = e.target.closest('.view-btn');
    if (!b) return;
    // Télé : seul le bouton Immersion reste, il sert donc d'interrupteur.
    if (estAtv() && b.dataset.view === '3d' && state.directView === '3d') { switchDirectView('liste'); return; }
    if (b.classList.contains('active')) return;
    switchDirectView(b.dataset.view);
  });

  // ---------- Recherche universelle (Accueil) ----------
  // Charge une fois par playlist (mis en cache dans state.searchCache) le
  // pool complet d'un kind (direct/films/series), sans filtre de catégorie
  // ni pagination — réutilisé à chaque frappe de la recherche universelle.
  function searchPool(kindKey) {
    if (state.searchCache[kindKey]) return state.searchCache[kindKey];
    var pl = state.playlist;
    if (!pl) return Promise.resolve([]);
    var p;
    if (pl.type === 'm3u') {
      var m3uKind = kindKey === 'direct' ? 'live' : kindKey === 'films' ? 'vod' : 'series';
      p = ensureM3uLoaded().then(function (data) {
        var pool = data.items.filter(function (it) { return it.kind === m3uKind; });
        if (kindKey === 'series') {
          return M3U.groupSeries(pool).map(function (s) {
            return { key: 'serie:' + pl.id + ':' + s.nom, kind: 'series', name: s.nom, logo: s.logo, group: s.groupTitle, saisons: s.saisons };
          });
        }
        var items = pool.filter(function (it) { return it.url && !looksLikeSeparator(it.name) && !isHiddenChannel(it.name); })
          .map(function (it) { return Object.assign({}, it, { epgKey: it.tvgId || null, group: it.groupTitle, logo: it.tvgLogo, chno: it.tvgChno || '' }); });
        return (kindKey === 'direct' || kindKey === 'films') ? groupChannels(items) : items;
      });
    } else {
      p = kindKey === 'direct' ? ensureAllDirectItems() : ensureXtreamItems(kindKey, '');
      if (kindKey === 'direct') p = p.then(excludeRadio).then(excludeHidden);
      if (kindKey === 'direct' || kindKey === 'films') p = p.then(groupChannels);
    }
    p = p.then(function (items) { return filterAdultLocked(items).visible; });
    state.searchCache[kindKey] = p;
    return p;
  }

  function openSerie(serie) {
    return (state.playlist && state.playlist.type === 'm3u') ? openSerieM3u(serie) : openSerieXtream(serie);
  }

  // Émissions du guide, par petits lots : des dizaines de milliers de titres
  // figeraient l'écran d'un boîtier. `valable` devient faux si la recherche change.
  var EMISSIONS_PAGE = 12;
  function chercherEmissions(q, valable) {
    return searchPool('direct').then(function (items) {
      var favs = {};
      Store.getFavoris().forEach(function (f) { favs[f.url] = true; });
      var ordre = items.filter(function (i) { return favs[i.url]; }).concat(items.filter(function (i) { return !favs[i.url]; }));
      var listes = Agenda.listesUniques(ordre, function (i) { return Epg.progsFor(state.epgMap, cleEpg(i), i.name); });
      var trouvees = [], i = 0;
      return new Promise(function (fini) {
        (function lot() {
          if (!valable()) return fini(null);
          trouvees = trouvees.concat(Agenda.chercherEmissions(listes.slice(i, i + 30), q, Date.now()));
          i += 30;
          if (i < listes.length) setTimeout(lot, 0);
          else fini(Agenda.trierEmissions(trouvees));
        })();
      });
    });
  }
  function quand(prog) {
    var now = Date.now();
    if (prog.start <= now) return 'En ce moment';
    var d = new Date(prog.start), jour = new Date(now);
    if (d.toDateString() === jour.toDateString()) return heure(prog.start);
    jour.setDate(jour.getDate() + 1);
    return (d.toDateString() === jour.toDateString() ? 'Demain'
      : d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' })) + ' ' + heure(prog.start);
  }
  function montrerEmissions(box, emissions, combien) {
    box.innerHTML = '';
    if (!emissions.length) return;
    box.appendChild(el('div', 'cat-title', '🗓️ Émissions (' + emissions.length + ')'));
    var liste = el('div', 'now-liste');
    emissions.slice(0, combien).forEach(function (e) {
      var c = { url: e.chaine.url, name: e.chaine.name, logo: e.chaine.logo, epgKey: cleEpg(e.chaine) };
      liste.appendChild(ligneEmission(c, e.prog, quand(e.prog) + ' · ' + c.name, function () { openProgActions(c, e.prog); }));
    });
    box.appendChild(liste);
    if (emissions.length > combien) {
      var plus = el('button', 'ghost wide', 'Plus d’émissions');
      plus.addEventListener('click', function () {
        montrerEmissions(box, emissions, combien + EMISSIONS_PAGE);
        var suite = box.querySelectorAll('.now-ligne')[combien];
        if (suite) suite.focus();
      });
      box.appendChild(plus);
    }
  }
  // Guide arrivé pendant une recherche : la compléter, sans toucher au reste.
  var completerRecherche = null;

  var universalSearchTimer;
  function renderUniversalSearch() {
    var input = $id('rechUniverselle');
    var q = input.value.trim().toLowerCase();
    var out = $id('accueilSearchResults');
    out.innerHTML = '';
    completerRecherche = null;
    if (!q || !state.playlist) return;
    out.appendChild(el('div', 'hint', 'Recherche…'));
    Promise.all([searchPool('direct'), searchPool('films'), searchPool('series')]).then(function (r) {
      if (input.value.trim().toLowerCase() !== q) return; // la recherche a changé entre-temps
      var dir = r[0].filter(function (it) { return matchesSearch(it, q); }).slice(0, 8);
      var fil = r[1].filter(function (it) { return matchesSearch(it, q); }).slice(0, 8);
      var ser = r[2].filter(function (it) { return matchesSearch(it, q); }).slice(0, 8);
      out.innerHTML = '';
      var vide = !dir.length && !fil.length && !ser.length;
      var boxEmissions = el('div', 'emissions-trouvees');
      function valable() { return input.value.trim().toLowerCase() === q && boxEmissions.isConnected; }
      function emissions() {
        if (!valable()) return;
        boxEmissions.innerHTML = '';
        if (!state.epgMap) {
          kickEpg();
          boxEmissions.appendChild(el('p', 'hint', state.epgLoading ? 'Émissions : guide TV en cours de chargement…'
            : vide ? 'Aucun résultat. Guide TV indisponible : émissions non cherchées.' : 'Guide TV indisponible : émissions non cherchées.'));
          return;
        }
        chercherEmissions(q, valable).then(function (trouvees) {
          if (!trouvees || !valable()) return;
          montrerEmissions(boxEmissions, trouvees, EMISSIONS_PAGE);
          if (vide && !trouvees.length) boxEmissions.appendChild(el('div', 'hint', 'Aucun résultat.'));
        });
      }
      completerRecherche = emissions;
      [['📺 Chaînes', dir, openChannelVersions], ['🎬 Films', fil, openFilm], ['🎞️ Séries', ser, openSerie]].forEach(function (section) {
        var label = section[0], items = section[1], onOpen = section[2];
        if (!items.length) return;
        out.appendChild(el('div', 'cat-title', label));
        var grid = el('div', 'grid-cartes liste');
        items.forEach(function (it) { grid.appendChild(card(it, { onOpen: onOpen })); });
        out.appendChild(grid);
      });
      // Juste après les chaînes, avant les films et séries.
      out.insertBefore(boxEmissions, dir.length ? out.children[2] || null : out.firstChild);
      emissions();
    }).catch(function (err) {
      out.innerHTML = '';
      out.appendChild(el('div', 'hint', 'Recherche impossible : ' + err.message));
    });
  }
  (function () {
    var input = $id('rechUniverselle');
    var croix = ajouterBoutonEffacer(input, renderUniversalSearch);
    input.addEventListener('input', function () {
      if (croix) croix.classList.toggle('on', !!input.value);
      clearTimeout(universalSearchTimer);
      universalSearchTimer = setTimeout(renderUniversalSearch, 250);
    });
  })();

  // ---------- Guide TV (agenda heure par heure) ----------
  // Toutes les chaînes « en direct » de la playlist active, indépendamment
  // du filtre par catégorie utilisé dans l'onglet En direct. Les entrées
  // décoratives (séparateurs de catégorie) sont exclues.
  function directChannels() {
    var pl = state.playlist;
    if (!pl) return Promise.resolve([]);
    if (pl.type === 'm3u') {
      return ensureM3uLoaded().then(function (data) {
        return data.items
          .filter(function (it) { return it.kind === 'live' && it.url && !looksLikeSeparator(it.name) && !isHiddenChannel(it.name); })
          .map(function (it) { return Object.assign({}, it, { epgKey: it.tvgId || null, logo: it.tvgLogo, chno: it.tvgChno || '' }); });
      });
    }
    return ensureAllDirectItems().then(function (items) { return excludeHidden(excludeRadio(items)); });
  }

  // ---------- Actions sur une émission du Guide ----------
  // Trois usages pour un même bloc : voir la chaîne tout de suite, lancer
  // l'enregistrement immédiatement (jusqu'à la fin de l'émission), ou
  // programmer celui d'une émission à venir.
  function heure(ms) {
    return new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }

  var avantFiche = null;   // ligne d'où la fiche a été ouverte
  function closeProgModal() {
    $id('progModal').style.display = 'none';
    var cible = avantFiche; avantFiche = null;
    if (cible && cible.isConnected && cible.focus) cible.focus();
  }

  // ---------- rappels « Me prévenir » ----------
  // Vérifiés tant que l'appli est ouverte. Devant une chaîne, c'est le lecteur
  // natif qui montre le message ; sinon une fenêtre de la page.
  var dernierRappel = null, rappelOccupe = false;
  function ouvrirChaineRappel(r) {
    if (Player.isOpen && Player.isOpen()) Player.close();
    Player.open(r.url, r.name, { live: true, epgKey: r.epgKey, logo: r.logo });
  }
  function fermerRappel() { $id('rappelModal').style.display = 'none'; scheduleStartFocus(); }
  function verifierRappels() {
    if (rappelOccupe || $id('rappelModal').style.display !== 'none') return;
    var r = Agenda.rappelDu(Date.now());
    if (!r) return;
    var natif = Player.rappelNatif ? Player.rappelNatif(r) : null;
    if (natif) {
      rappelOccupe = true;
      dernierRappel = r;
      natif.then(function (montre) {
        rappelOccupe = false;
        if (montre) Agenda.oterRappel(r.url, r.debut);
      });
      return;
    }
    if (document.hidden) return;   // appli en arrière-plan : au prochain passage
    dernierRappel = r;
    Agenda.oterRappel(r.url, r.debut);
    $id('rappelTitre').textContent = '🔔 ' + r.titre;
    $id('rappelSub').textContent = r.name + ' · ' + heure(r.debut);
    $id('rappelModal').style.display = 'flex';
    $id('rappelOui').focus();
  }
  setInterval(verifierRappels, 15000);

  // ---------- séries à enregistrer ----------
  // Compare chaque série suivie au guide et programme les nouveaux épisodes.
  // Un passage à la fois : deux en parallèle programmeraient deux fois.
  var suiviEnCours = Promise.resolve();
  function suivreSeries() {
    suiviEnCours = suiviEnCours.then(function () {
      var pl = state.playlist, regles = Agenda.series().filter(function (s) { return pl && s.playlistId === pl.id; });
      if (!regles.length || !state.epgMap || !Recorder.isAvailable()) return null;
      var bilan = { ajoutes: 0, conflits: [] };
      return regles.reduce(function (suite, regle) {
        return suite.then(function () { return Recorder.listScheduled(); }).then(function (prevus) {
          var r = Agenda.aProgrammer(regle, Epg.progsFor(state.epgMap, regle.epgKey, regle.name), prevus, Date.now());
          bilan.conflits = bilan.conflits.concat(r.conflits);
          bilan.ajoutes += r.ajouter.length - r.retirer.length;
          return r.retirer.reduce(function (s, p) { return s.then(function () { return Recorder.cancelScheduled(p.id); }); }, Promise.resolve())
            .then(function () {
              return r.ajouter.reduce(function (s, e) {
                return s.then(function () { return Recorder.schedule({ url: regle.url, name: e.titre, key: regle.epgKey }, e.start, e.stop); });
              }, Promise.resolve());
            });
        });
      }, Promise.resolve()).then(function () {
        if (isTabActive('maliste')) renderEnregistrements();
        return bilan;
      });
    }).catch(function (err) { console.warn('Séries', err && err.message); return null; });
    return suiviEnCours;
  }
  function suivreSerie(item, prog) {
    if (!Agenda.poserSerie(item, prog, state.playlist && state.playlist.id)) { toast('Série impossible à suivre.'); return; }
    suivreSeries().then(function (b) {
      if (!b) { toast('Série suivie. Les épisodes seront programmés au prochain chargement du guide.'); return; }
      var n = b.ajoutes;
      toast('Série suivie — ' + (n > 0 ? n + ' enregistrement' + (n > 1 ? 's' : '') + ' programmé' + (n > 1 ? 's' : '') : 'aucun nouvel épisode annoncé pour l’instant') +
        (b.conflits.length ? '. En même temps que « ' + b.conflits[0].avec + ' » : non programmé.' : ''));
    });
  }
  function nePlusSuivre(url, titre) {
    var regle = Agenda.serieDe(url, titre);
    if (!regle) return Promise.resolve();
    Agenda.oterSerie(url, titre);
    // Les épisodes déjà programmés partent avec la règle.
    return suiviEnCours.then(function () { return Recorder.listScheduled(); }).then(function (prevus) {
      return Promise.all(prevus.filter(function (p) { return p.url === url && Agenda.cleTitre(p.title) === regle.cle; })
        .map(function (p) { return Recorder.cancelScheduled(p.id); }));
    }).then(function () { toast('« ' + regle.titre + ' » n’est plus suivie.'); });
  }

  function progAction(box, libelle, onClick, primaire) {
    var b = el('button', primaire ? 'primary' : 'ghost', libelle);
    // Un <button> est déjà navigable au D-pad : pas de makeFocusable ici,
    // qui rejouerait le clic par-dessus celui du navigateur.
    b.addEventListener('click', function () { closeProgModal(); onClick(); });
    box.appendChild(b);
    return b;
  }

  function openProgActions(item, prog) {
    avantFiche = document.activeElement;
    var maintenant = Date.now();
    var enCours = prog.start <= maintenant && prog.stop > maintenant;
    var aVenir = prog.start > maintenant;
    var chaine = { url: item.url, name: prog.titre || item.name, key: item.epgKey };

    $id('progModalTitle').textContent = prog.titre || item.name;
    $id('progModalSub').textContent = item.name + ' · ' + heure(prog.start) + ' → ' + heure(prog.stop) +
      (enCours ? ' · en cours' : aVenir ? ' · à venir' : ' · terminé');
    // Le résumé vient de la balise <desc> du XMLTV. Tous les fournisseurs n'en
    // mettent pas, et il n'est gardé que sur 48 h (voir epg.js) : on le dit
    // plutôt que de laisser un blanc inexpliqué.
    var descEl = $id('progModalDesc');
    descEl.textContent = prog.desc || 'Pas de descriptif fourni pour cette émission.';
    descEl.style.opacity = prog.desc ? '' : '.6';

    var box = $id('progModalActions');
    box.innerHTML = '';
    var revoir = Rattrapage.possible(item.url, prog);
    function boutonDirect(primaire) {
      progAction(box, (aVenir || enCours ? '▶ Regarder ' : '▶ Direct : ') + item.name, function () {
        Player.open(item.url, item.name, { live: true, epgKey: item.epgKey, logo: item.logo });
      }, primaire);
    }
    // Émission passée : la revoir d'abord. En cours : le direct d'abord.
    if (!revoir || enCours) boutonDirect(true);
    if (revoir) progAction(box, enCours ? '⏮ Reprendre au début' : '⏮ Revoir cette émission', function () { revoirEmission(item, prog); }, !enCours);
    if (revoir && !enCours) boutonDirect(false);

    if (Recorder.isAvailable()) {
      if (enCours) {
        // Jusqu'à la fin de l'émission, avec deux minutes de marge : les
        // grilles EPG sont rarement à la seconde près.
        var reste = prog.stop - maintenant + 2 * 60 * 1000;
        progAction(box, '⏺ Enregistrer jusqu’à ' + heure(prog.stop), function () {
          Recorder.startNow(chaine, reste).then(function () {
            toast('Enregistrement en cours — « ' + chaine.name + ' »');
          }).catch(function (err) { toast('Enregistrement impossible : ' + err.message); });
        });
      } else {
        progAction(box, '⏺ Enregistrer maintenant (2 h)', function () {
          Recorder.startNow(chaine, 2 * 60 * 60 * 1000).then(function () {
            toast('Enregistrement en cours — « ' + item.name + ' »');
          }).catch(function (err) { toast('Enregistrement impossible : ' + err.message); });
        });
      }
      if (aVenir) {
        progAction(box, '🕒 Programmer (' + heure(prog.start) + ' → ' + heure(prog.stop) + ')', function () {
          Recorder.schedule(chaine, prog.start, prog.stop).then(function () {
            toast('« ' + chaine.name + ' » programmé.');
          }).catch(function (err) { toast('Programmation impossible : ' + err.message); });
        });
      }
      if (prog.titre) {
        if (Agenda.serieDe(item.url, prog.titre)) progAction(box, '🔁 Ne plus enregistrer la série', function () { nePlusSuivre(item.url, prog.titre); });
        else progAction(box, '🔁 Enregistrer la série', function () { suivreSerie(item, prog); });
      }
    }
    if (aVenir) {
      if (Agenda.aRappel(item.url, prog.start)) progAction(box, '🔕 Ne plus me prévenir', function () { Agenda.oterRappel(item.url, prog.start); toast('Rappel retiré.'); });
      else progAction(box, '🔔 Me prévenir', function () {
        toast(Agenda.poserRappel(item, prog) ? 'Rappel à ' + heure(prog.start) + ', si l’appli est ouverte.' : 'Rappel impossible : mémoire pleine.');
      });
    }

    $id('progModal').style.display = 'flex';
    var premier = box.firstChild;
    if (premier && premier.focus) premier.focus();
  }

  function renderGuide(resetScroll) {
    var pl = state.playlist;
    var wrap = $id('guideWrap'), moreBtn = $id('plusGuide'), search = $id('rechGuide'), dayLabel = $id('guideDayLabel'), hintEl = $id('guideHint');

    if (!pl) {
      wrap.innerHTML = '';
      hintEl.innerHTML = '';
      hintEl.appendChild(el('div', 'hint', 'Choisis ou ajoute une playlist dans l’onglet Playlists.'));
      moreBtn.style.display = 'none';
      return;
    }

    kickEpg();

    var dayStartDate = new Date();
    dayStartDate.setHours(0, 0, 0, 0);
    var dayStart = dayStartDate.getTime() + state.guideDayOffset * DAY_MS;
    var dayEnd = dayStart + DAY_MS;
    dayLabel.textContent = state.guideDayOffset === 0
      ? 'Aujourd’hui · ' + new Date(dayStart).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })
      : new Date(dayStart).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });

    directChannels().then(function (all) {
      var q = search.value.trim().toLowerCase();
      // Position de défilement d'avant : « Charger plus » ajoute des lignes en
      // bas, et la remise à zéro systématique qui suivait ramenait la vue en
      // haut — le bouton paraissait ne rien faire.
      var defilementAvant = wrap.scrollTop, gaucheAvant = wrap.scrollLeft;
      // Ligne qui avait le focus : la grille est entièrement reconstruite, donc
      // sans ça la télécommande repart en haut à chaque chargement de la suite
      // — c'est ce qui donnait l'impression de ne pas pouvoir descendre.
      var focusAvant = document.activeElement && document.activeElement.dataset
        ? document.activeElement.dataset.guideRow : null;
      var list = all.filter(function (it) { return matchesSearch(it, q); });
      // Programmes d'une chaîne : jusqu'à trois parcours de la liste entière
      // par rendu du Guide (filtre « chaînes guidées », comptage du
      // diagnostic, puis une fois par ligne affichée). Mémorisé le temps de
      // ce rendu — l'EPG, lui, ne change pas en cours de route.
      var progsMemo = {};
      function progsDe(it) {
        var k = (it.epgKey || '') + '\n' + (it.name || '');
        if (!(k in progsMemo)) progsMemo[k] = Epg.progsFor(state.epgMap, it.epgKey, it.name) || [];
        return progsMemo[k];
      }
      // Un bouquet IPTV compte des milliers de chaînes dont la source EPG
      // n'en guide qu'une partie : sans ce filtre, le Guide s'ouvre sur des
      // pages entières de « Pas de programme disponible » (les bouquets
      // Disney+/événements en tête de playlist, sans tvg-id).
      var totalAvant = list.length, guidees = null;
      if (state.epgMap && Store.getGuideAvecProgramme()) {
        guidees = list.filter(function (it) { return progsDe(it).length > 0; });
        // Aucune chaîne guidée : on remontre tout plutôt qu'un écran vide,
        // le message d'explication est affiché juste en dessous.
        if (guidees.length) list = guidees;
      }
      setZapList(list);
      wrap.innerHTML = '';
      // Messages de statut rendus hors de #guideWrap : ce conteneur se
      // scrolle horizontalement pour amener l'heure courante en vue (voir
      // wrap.scrollLeft plus bas), y compris pour tout son contenu — un
      // message ⚠️/ℹ️ ajouté DANS wrap (comme avant) démarre au bord gauche
      // de cette zone scrollable large de 3000px (24h) et se retrouve donc
      // entraîné hors champ par ce même scroll horizontal, laissant un
      // vide visuel à sa place — pas un texte invisible, un texte présent
      // dans le DOM mais scrollé hors de l'écran. D'où #guideHint, une
      // zone dédiée et non scrollable, juste au-dessus.
      hintEl.innerHTML = '';
      if (state.epgError) {
        hintEl.appendChild(el('div', 'hint', '⚠️ ' + state.epgError + ' — les chaînes restent utilisables, sans programme affiché.'));
      } else if (state.epgDebug && state.epgMap) {
        // Diagnostic : le chargement peut réussir (pas d'erreur) tout en
        // ne contenant aucun programme exploitable pour CES chaînes
        // précisément (identifiants/noms qui ne concordent pas avec la
        // source EPG) — sans ce chiffre, indiscernable d'un guide qui n'a
        // simplement pas encore chargé.
        var matched = guidees ? guidees.length
          : list.filter(function (it) { return progsDe(it).length > 0; }).length;
        if (matched === 0 && list.length > 0) {
          hintEl.appendChild(el('div', 'hint',
            'ℹ️ Guide chargé (' + state.epgDebug.channelCount + ' chaîne(s) dans le flux EPG) mais aucun programme ne correspond à tes ' +
            list.length + ' chaîne(s) — identifiants/noms différents entre la playlist et la source EPG.'));
        } else if (guidees && matched < totalAvant) {
          hintEl.appendChild(el('div', 'hint',
            'ℹ️ ' + matched + ' chaîne(s) guidée(s) sur ' + totalAvant +
            ' — décoche « Chaînes avec programme » pour afficher les autres.'));
        }
      }
      if (state.epgDebug && state.epgDebug.leger && dayStart >= Epg.finLegere(Date.now())) {
        hintEl.appendChild(el('div', 'hint',
          'ℹ️ Sur cet appareil, le programme est limité à aujourd’hui et demain pour ne pas saturer sa mémoire.'));
      }
      if (!list.length) {
        hintEl.appendChild(el('div', 'hint', state.epgLoading
          ? 'Chargement du guide… (le fichier du fournisseur peut peser plusieurs dizaines de Mo)'
          : 'Aucun résultat.'));
        moreBtn.style.display = 'none';
        return;
      }

      var shown = state.shown.guide;
      var now = Date.now();
      var grid = el('div', 'guide-grid');

      var corner = el('div', 'guide-corner');
      grid.appendChild(corner);

      var hoursHeader = el('div', 'guide-hours');
      for (var h = 0; h < 24; h++) {
        var tick = el('div', 'guide-hour-tick', (h < 10 ? '0' + h : h) + 'h');
        tick.style.left = (h * 60 * PX_PER_MIN) + 'px';
        tick.style.width = (60 * PX_PER_MIN) + 'px';
        hoursHeader.appendChild(tick);
      }
      grid.appendChild(hoursHeader);

      list.slice(0, shown).forEach(function (item, position) {
        var chan = el('div', 'guide-chan');
        chan.dataset.guideRow = String(position);
        if (item.logo) {
          var img = document.createElement('img');
          img.loading = 'lazy'; img.src = item.logo; img.alt = '';
          img.onerror = function () { img.remove(); };
          chan.appendChild(img);
        }
        var progs = progsDe(item);

        var texte = el('div', 'guide-chan-txt');
        texte.appendChild(el('span', null, item.name));
        // Prochaine émission : retirée des vignettes de chaînes (trop
        // encombrante), elle a sa place ici — mais seulement sur la journée
        // en cours, « ensuite » n'ayant aucun sens sur un autre jour.
        if (state.guideDayOffset === 0) {
          var suite = Epg.nowNext(state.epgMap, item.epgKey, item.name);
          if (suite && suite.next) {
            texte.appendChild(el('div', 'guide-next',
              'Ensuite : ' + (suite.next.titre || '(sans titre)') +
              (suite.next.start ? ' · ' + new Date(suite.next.start).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '')));
          }
        }
        chan.appendChild(texte);
        chan.addEventListener('click', function () { Player.open(item.url, item.name, { live: true, epgKey: item.epgKey, logo: item.logo }); });
        grid.appendChild(makeFocusable(chan));

        var timeline = el('div', 'guide-timeline');
        var visible = progs.filter(function (p) { return p.start != null && p.stop != null && p.stop > dayStart && p.start < dayEnd; });
        if (!visible.length) {
          timeline.appendChild(el('div', 'guide-empty', 'Pas de programme disponible'));
        } else {
          visible.forEach(function (p) {
            var s = Math.max(p.start, dayStart), e = Math.min(p.stop, dayEnd);
            var isNow = now >= p.start && now < p.stop;
            var block = el('div', 'guide-prog' + (isNow ? ' now' : ''), p.titre || '(sans titre)');
            block.style.left = ((s - dayStart) / 60000 * PX_PER_MIN) + 'px';
            block.style.width = Math.max(28, (e - s) / 60000 * PX_PER_MIN) + 'px';
            block.title = p.titre || '';
            block.dataset.guideRow = String(position);
            // Un clic sur une émission ne lance plus directement la chaîne :
            // il ouvre le choix regarder / enregistrer maintenant / programmer.
            // Le petit ⏺ posé dans le bloc était invisible sur une télé et
            // ne proposait que la programmation.
            block.addEventListener('click', function () { openProgActions(item, p); });
            timeline.appendChild(makeFocusable(block));
          });
        }
        grid.appendChild(timeline);
      });

      if (now >= dayStart && now < dayEnd) {
        var nowLine = el('div', 'guide-nowline');
        nowLine.style.left = (120 + (now - dayStart) / 60000 * PX_PER_MIN) + 'px';
        grid.appendChild(nowLine);
      }

      wrap.appendChild(grid);
      moreBtn.style.display = list.length > shown ? '' : 'none';

      // Le contenu a été entièrement reconstruit : on remet le joueur là où il
      // était, sinon « Charger plus » (qui rallonge la liste par le bas) et le
      // rafraîchissement en arrière-plan de l'EPG renvoient tous les deux la
      // vue en haut. Les messages ⚠️/ℹ️ ne craignent plus rien : ils vivent
      // dans #guideHint, en dehors de cette zone défilante.
      wrap.scrollTop = resetScroll ? 0 : Math.min(defilementAvant, Math.max(0, wrap.scrollHeight - wrap.clientHeight));
      // Après un « Charger plus », on AMÈNE le joueur sur la première chaîne
      // ajoutée : en restant à la même position, la liste s'allongeait sous
      // l'écran et le bouton avait l'air de ne rien faire.
      var cible = guideFocusRow != null
        ? wrap.querySelector('.guide-chan[data-guide-row="' + guideFocusRow + '"]')
        : (focusAvant != null ? wrap.querySelector('.guide-chan[data-guide-row="' + focusAvant + '"]') : null);
      var versSuite = guideFocusRow != null;
      guideFocusRow = null;
      if (!resetScroll) wrap.scrollLeft = gaucheAvant;
      if (!resetScroll && cible) {
        if (cible.scrollIntoView) cible.scrollIntoView({ block: versSuite ? 'start' : 'nearest', inline: 'nearest' });
        if (cible.focus) cible.focus({ preventScroll: true });
      }
      if (resetScroll) {
        wrap.scrollLeft = state.guideDayOffset === 0 ? Math.max(0, (now - dayStart) / 60000 * PX_PER_MIN - 80) : 0;
      }
      focusSiLibre();
    }).catch(function (err) {
      wrap.innerHTML = '';
      hintEl.innerHTML = '';
      hintEl.appendChild(el('div', 'hint', 'Impossible de charger les chaînes : ' + err.message));
      moreBtn.style.display = 'none';
    });
  }

  onSearchInput('rechGuide', function () { state.shown.guide = GUIDE_PAGE; renderGuide(false); });
  // Numéro de la ligne à rejoindre après le prochain rendu (première chaîne
  // ajoutée par « Charger plus »).
  var guideFocusRow = null;

  $id('plusGuide').addEventListener('click', function () {
    guideFocusRow = state.shown.guide;
    state.shown.guide += GUIDE_PAGE;
    renderGuide(false);
  });

  // CHARGEMENT AUTOMATIQUE EN BAS DE LISTE. Sur une télé, le bouton « Charger
  // plus » est sous la grille, donc sous la barre d'onglets : à la télécommande
  // on ne l'atteint jamais. Arriver au bas du guide charge maintenant la suite
  // tout seul (le bouton reste, pour la souris et le tactile).
  var guideAutoEnCours = false;
  $id('guideWrap').addEventListener('scroll', function () {
    var wrap = this;
    if (guideAutoEnCours) return;
    if (wrap.scrollTop + wrap.clientHeight < wrap.scrollHeight - 120) return;
    if ($id('plusGuide').style.display === 'none') return;
    guideAutoEnCours = true;
    state.shown.guide += GUIDE_PAGE;
    renderGuide(false);
    // Défilement automatique : on ne déplace pas le joueur, il descend déjà.
    // Le rendu est asynchrone (directChannels) : on rouvre la porte un peu
    // après, sinon un seul geste de défilement chargerait dix pages.
    setTimeout(function () { guideAutoEnCours = false; }, 600);
  });
  $id('guidePrevDay').addEventListener('click', function () { state.guideDayOffset--; state.shown.guide = GUIDE_PAGE; renderGuide(true); });
  $id('guideNextDay').addEventListener('click', function () { state.guideDayOffset++; state.shown.guide = GUIDE_PAGE; renderGuide(true); });
  $id('guideDayLabel').addEventListener('click', function () {
    if (state.guideDayOffset === 0) return;
    state.guideDayOffset = 0; state.shown.guide = GUIDE_PAGE; renderGuide(true);
  });

  // ---------- détail d'une série ----------
  // Chaque saison est un <details> replié par défaut : évite d'afficher
  // d'un coup la liste complète des épisodes de toutes les saisons.
  function seasonSection(label) {
    var det = document.createElement('details');
    det.className = 'saison';
    var sum = document.createElement('summary');
    sum.className = 'saison-titre';
    sum.textContent = label;
    det.appendChild(sum);
    var wrap = el('div', 'episodes');
    det.appendChild(wrap);
    return { det: det, wrap: wrap };
  }

  function openSerieM3u(serie) {
    showSerieShell(serie.name, serie.logo, function (body) {
      // Tous les épisodes dans l'ordre : le lecteur enchaîne le suivant.
      var suite = [];
      Object.keys(serie.saisons).sort(function (a, b) { return a - b; }).forEach(function (n) {
        serie.saisons[n].slice().sort(function (a, b) { return a.episode - b.episode; }).forEach(function (ep) {
          suite.push({ url: ep.url, title: serie.name + ' · S' + n + 'E' + ep.episode });
        });
      });
      Object.keys(serie.saisons).sort(function (a, b) { return a - b; }).forEach(function (n) {
        var episodes = serie.saisons[n].sort(function (a, b) { return a.episode - b.episode; });
        var sec = seasonSection('Saison ' + n + ' · ' + episodes.length + ' épisode' + (episodes.length > 1 ? 's' : ''));
        episodes.forEach(function (ep) {
          sec.wrap.appendChild(episodeRow('Épisode ' + ep.episode + (ep.name && ep.name !== serie.name ? ' — ' + ep.name : ''), function () {
            Player.open(ep.url, serie.name + ' · S' + n + 'E' + ep.episode, { episodes: suite });
          }));
        });
        body.appendChild(sec.det);
      });
    });
  }

  function openSerieXtream(serie) {
    var pl = state.playlist, cfg = xtreamCfg(pl);
    showSerieShell(serie.name, serie.logo, function (body) {
      body.appendChild(el('div', 'hint', 'Chargement des saisons…'));
      Xtream.seriesInfo(cfg, serie.seriesId).then(function (info) {
        body.innerHTML = '';
        var episodes = (info && info.episodes) || {};
        var seasons = Object.keys(episodes).sort(function (a, b) { return a - b; });
        if (!seasons.length) { body.appendChild(el('div', 'hint', 'Aucun épisode disponible.')); return; }
        var suite = [];
        seasons.forEach(function (n) {
          (episodes[n] || []).forEach(function (ep) {
            suite.push({ url: Xtream.streamUrl(cfg, 'series', ep.id, ep.container_extension || 'mp4'),
              title: serie.name + ' · S' + n + 'E' + (ep.episode_num || '?') });
          });
        });
        seasons.forEach(function (n) {
          var eps = episodes[n];
          var sec = seasonSection('Saison ' + n + ' · ' + eps.length + ' épisode' + (eps.length > 1 ? 's' : ''));
          eps.forEach(function (ep) {
            var url = Xtream.streamUrl(cfg, 'series', ep.id, ep.container_extension || 'mp4');
            sec.wrap.appendChild(episodeRow('Épisode ' + (ep.episode_num || '?') + (ep.title ? ' — ' + ep.title : ''), function () {
              Player.open(url, serie.name + ' · S' + n + 'E' + (ep.episode_num || '?'), { episodes: suite });
            }));
          });
          body.appendChild(sec.det);
        });
        focusSiLibre();
      }).catch(function (err) { body.innerHTML = ''; body.appendChild(el('div', 'hint', 'Erreur : ' + err.message)); });
    });
  }

  function episodeRow(label, onClick) {
    var row = el('button', 'episode-row');
    row.appendChild(el('span', null, label));
    row.appendChild(el('span', 'ep-play', '▶'));
    row.addEventListener('click', onClick);
    return row;
  }

  function showSerieShell(nom, logo, fill) {
    $id('seriesRacine').style.display = 'none';
    var det = $id('serieDetail');
    det.style.display = '';
    det.innerHTML = '';
    var back = el('button', 'ghost', '← Séries');
    back.style.marginBottom = '10px';
    back.addEventListener('click', function () { det.style.display = 'none'; $id('seriesRacine').style.display = ''; rendreFocus('seriesRacine'); });
    det.appendChild(back);
    var head = el('div', 'card');
    head.appendChild(el('h2', null, nom));
    det.appendChild(head);
    var body = el('div');
    det.appendChild(body);
    fill(body);
    scheduleStartFocus();
  }

  // ---------- détail d'un film ----------
  function showFilmShell(fill) {
    $id('filmsRacine').style.display = 'none';
    var det = $id('filmDetail');
    det.style.display = '';
    det.innerHTML = '';
    var back = el('button', 'ghost', '← Films');
    back.style.marginBottom = '10px';
    back.addEventListener('click', function () { det.style.display = 'none'; $id('filmsRacine').style.display = ''; rendreFocus('filmsRacine'); });
    det.appendChild(back);
    fill(det);
  }

  // Affiche, descriptif et âge : uniquement disponibles pour les comptes
  // Xtream Codes (get_vod_info) — une playlist M3U ne transporte aucune de
  // ces métadonnées, seulement logo/nom/groupe.
  function renderFilmDetails(container, item, info) {
    var wrap = el('div', 'film-detail');
    var poster = info.cover_big || info.movie_image || item.logo;
    if (poster) {
      var img = document.createElement('img');
      img.className = 'film-poster';
      img.loading = 'lazy';
      img.src = poster;
      img.alt = '';
      img.onerror = function () { img.remove(); };
      wrap.appendChild(img);
    }

    var col = el('div', 'film-info');
    col.appendChild(el('h2', 'film-titre', item.name));

    var badges = el('div', 'film-badges');
    var age = info.age || info.mpaa_rating;
    if (age) badges.appendChild(el('span', 'film-badge film-badge-age', '🔞 ' + age));
    var rating = parseFloat(info.rating);
    if (rating > 0) badges.appendChild(el('span', 'film-badge', '★ ' + rating.toFixed(1)));
    if (info.duration) badges.appendChild(el('span', 'film-badge', '⏱ ' + info.duration));
    var year = String(info.releasedate || info.release_date || '').slice(0, 4);
    if (/^\d{4}$/.test(year)) badges.appendChild(el('span', 'film-badge', year));
    if (info.genre) badges.appendChild(el('span', 'film-badge', info.genre));
    if (badges.children.length) col.appendChild(badges);

    var plot = info.plot || info.description;
    col.appendChild(el('p', 'film-plot', plot || 'Aucun descriptif fourni par le fournisseur pour ce contenu.'));

    var hasVersions = item.versions && item.versions.length > 1;
    var playBtn = el('button', 'primary', hasVersions ? '▶ Regarder (' + item.versions.length + ' sources)' : '▶ Regarder');
    playBtn.addEventListener('click', function () {
      if (hasVersions) { showVersionPicker(item, false); return; }
      Player.open(item.url, item.name);
    });
    col.appendChild(playBtn);

    wrap.appendChild(col);
    container.appendChild(wrap);
    focusSiLibre();
  }

  // Complète (sans jamais écraser) ce que le fournisseur IPTV a déjà donné :
  // affiche, descriptif, âge — les trois infos les plus souvent absentes
  // d'une playlist M3U ou d'un catalogue Xtream peu renseigné. Facultatif,
  // seulement si une clé TMDB est enregistrée (voir l'onglet Infos).
  function needsEnrichment(info) {
    return !(info.cover_big || info.movie_image) || !(info.plot || info.description) || !(info.age || info.mpaa_rating);
  }

  function applyTmdb(info, extra) {
    if (!extra) return info;
    var merged = Object.assign({}, info);
    if (!merged.cover_big && !merged.movie_image) merged.cover_big = extra.cover_big;
    if (!merged.plot && !merged.description) merged.plot = extra.plot;
    if (!merged.age && !merged.mpaa_rating) merged.age = extra.age;
    if (!merged.rating) merged.rating = extra.rating;
    if (!merged.duration) merged.duration = extra.duration;
    if (!merged.genre) merged.genre = extra.genre;
    if (!merged.releasedate && !merged.release_date) merged.releasedate = extra.releasedate;
    return merged;
  }

  function enrichIfNeeded(info, name) {
    if (!Tmdb.hasKey() || !needsEnrichment(info)) return Promise.resolve(info);
    return Tmdb.enrich(name).then(function (extra) { return applyTmdb(info, extra); });
  }

  function openFilmXtream(item) {
    var pl = state.playlist, cfg = xtreamCfg(pl);
    showFilmShell(function (det) {
      var loading = el('div', 'hint', 'Chargement…');
      det.appendChild(loading);
      Xtream.vodInfo(cfg, item.streamId).then(function (data) {
        return (data && data.info) || {};
      }).catch(function () {
        return {};
      }).then(function (info) {
        return enrichIfNeeded(info, item.name);
      }).then(function (info) {
        loading.remove();
        renderFilmDetails(det, item, info);
      });
    });
  }

  function openFilmSimple(item) {
    showFilmShell(function (det) {
      var loading = el('div', 'hint', 'Chargement…');
      det.appendChild(loading);
      // Ne préremplit pas le genre avec groupTitle avant l'enrichissement,
      // sinon ça bloquerait le genre TMDB (plus précis qu'une simple
      // catégorie de playlist) ; groupTitle ne sert qu'en dernier recours.
      enrichIfNeeded({}, item.name).then(function (info) {
        loading.remove();
        if (!info.genre) info = Object.assign({}, info, { genre: item.groupTitle || item.group });
        renderFilmDetails(det, item, info);
      });
    });
  }

  function openFilm(item) {
    goTab('films');
    if (item.streamId != null) openFilmXtream(item); else openFilmSimple(item);
  }

  // ---------- enregistrements (DVR, APK Android uniquement) ----------
  function formatDateTime(ms) {
    return new Date(ms).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  function formatBytes(n) {
    if (!n) return '';
    var units = ['o', 'Ko', 'Mo', 'Go'];
    var i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return n.toFixed(i ? 1 : 0) + ' ' + units[i];
  }

  function renderEnregistrements() {
    var dispo = Recorder.isAvailable();
    $id('enregNonDispo').style.display = dispo ? 'none' : '';
    $id('enregDispo').style.display = dispo ? '' : 'none';
    if (!dispo) return;

    Recorder.listScheduled().then(function (items) {
      var container = $id('listeProgrammes');
      container.innerHTML = '';
      if (!items.length) { container.appendChild(el('div', 'hint', 'Aucun enregistrement programmé.')); return; }
      items.sort(function (a, b) { return a.startAtMs - b.startAtMs; }).forEach(function (it) {
        var row = el('div', 'projet');
        var left = el('div'); left.style.flex = '1';
        left.appendChild(el('div', 'p-nom', it.title));
        left.appendChild(el('div', 'p-sub', formatDateTime(it.startAtMs) + ' → ' + formatDateTime(it.endAtMs)));
        row.appendChild(left);
        var del = el('button', null, '🗑️');
        del.title = 'Annuler';
        del.addEventListener('click', function () {
          Agenda.exclure(it, Date.now());
          Recorder.cancelScheduled(it.id).then(renderEnregistrements);
        });
        row.appendChild(del);
        container.appendChild(row);
      });
    });

    var suivies = Agenda.series(), boiteSeries = $id('listeSeries');
    $id('carteSeries').style.display = suivies.length ? '' : 'none';
    boiteSeries.innerHTML = '';
    suivies.forEach(function (s) {
      var row = el('div', 'projet'), left = el('div'); left.style.flex = '1';
      left.appendChild(el('div', 'p-nom', s.titre));
      left.appendChild(el('div', 'p-sub', s.name + ' · vers ' + ('0' + Math.floor(s.minute / 60)).slice(-2) + ':' + ('0' + s.minute % 60).slice(-2)));
      row.appendChild(left);
      var del = el('button', null, '🗑️');
      del.title = 'Ne plus suivre';
      del.addEventListener('click', function () { nePlusSuivre(s.url, s.titre).then(renderEnregistrements); });
      row.appendChild(del);
      boiteSeries.appendChild(row);
    });

    Recorder.listRecordings().then(function (items) {
      var container = $id('listeEnregistrements');
      container.innerHTML = '';
      if (!items.length) { container.appendChild(el('div', 'hint', 'Aucun enregistrement pour le moment.')); return; }
      items.sort(function (a, b) { return (b.startedAtMs || 0) - (a.startedAtMs || 0); }).forEach(function (it) {
        var row = el('div', 'projet');
        var left = el('div'); left.style.flex = '1';
        left.appendChild(el('div', 'p-nom', it.title));
        var statusLabel = it.status === 'recording' ? '⏺ en cours…'
          : it.status === 'error' ? '❌ échec' + (it.error ? ' — ' + it.error : '')
          : it.status === 'stopped' ? '⏹ arrêté'
          : '✅ terminé';
        var sub = formatDateTime(it.startedAtMs) + ' · ' + statusLabel + (it.sizeBytes ? ' · ' + formatBytes(it.sizeBytes) : '');
        left.appendChild(el('div', 'p-sub', sub));
        row.appendChild(left);
        if (it.status !== 'recording' && it.filePath) {
          var play = el('button', null, '▶️');
          play.title = 'Lire';
          play.addEventListener('click', function () { Player.open(Recorder.playableUrl(it.filePath), it.title); });
          row.appendChild(play);
        }
        var del = el('button', null, '🗑️');
        del.title = 'Supprimer';
        del.addEventListener('click', function () {
          askConfirm('Supprimer l’enregistrement « ' + it.title + ' » ?').then(function (ok) {
            if (!ok) return;
            Recorder.deleteRecording(it.id).then(renderEnregistrements);
          });
        });
        row.appendChild(del);
        container.appendChild(row);
      });
    });
  }

  // ---------- favoris ----------
  // Mode « Réordonner » : une ligne par favori avec ▲ ▼, utilisable à la
  // télécommande comme au doigt (pas de glisser-déposer).
  var ordreFavoris = false;
  function renderOrdreFavoris(container, favs) {
    favs.forEach(function (item, i) {
      var row = el('div', 'row ordre-favori');
      row.appendChild(el('span', 'ordre-nom', item.name));
      [['▲', -1, i === 0], ['▼', 1, i === favs.length - 1]].forEach(function (d) {
        var b = el('button', 'ghost', d[0]);
        b.style.flex = '0 0 auto';
        b.disabled = d[2];
        b.setAttribute('aria-label', d[1] < 0 ? 'Monter' : 'Descendre');
        b.addEventListener('click', function () {
          if (!Store.deplacerFavori(item.key, d[1])) return;
          renderFavoris();
          majAccueilTv();
          if (window.HaSync) HaSync.sync(true);
          // Le focus suit le favori déplacé (télécommande).
          var lignes = $id('listeFavoris').querySelectorAll('.ordre-favori');
          var cible = lignes[i + d[1]];
          var btn = cible && cible.querySelectorAll('button')[d[1] < 0 ? 0 : 1];
          if (btn && !btn.disabled) btn.focus(); else if (cible) cible.querySelector('button:not([disabled])').focus();
        });
        row.appendChild(b);
      });
      container.appendChild(row);
    });
  }

  function renderFavoris() {
    var container = $id('listeFavoris');
    var favs = Store.getFavoris().filter(function (item) { return !isHiddenChannel(item.name); });
    container.innerHTML = '';
    var btnOrdre = $id('btnOrdreFavoris');
    if (btnOrdre) {
      btnOrdre.style.display = favs.length > 1 ? '' : 'none';
      btnOrdre.textContent = ordreFavoris ? '✔ Terminé' : '↕ Réordonner';
    }
    if (!favs.length) { container.appendChild(el('div', 'hint', 'Aucun favori pour le moment — appui long sur une chaîne, un film ou un épisode (ou touche ☆).')); return; }
    if (ordreFavoris) { renderOrdreFavoris(container, favs); return; }
    favs.forEach(function (item) {
      var isFilm = item.kind === 'films' || item.kind === 'vod';
      container.appendChild(card(item, isFilm ? { onOpen: openFilm } : { epgBadge: epgBadge }));
    });
  }

  // ---------- accueil ----------
  // Accueil : jusqu'ici un sélecteur de playlist, trois boutons qui doublaient
  // la barre d'onglets, et un simple compteur de favoris même pas cliquable —
  // donc un écran par lequel on ne faisait que passer. Il montre maintenant ce
  // qu'on vient y chercher : ce qu'on a commencé, ce qu'on a mis de côté, et
  // ce qui passe en ce moment. Aucune donnée nouvelle n'est téléchargée pour
  // ça : reprise de lecture, favoris et EPG sont déjà là.
  function sectionAccueil(container, titre, actionLabel, onAction) {
    var tete = el('div', 'accueil-tete');
    tete.appendChild(el('div', 'cat-title', titre));
    if (actionLabel) {
      var a = el('button', 'lien-action', actionLabel);
      a.addEventListener('click', onAction);
      tete.appendChild(a);
    }
    container.appendChild(tete);
  }

  /* Redessine une liste sans faire perdre sa place à la télécommande : le
   * guide arrive après coup, et ajoute une rangée au-dessus du focus. */
  function majListe(id, dessiner) {
    var boite = $id(id), ae = document.activeElement;
    var dedans = ae && boite.contains(ae), cle = dedans && ae.dataset.cle;
    var rang = dedans ? Array.prototype.indexOf.call(ae.parentNode.children, ae) : -1, haut = window.scrollY;
    dessiner();
    if (!dedans) return;
    // Personne n'a encore touché la télécommande : départ en haut de page.
    if (!userActed) { scheduleStartFocus(); return; }
    var cible = cle ? Array.prototype.find.call(boite.querySelectorAll('[data-cle]'), function (c) { return c.dataset.cle === cle; })
      : boite.children[rang];
    if (!cible) { scheduleStartFocus(); return; }
    cible.focus({ preventScroll: true });
    window.scrollTo(0, haut);
    if (cible.scrollIntoView) cible.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function majAccueil() { majListe('accueil', renderAccueil); }

  // Le guide n'était chargé qu'en ouvrant Direct ou Guide : l'accueil restait
  // sans programmes. Un peu après l'affichage, pour ne pas ralentir le départ.
  function guidePourAccueil() {
    setTimeout(function () {
      var pl = state.playlist;
      if (!pl || state.epgMap || state.epgLoading || !isTabActive('accueil')) return;
      if (pl.type === 'm3u') ensureM3uLoaded().then(function () { kickEpg(); if (state.epgLoading) majAccueil(); }).catch(function () {});
      else { kickEpg(); if (state.epgLoading) majAccueil(); }
    }, 2500);
  }
  // Barres d'avancement et changements d'émission.
  setInterval(function () {
    if (!document.hidden && state.epgMap && isTabActive('accueil') && !(Player.isOpen && Player.isOpen()) &&
      $id('progModal').style.display === 'none') majAccueil();
  }, 60000);

  function renderAccueil() {
    guidePourAccueil();
    var container = $id('accueil');
    container.innerHTML = '';
    var playlists = Store.getPlaylists();
    if (!playlists.length) {
      var c = el('div', 'card');
      c.appendChild(el('h2', null, 'Bienvenue'));
      c.appendChild(el('p', 'hint', 'Ajoute une playlist M3U ou un compte Xtream Codes pour commencer.'));
      if (state.qrSaisie) {
        var qrBtn = el('button', 'primary btn-qr-saisie', '📱 Saisir depuis le téléphone (QR code)');
        qrBtn.style.marginBottom = '8px';
        c.appendChild(qrBtn);
      }
      var btn = el('button', state.qrSaisie ? 'ghost' : 'primary', '🗂️ Ajouter une playlist');
      btn.addEventListener('click', function () { goTab('reglages'); });
      c.appendChild(btn);
      container.appendChild(c);
      return;
    }

    // Téléphone : télécommande de la TV (Lecteur IPTV ouvert sur la TV).
    if (state.telecommande) {
      var tc = el('button', 'ghost btn-telecommande', '📲 Télécommande de la TV');
      tc.style.width = '100%';
      tc.style.marginBottom = '10px';
      container.appendChild(tc);
    }

    // Abonnement qui expire ou identifiants refusés (verifierAbonnement).
    if (state.abonnement) {
      var alerte = el('div', 'card warn');
      alerte.appendChild(el('p', null, (state.abonnement.niveau === 'erreur' ? '⛔ ' : '⚠️ ') + state.abonnement.texte));
      container.appendChild(alerte);
    }

    // Playlist active : un sélecteur seulement s'il y a un choix à faire.
    if (playlists.length > 1) {
      var card1 = el('div', 'card');
      card1.appendChild(el('h2', null, 'Playlist active'));
      var sel = document.createElement('select');
      sel.className = 'wide';
      playlists.forEach(function (p) {
        var o = document.createElement('option');
        o.value = p.id; o.textContent = p.nom + ' (' + (p.type === 'xtream' ? 'Xtream' : 'M3U') + ')';
        if (state.playlist && p.id === state.playlist.id) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener('change', function () { setActivePlaylist(sel.value); renderAccueil(); });
      card1.appendChild(sel);
      container.appendChild(card1);
    }

    var favs = Store.getFavoris().filter(function (f) { return !isHiddenChannel(f.name); });
    var recentes = state.playlist ? Store.getRecentes(state.playlist.id).filter(function (f) { return !isHiddenChannel(f.name); }) : [];

    // ---- En ce moment : l'émission en cours sur les dernières chaînes
    // regardées et les favorites. N'apparaît que si le guide est chargé ET
    // qu'il a quelque chose à dire ; majAccueil() la pose à son arrivée.
    if (state.epgMap) {
      var vues = {}, maintenant = [];
      favs.filter(function (f) { return f.kind === 'direct' || f.kind === 'live'; }).concat(recentes).forEach(function (f) {
        if (maintenant.length >= 6 || vues[f.url]) return;
        var info = nowNextFor(f);
        if (info && info.now) { vues[f.url] = true; maintenant.push({ fav: f, prog: info.now }); }
      });
      if (maintenant.length) {
        sectionAccueil(container, '🔴 En ce moment', 'Guide ›', function () { goTab('guide'); });
        var listeNow = el('div', 'now-liste');
        maintenant.forEach(function (m) {
          var l = ligneMaintenant(m.fav, m.prog);
          l.dataset.cle = 'now|' + m.fav.url;
          listeNow.appendChild(l);
        });
        container.appendChild(listeNow);
      }
    }

    // Sans guide, « En ce moment » et « Ce soir » manquent : dire pourquoi.
    else if (state.epgLoading || state.epgError) {
      container.appendChild(el('p', 'hint guide-etat', state.epgLoading
        ? '⏳ Guide TV en cours de chargement… « En ce moment » et « Ce soir » s’afficheront ensuite.'
        : '⚠️ ' + state.epgError + (state.epgProchain ? '. Nouvel essai à ' + heure(state.epgProchain) + '.' : '')));
    }

    // ---- Dernières chaînes regardées.
    if (recentes.length) {
      sectionAccueil(container, '🕘 Dernières chaînes');
      var grilleRec = el('div', 'rangee-h');
      recentes.slice(0, 8).forEach(function (d) {
        var cr = card({ key: 'recente:' + d.url, kind: 'direct', name: d.name, url: d.url, logo: d.logo, epgKey: d.epgKey }, { epgBadge: epgBadge, sansFavori: true });
        cr.dataset.cle = 'rec|' + d.url;
        grilleRec.appendChild(cr);
      });
      container.appendChild(grilleRec);
    }

    // ---- Ce soir : l'émission de la soirée sur les favorites, puis sur les
    // dernières chaînes. Chaque ligne s'efface quand l'émission commence.
    if (state.epgMap) {
      var vuesSoir = {}, soiree = [];
      favs.filter(function (f) { return f.kind === 'direct' || f.kind === 'live'; }).concat(recentes).forEach(function (f) {
        if (soiree.length >= 6 || vuesSoir[f.url]) return;
        var p = Agenda.ceSoir(Epg.progsFor(state.epgMap, cleEpg(f), f.name), Date.now());
        if (p) { vuesSoir[f.url] = true; soiree.push({ chaine: { url: f.url, name: f.name, logo: f.logo, epgKey: cleEpg(f) }, prog: p }); }
      });
      if (soiree.length) {
        sectionAccueil(container, '🌙 Ce soir');
        var listeSoir = el('div', 'now-liste');
        soiree.forEach(function (s) {
          var l = ligneEmission(s.chaine, s.prog, heure(s.prog.start) + ' · ' + s.chaine.name, function () { openProgActions(s.chaine, s.prog); });
          l.dataset.cle = 'soir|' + s.chaine.url;
          listeSoir.appendChild(l);
        });
        container.appendChild(listeSoir);
      }
    }

    // ---- Reprendre : films et épisodes laissés en cours de route. La
    // position était déjà mémorisée (Store.setProgress depuis le lecteur),
    // mais elle ne se voyait que sous forme de barre sur une vignette, à
    // condition de retrouver le film soi-même dans le catalogue.
    var enCours = Store.getEnCours(12);
    if (enCours.length) {
      sectionAccueil(container, '▶️ Reprendre');
      var grilleReprise = el('div', 'rangee-h');
      enCours.forEach(function (e) {
        grilleReprise.appendChild(carteReprise(e));
      });
      container.appendChild(grilleReprise);
    }

    // ---- Favoris : de vraies cartes, ouvrables d'un geste.
    sectionAccueil(container, '⭐ Favoris', favs.length > 8 ? 'Tout voir ›' : null, function () { goTab('maliste'); });
    if (!favs.length) {
      container.appendChild(el('div', 'hint', 'Aucun favori — touche ☆ sur une carte, ou appui long à la télécommande.'));
    } else {
      var grilleFav = el('div', 'rangee-h');
      favs.slice(0, 8).forEach(function (f) {
        var isFilm = f.kind === 'films' || f.kind === 'vod';
        var cf = card(f, isFilm ? { onOpen: openFilm } : { epgBadge: epgBadge });
        cf.dataset.cle = 'fav|' + f.key;
        grilleFav.appendChild(cf);
      });
      container.appendChild(grilleFav);
    }
  }

  // Carte « Reprendre » : vignette sobre (le catalogue n'est pas rechargé pour
  // retrouver l'affiche), titre mémorisé au moment de la lecture, et le temps
  // qu'il reste — l'information qu'on cherche vraiment avant de reprendre.
  function carteReprise(e) {
    var restant = Math.max(0, Math.round((e.duration - e.position) / 60));
    var ratio = Math.min(1, Math.max(0, e.position / e.duration));
    var c = el('div', 'carte carte-reprise');
    var thumb = el('div', 'carte-thumb vide');
    thumb.textContent = '▶️';
    var bar = el('div', 'carte-progress');
    var fill = el('div', 'carte-progress-fill');
    fill.style.width = Math.round(ratio * 100) + '%';
    bar.appendChild(fill);
    thumb.appendChild(bar);
    c.appendChild(thumb);
    var corps = el('div', 'carte-corps');
    corps.appendChild(el('div', 'carte-nom', e.title || 'Reprise'));
    corps.appendChild(el('div', 'carte-groupe', restant + ' min restantes'));
    c.appendChild(corps);
    c.addEventListener('click', function () { Player.open(e.url, e.title || '', { live: false }); });
    // Oublier une reprise qui ne sert plus, sans devoir finir le film.
    setLongPress(c, function () {
      askConfirm('Retirer « ' + (e.title || 'cette lecture') + ' » de la reprise ?').then(function (ok) {
        if (!ok) return;
        Store.clearProgress(e.url);
        renderAccueil();
      });
    });
    return makeFocusable(c);
  }

  function ligneMaintenant(fav, prog) {
    return ligneEmission(fav, prog, fav.name, function () {
      Player.open(fav.url, fav.name, { live: true, epgKey: fav.epgKey, logo: fav.logo });
    });
  }
  function ligneEmission(fav, prog, entete, onOpen) {
    var ligne = el('div', 'now-ligne');
    if (fav.logo) {
      var img = document.createElement('img');
      img.loading = 'lazy'; img.src = fav.logo; img.alt = '';
      img.onerror = function () { img.remove(); };
      ligne.appendChild(img);
    }
    var txt = el('div', 'now-txt');
    txt.appendChild(el('div', 'now-chaine', entete));
    txt.appendChild(el('div', 'now-prog', prog.titre));
    ligne.appendChild(txt);
    // Reste de l'émission, en barre : dit d'un coup d'oeil s'il est encore
    // temps de s'y mettre.
    if (prog.start != null && prog.stop > prog.start && prog.start <= Date.now()) {
      var avance = (Date.now() - prog.start) / (prog.stop - prog.start);
      var b = el('div', 'now-bar');
      var f = el('div', 'now-bar-fill');
      f.style.width = Math.round(Math.min(1, Math.max(0, avance)) * 100) + '%';
      b.appendChild(f);
      txt.appendChild(b);
    }
    ligne.addEventListener('click', onOpen);
    return makeFocusable(ligne);
  }

  // ---------- playlists : liste + formulaire ----------
  // id de la playlist en cours de modification (null = formulaire en mode
  // « ajout ») : le même formulaire sert aux deux, seul le bouton principal
  // change de libellé et d'action (Store.updatePlaylist au lieu
  // d'addPlaylist).
  var editingPlaylistId = null;

  function renderPlaylists() {
    var container = $id('playlists');
    var playlists = Store.getPlaylists();
    container.innerHTML = '';
    if (!playlists.length) { container.appendChild(el('div', 'hint', 'Aucune playlist enregistrée.')); return; }
    var activeId = Store.getActivePlaylistId();
    playlists.forEach(function (p) {
      var row = el('div', 'projet');
      var nom = el('div', 'p-nom', p.nom + (p.id === activeId ? ' ✓' : ''));
      var sub = el('div', 'p-sub', p.type === 'xtream' ? 'Xtream · ' + p.serveur : 'M3U' + (p.m3uUpload ? ' (fichier importé)' : ''));
      var left = el('div'); left.style.flex = '1'; left.appendChild(nom); left.appendChild(sub);
      row.appendChild(left);
      if (p.id !== activeId) {
        var use = el('button', null, '▶️');
        use.title = 'Utiliser cette playlist';
        use.addEventListener('click', function () { setActivePlaylist(p.id); renderPlaylists(); toast('Playlist active : ' + p.nom); });
        row.appendChild(use);
      } else {
        var refresh = el('button', null, '🔄');
        refresh.title = 'Actualiser (recharger les chaînes/films/séries depuis le fournisseur)';
        refresh.addEventListener('click', function () { refreshActivePlaylist(); });
        row.appendChild(refresh);
      }
      var edit = el('button', null, '✏️');
      edit.title = 'Modifier';
      edit.addEventListener('click', function () { startEditPlaylist(p); });
      row.appendChild(edit);
      var del = el('button', null, '🗑️');
      del.title = 'Supprimer';
      del.addEventListener('click', function () {
        askConfirm('Supprimer la playlist « ' + p.nom + ' » ?').then(function (ok) {
          if (!ok) return;
          if (editingPlaylistId === p.id) stopEditPlaylist();
          Store.removePlaylist(p.id);
          if (Store.getActivePlaylistId()) setActivePlaylist(Store.getActivePlaylistId()); else { state.playlist = null; updateHeader(); }
          renderPlaylists();
        });
      });
      row.appendChild(del);
      container.appendChild(row);
    });
  }

  // Pré-remplit le formulaire « Ajouter une playlist » avec les valeurs
  // existantes et bascule son bouton principal en mode modification —
  // évite d'avoir à supprimer puis recréer une playlist pour juste changer
  // un identifiant ou une URL.
  function startEditPlaylist(p) {
    editingPlaylistId = p.id;
    $id('pl_nom').value = p.nom || '';
    $id('pl_type').value = p.type;
    $id('pl_type').dispatchEvent(new Event('change'));
    if (p.type === 'xtream') {
      $id('pl_serveur').value = p.serveur || '';
      $id('pl_user').value = p.utilisateur || '';
      $id('pl_pass').value = p.motDePasse || '';
    } else {
      $id('pl_m3uUrl').value = p.m3uUrl || '';
      $id('pl_epgUrl').value = p.epgUrl || '';
    }
    $id('pl_m3uFile').value = '';
    $id('pl_secours').value = (p.secours || []).join(' ');
    $id('testResult').textContent = p.m3uUpload
      ? 'Fichier déjà importé conservé — laisse ce champ vide, ou importe un nouveau fichier pour le remplacer.'
      : '';
    $id('formPlaylistTitre').textContent = 'Modifier la playlist';
    $id('btnAjouterPlaylist').textContent = '💾 Enregistrer les modifications';
    $id('btnAnnulerEdition').style.display = '';
    // Déjà dans les Réglages (cas du bouton ✏️) : surtout ne pas repasser par
    // goTab, qui re-rend la liste des playlists. Le ✏️ qui avait le focus
    // disparaissait du DOM, le placement automatique renvoyait le focus sur
    // la première catégorie, hors écran — et à la télécommande, la flèche
    // suivante repartait tout en haut au lieu d'entrer dans le formulaire.
    if (!$id('tab-reglages').classList.contains('active')) goTab('reglages');
    focusToken++;   // annule un placement automatique encore en attente
    var champ = $id('pl_nom');
    // Sans clavier virtuel : il recouvrirait le formulaire et capterait les
    // flèches de la télécommande. OK (ou un toucher) l'ouvre.
    if (window.DpadNav) DpadNav.focusSansClavier(champ); else champ.focus({ preventScroll: true });
    champ.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  function afficherJournal() {
    var pre = $id('journalReseau');
    if (!pre || !window.Net || !Net.journal) return;
    var lignes = Net.journal().map(function (e) { return '+' + Math.round(e.t / 1000) + ' s  ' + e.texte; });
    pre.textContent = lignes.length ? lignes.join('\n') : 'Rien pour l’instant.';
  }
  $id('detJournal').addEventListener('toggle', function () { if (this.open) afficherJournal(); });

  function stopEditPlaylist() {
    editingPlaylistId = null;
    $id('formPlaylistTitre').textContent = 'Ajouter une playlist';
    $id('btnAjouterPlaylist').textContent = '➕ Ajouter';
    $id('btnAnnulerEdition').style.display = 'none';
  }

  function reinitialiserFormulairePlaylist() {
    $id('pl_nom').value = ''; $id('pl_serveur').value = ''; $id('pl_user').value = ''; $id('pl_pass').value = '';
    $id('pl_m3uUrl').value = ''; $id('pl_m3uFile').value = ''; $id('pl_epgUrl').value = ''; $id('testResult').textContent = '';
    $id('pl_secours').value = '';
  }

  $id('btnAnnulerEdition').addEventListener('click', function () {
    reinitialiserFormulairePlaylist();
    stopEditPlaylist();
  });

  $id('pl_type').addEventListener('change', function () {
    var isM3u = $id('pl_type').value === 'm3u';
    $id('formM3u').style.display = isM3u ? '' : 'none';
    $id('formXtream').style.display = isM3u ? 'none' : '';
  });

  function buildPlaylistDraft() {
    var type = $id('pl_type').value;
    var nom = $id('pl_nom').value.trim() || (type === 'xtream' ? 'Compte Xtream' : 'Playlist M3U');
    if (type === 'xtream') {
      var serveur = $id('pl_serveur').value.trim();
      var user = $id('pl_user').value.trim();
      var pass = $id('pl_pass').value.trim();
      if (!serveur || !user || !pass) return { error: 'Renseigne le serveur, l’utilisateur et le mot de passe.' };
      return { draft: { nom: nom, type: 'xtream', serveur: serveur, utilisateur: user, motDePasse: pass,
        secours: Serveurs.lireListe($id('pl_secours').value), serveurOk: null } };
    }
    var url = $id('pl_m3uUrl').value.trim();
    var file = $id('pl_m3uFile').files[0];
    var epgUrl = $id('pl_epgUrl').value.trim() || null;
    // En modification d'une playlist déjà importée par fichier, laisser le
    // champ URL et le champ fichier vides doit conserver le fichier
    // existant (Store.rawGet n'est pas touché) plutôt qu'exiger de le
    // réimporter juste pour changer le nom ou l'URL EPG.
    var existante = editingPlaylistId && Store.getPlaylists().find(function (p) { return p.id === editingPlaylistId; });
    var conserveFichier = !url && !file && existante && existante.type === 'm3u' && existante.m3uUpload;
    if (!url && !file && !conserveFichier) return { error: 'Indique une URL de playlist ou importe un fichier.' };
    var draft = { nom: nom, type: 'm3u', epgUrl: epgUrl, _file: file,
      secours: Serveurs.lireListe($id('pl_secours').value), serveurOk: null };
    if (conserveFichier) { draft.m3uUrl = null; draft.m3uUpload = true; }
    else { draft.m3uUrl = url || null; draft.m3uUpload = false; }
    return { draft: draft };
  }

  $id('btnTester').addEventListener('click', function () {
    var res = buildPlaylistDraft();
    var out = $id('testResult');
    if (res.error) { out.textContent = res.error; return; }
    out.textContent = 'Test en cours…';
    if (res.draft.type === 'xtream') {
      Xtream.auth(xtreamCfg({ serveur: res.draft.serveur, utilisateur: res.draft.utilisateur, motDePasse: res.draft.motDePasse }))
        .then(function (r) {
          var ok = r && r.user_info && String(r.user_info.auth) === '1';
          out.textContent = ok ? '✅ Connexion réussie' + (r.user_info.exp_date ? ' — abonnement jusqu’au ' + new Date(r.user_info.exp_date * 1000).toLocaleDateString() : '') : '❌ Identifiants refusés par le serveur.';
        }).catch(function (err) { out.textContent = '❌ Connexion impossible : ' + err.message; });
    } else if (res.draft._file) {
      res.draft._file.text().then(function (text) {
        var parsed = M3U.parse(text);
        out.textContent = '✅ Fichier lu — ' + parsed.items.length + ' entrée(s) trouvée(s).';
      }).catch(function (err) { out.textContent = '❌ Fichier illisible : ' + err.message; });
    } else if (res.draft.m3uUpload) {
      out.textContent = 'ℹ️ Fichier déjà importé conservé — rien à tester sans un nouveau fichier.';
    } else {
      Net.fetchText(res.draft.m3uUrl)
        .then(function (text) { var parsed = M3U.parse(text); out.textContent = '✅ Playlist lue — ' + parsed.items.length + ' entrée(s) trouvée(s).'; })
        .catch(function (err) { out.textContent = '❌ Impossible de charger la playlist : ' + err.message; });
    }
  });

  $id('btnAjouterPlaylist').addEventListener('click', function () {
    var res = buildPlaylistDraft();
    if (res.error) { toast(res.error); return; }
    var draft = res.draft;
    var file = draft._file; delete draft._file;
    var idEnEdition = editingPlaylistId;
    var saved = idEnEdition ? Store.updatePlaylist(idEnEdition, draft) : Store.addPlaylist(draft);
    var finish = function () {
      reinitialiserFormulairePlaylist();
      stopEditPlaylist();
      if (idEnEdition) {
        // Le serveur/l'URL a pu changer : invalider le cache M3U (idb) pour
        // forcer un rechargement depuis la nouvelle source au prochain
        // affichage, et resynchroniser l'état en mémoire si c'est la
        // playlist actuellement active.
        if (saved.type === 'm3u') Store.cacheSet(saved.id, null);
        else Xtream.oublier(xtreamCfg(saved));
        if (state.playlist && state.playlist.id === saved.id) setActivePlaylist(saved.id);
      } else {
        setActivePlaylist(saved.id);
      }
      renderPlaylists();
      toast('Playlist « ' + saved.nom + ' » ' + (idEnEdition ? 'modifiée' : 'ajoutée'));
      goTab('accueil');
    };
    if (file) {
      file.text().then(function (text) {
        Store.rawSet(saved.id, text);
        Store.updatePlaylist(saved.id, { m3uUpload: true });
        saved.m3uUpload = true;
        finish();
      }).catch(function (err) { toast('Fichier illisible : ' + err.message); });
    } else finish();
  });

  // ---------- Import de configuration par intent externe (ADB TV Pilot) ----------
  // Ajoute un compte Xtream ou une playlist M3U sans passer par le clavier
  // tactile (pénible à la télécommande sur TV/boîtier) : un outil externe
  // lance "adb shell am start -a android.intent.action.VIEW -d
  // 'lecteuriptv://config?type=xtream&server=...&user=...&pass=...'" (voir
  // ci/patch_config_intent.py pour l'intent-filter), reçu ici via le plugin
  // Capacitor App. Rien ne transite par le réseau, l'intent est local.
  if (window.Capacitor && Capacitor.isNativePlatform && Capacitor.isNativePlatform() && Capacitor.Plugins && Capacitor.Plugins.App) {
    // Chaîne choisie dans la rangée « Lecteur IPTV » de l'accueil Android
    // TV (lecteuriptv://play?url=…), au lancement comme appli déjà ouverte.
    var lancerLien = function (lien) {
      if (lien && String(lien).indexOf('lecteuriptv://chaine') === 0) {
        var qc = new URLSearchParams(String(lien).split('?')[1] || '');
        setTimeout(function () { ouvrirChaineParNom(qc.get('nom') || '', qc.get('q') || '', qc.get('id') || ''); }, 600);
        return true;
      }
      if (lien && String(lien).indexOf('lecteuriptv://enregistrer') === 0) {
        var qe = new URLSearchParams(String(lien).split('?')[1] || '');
        setTimeout(function () {
          enregistrerChaineParNom(qe.get('nom') || '', qe.get('id') || '', qe.get('debut'), qe.get('fin'), qe.get('titre') || '');
        }, 600);
        return true;
      }
      if (!lien || String(lien).indexOf('lecteuriptv://play') !== 0) return false;
      var q = new URLSearchParams(String(lien).split('?')[1] || '');
      var u = q.get('url');
      if (!u) return true;
      setTimeout(function () {
        Player.open(u, q.get('title') || '', { live: true, epgKey: q.get('epgKey') || null, logo: q.get('logo') || null });
      }, 600);
      return true;
    };
    if (Capacitor.Plugins.App.getLaunchUrl) {
      Capacitor.Plugins.App.getLaunchUrl().then(function (r) { if (r && r.url) lancerLien(r.url); }).catch(function () {});
    }
    Capacitor.Plugins.App.addListener('appUrlOpen', function (data) {
      try {
        if (lancerLien(data && data.url)) return;
        var url = new URL(data.url);
        if (url.protocol !== 'lecteuriptv:') return;
        var p = url.searchParams;
        var type = p.get('type');
        var draft;
        if (type === 'xtream') {
          var serveur = (p.get('server') || '').trim();
          var user = (p.get('user') || '').trim();
          var pass = (p.get('pass') || '').trim();
          if (!serveur || !user || !pass) { toast('Configuration reçue incomplète (Xtream).'); return; }
          draft = { nom: p.get('name') || 'Compte Xtream', type: 'xtream', serveur: serveur, utilisateur: user, motDePasse: pass };
        } else if (type === 'm3u') {
          var m3uUrl = (p.get('url') || '').trim();
          if (!m3uUrl) { toast('Configuration reçue incomplète (M3U).'); return; }
          draft = { nom: p.get('name') || 'Playlist M3U', type: 'm3u', m3uUrl: m3uUrl, epgUrl: p.get('epg') || null };
        } else {
          return;
        }
        /* Même compte, nouvelle adresse : on MET À JOUR, on ne duplique pas.
         *
         * Un fournisseur qui change d'IP est le cas courant (c'est arrivé le
         * 2026-09-26), et l'ancienne version ajoutait alors une deuxième
         * playlist portant les mêmes identifiants : deux entrées, dont une
         * morte, et les favoris attachés à la mauvaise. Un compte Xtream est
         * identifié par son UTILISATEUR, pas par son serveur ; une playlist
         * M3U, par son URL. */
        var existante = Store.getPlaylists().filter(function (p) {
          if (p.type !== draft.type) return false;
          return draft.type === 'xtream' ? p.utilisateur === draft.utilisateur : p.m3uUrl === draft.m3uUrl;
        })[0];

        var saved, verbe;
        if (existante) {
          saved = Store.updatePlaylist(existante.id, draft);
          verbe = 'mise à jour';
          // Le cache des chaînes appartenait à l'ancienne adresse.
          Store.cacheClear(existante.id);
        } else {
          saved = Store.addPlaylist(draft);
          verbe = 'ajoutée';
        }

        /* Un même compte ne doit rester qu'UNE fois.
         *
         * Des doublons ont pu s'accumuler avant que ce lien sache mettre à
         * jour (deux envois, ou un changement d'adresse) : on les retire ici,
         * ce qui évite d'aller les supprimer un par un à la télécommande. Le
         * doublon retiré est forcément le même compte — même utilisateur pour
         * un Xtream, même URL pour un M3U. */
        var enTrop = Store.getPlaylists().filter(function (p) {
          if (p.id === saved.id || p.type !== saved.type) return false;
          return saved.type === 'xtream'
            ? p.utilisateur === saved.utilisateur
            : p.m3uUrl === saved.m3uUrl;
        });
        enTrop.forEach(function (p) { Store.cacheClear(p.id); Store.removePlaylist(p.id); });
        if (enTrop.length) verbe += ' (' + enTrop.length + ' doublon' + (enTrop.length > 1 ? 's' : '') + ' retiré' + (enTrop.length > 1 ? 's' : '') + ')';
        setActivePlaylist(saved.id);
        renderPlaylists();
        toast('Configuration reçue : « ' + saved.nom + ' » ' + verbe);
        goTab('accueil');
      } catch (e) { console.error('appUrlOpen config', e); }
    });
  }


  // ---------- réglage TMDB (fiches films) ----------
  $id('tmdbKeyInput').value = Store.getTmdbKey() || '';
  $id('btnSaveTmdb').addEventListener('click', function () {
    var v = $id('tmdbKeyInput').value.trim();
    Store.setTmdbKey(v);
    $id('tmdbStatus').textContent = v ? 'Clé enregistrée — les fiches films incomplètes seront complétées via TMDB.' : 'Clé supprimée — enrichissement TMDB désactivé.';
  });

  // ---------- réglage code PIN (bouquet adulte) ----------
  // Le champ n'est jamais prérempli avec le code existant (on ne le
  // réaffiche pas en clair) ; laisser vide et valider retire le code.
  $id('pinSettingStatus').textContent = Store.getParentalPin() ? 'Un code PIN est actuellement défini.' : 'Aucun code PIN défini — rien n’est masqué.';
  $id('btnSavePin').addEventListener('click', function () {
    var v = $id('pinSettingInput').value.trim();
    Store.setParentalPin(v);
    $id('pinSettingInput').value = '';
    state.unlockedAdult = {};
    $id('pinSettingStatus').textContent = v ? 'Code PIN enregistré.' : 'Code PIN retiré — rien n’est masqué.';
  });

  // ---------- démarrage ----------
  // Purge ponctuelle des favoris déjà enregistrés vers une chaîne masquée
  // (ex. "Welcome Ultimate...") : le masquage (isHiddenChannel) n'est
  // appliqué qu'à l'affichage des listes, pas aux favoris déjà mis en
  // mémoire avant l'ajout de ce filtre — sans ce nettoyage, l'étoile ☆
  // resterait cochée pour une chaîne qu'on ne peut plus jamais rouvrir
  // depuis Direct/Bouquets/Recherche pour la déselectionner soi-même.
  function pruneHiddenFavoris() {
    Store.getFavoris().forEach(function (f) { if (isHiddenChannel(f.name)) Store.toggleFavori(f); });
  }

  // ---------- écran d'accueil animé ----------
  // Bandeau plein écran science-fiction (grille en perspective, anneaux,
  // balayage) le temps que la playlist se charge en tâche de fond. Passable
  // d'une touche ou d'un appui : sur la télé, personne ne veut revoir la
  // même animation vingt fois. Le focus de démarrage est (re)posé à la fin,
  // car le geste qui abrège l'animation annule les tentatives en cours.
  function startSplash() {
    var sp = $id('splash');
    if (!sp) return;
    var fini = false;
    function finir() {
      if (fini) return;
      fini = true;
      sp.classList.add('done');
      scheduleStartFocus();
    }
    ['keydown', 'pointerdown'].forEach(function (evt) {
      document.addEventListener(evt, finir, true);
    });
    var reduit = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    setTimeout(finir, reduit ? 900 : 2600);
  }

  // Choix du lecteur (Réglages) : n'a de sens que dans l'APK, le lecteur natif
  // n'existant pas en PWA — la carte reste donc masquée sur le web.
  function setupGuideFiltre() {
    var box = $id('optGuideEpg');
    box.checked = Store.getGuideAvecProgramme();
    box.addEventListener('change', function () {
      Store.setGuideAvecProgramme(box.checked);
      renderGuide(true);
    });
  }

  // Réglages : bouquets masqués et verrouillés de la playlist active, avec de
  // quoi annuler (appui long sur un bouquet pour en ajouter).
  function renderGroupesPerso() {
    var box = $id('groupesPerso');
    if (!box) return;
    box.innerHTML = '';
    var pl = state.playlist;
    var perso = groupesPerso();
    var lignes = [];
    Object.keys(perso.masques).forEach(function (k) { lignes.push({ sorte: 'masques', label: perso.masques[k], ico: '🙈', action: 'Réafficher' }); });
    Object.keys(perso.verrouilles).forEach(function (k) { lignes.push({ sorte: 'verrouilles', label: perso.verrouilles[k], ico: '🔒', action: 'Déverrouiller' }); });
    if (!pl || !lignes.length) {
      box.appendChild(el('p', 'hint', 'Aucun bouquet masqué ou verrouillé. Dans Direct → Bouquets, un appui long sur un bouquet permet de le masquer ou de le protéger par code PIN.'));
      return;
    }
    lignes.forEach(function (l) {
      var row = el('div', 'row');
      row.appendChild(el('span', null, l.ico + ' ' + l.label));
      var b = el('button', 'ghost', l.action);
      b.style.flex = '0 0 auto';
      b.addEventListener('click', function () {
        Store.setGroupe(pl.id, l.sorte, l.label, false);
        delete state.unlockedAdult[l.label.trim().toLowerCase()];
        renderGroupesPerso();
        toast('« ' + l.label + ' » : ' + l.action.toLowerCase());
      });
      row.appendChild(b);
      box.appendChild(row);
    });
  }

  // Chaîne demandée depuis Flux RSS (badge « 📺 Canal+ Sport ▶ » de l'agenda
  // TV) : lecteuriptv://chaine?nom=…&id=<identifiants EPG>&q=<émission>.
  // On la cherche parmi les chaînes en direct de la playlist active
  // (Catalogue.trouverChaine : par identifiant EPG d'abord, puis par nom)
  // et on lance directement la meilleure source, les autres
  // restant disponibles en secours. Introuvable : la recherche de l'accueil
  // est préremplie avec le nom, pour choisir à la main.
  function ouvrirChaineParNom(nom, titre, ids) {
    nom = String(nom || '').trim();
    if (!nom) return;
    if (!state.playlist) { toast('Aucune playlist active : impossible de trouver « ' + nom + ' ».'); return; }
    toast('Recherche de « ' + nom + ' »…');
    directChannels().then(function (items) {
      var sources = Catalogue.trouverChaine(items, nom, ids);
      if (!sources.length) {
        toast('« ' + nom + ' » introuvable dans la playlist.');
        goTab('accueil');
        var input = $id('rechUniverselle');
        if (input) { input.value = nom.split(/\s*\/\s*/)[0]; renderUniversalSearch(); }
        return;
      }
      var c = sources[0];
      var logo = sources.map(function (v) { return v.logo; }).filter(Boolean)[0] || null;
      Player.open(c.url, c.name, { live: true, epgKey: c.epgKey || null, logo: logo, versions: sources.length > 1 ? sources : null });
      if (titre) toast(c.name + ' — ' + titre);
    }).catch(function (err) { toast('Chaîne introuvable : ' + (err && err.message || err)); });
  }

  // Enregistrement demandé de l'extérieur (Home Assistant, bouton ⏺ d'un match
  // de l'agenda rugby) : lecteuriptv://enregistrer?nom=<chaîne>&id=<EPG>
  // &debut=<ms epoch ou ISO>&fin=<idem>&titre=<affiche>. Même recherche de
  // chaîne que ouvrirChaineParNom ; déjà commencé (ou début absent) :
  // enregistrement immédiat jusqu'à la fin, sinon programmation (service
  // natif, l'appli peut être fermée). Sans fin : 2 h 15 après le début.
  function enregistrerChaineParNom(nom, ids, debut, fin, titre) {
    nom = String(nom || '').trim();
    if (!nom) return;
    if (!Recorder.isAvailable()) { toast('Enregistrement disponible uniquement sur l’APK Android.'); return; }
    if (!state.playlist) { toast('Aucune playlist active : impossible de trouver « ' + nom + ' ».'); return; }
    var date = function (v) {
      if (v == null || v === '') return NaN;
      return /^\d+$/.test(String(v)) ? Number(v) : Date.parse(v);
    };
    var maintenant = Date.now();
    var t0 = date(debut);
    if (isNaN(t0)) t0 = maintenant;
    var t1 = date(fin);
    if (isNaN(t1) || t1 <= t0) t1 = t0 + 135 * 60 * 1000;
    if (t1 <= maintenant) { toast('« ' + (titre || nom) + ' » est déjà terminé.'); return; }
    directChannels().then(function (items) {
      var sources = Catalogue.trouverChaine(items, nom, ids);
      if (!sources.length) { toast('« ' + nom + ' » introuvable dans la playlist : rien d’enregistré.'); return; }
      var c = sources[0];
      var item = { url: c.url, name: titre ? titre + ' (' + c.name + ')' : c.name, key: c.key || '' };
      var p = t0 <= maintenant + 60 * 1000
        ? Recorder.startNow(item, t1 - maintenant).then(function () { toast('⏺ Enregistrement en cours — ' + item.name); })
        : Recorder.schedule(item, t0, t1).then(function () {
          var d = new Date(t0);
          toast('🕒 Programmé le ' + d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' }) +
            ' à ' + d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) + ' — ' + item.name);
        });
      return p.catch(function (err) { toast('Enregistrement impossible : ' + (err && err.message || err)); });
    }).catch(function (err) { toast('Chaîne introuvable : ' + (err && err.message || err)); });
  }

  // Accueil Android TV : les chaînes favorites en rangée « Lecteur IPTV »
  // (ci/patch_tv_link.py, majAccueilTv). Sans effet hors Android TV 8+.
  function majAccueilTv() {
    var P = window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.TvLink;
    if (!P || !P.majAccueilTv) return;
    var chaines = Store.getFavoris().filter(function (f) {
      return f.url && (f.kind === 'direct' || f.kind === 'live') && !isHiddenChannel(f.name);
    }).map(function (f) { return { name: f.name, url: f.url, logo: f.logo || '', epgKey: f.epgKey || '' }; });
    P.majAccueilTv({ chaines: chaines }).catch(function () {});
  }



  // Au démarrage : la dernière chaîne de la playlist active, si l'option est
  // cochée. Un court délai laisse l'accueil se dessiner (et l'utilisateur
  // reste libre de faire Retour pour y revenir).
  function rouvrirDerniereChaine() {
    if (!Store.getReprendreChaine() || !state.playlist || !window.Player) return;
    var d = Store.getDerniereChaine(state.playlist.id);
    if (!d) return;
    setTimeout(function () {
      if (Player.isOpen && Player.isOpen()) return;
      Player.open(d.url, d.name, { live: true, epgKey: d.epgKey || null, logo: d.logo || null });
    }, 800);
  }

  /* Abonnement Xtream (compte Xtream, ou playlist M3U « get.php » du même
   * panel) : date d'expiration lue sur le serveur à l'ouverture de la
   * playlist. Prévenu à moins de 7 jours, ou si les identifiants sont
   * refusés — avant que les chaînes cessent de marcher sans explication. */
  var JOURS_ALERTE = 7;
  function verifierAbonnement() {
    var pl = state.playlist;
    if (!pl || !window.Xtream) return;
    var cfg = pl.type === 'xtream' ? xtreamCfg(pl) : Xtream.cfgFromM3uUrl(pl.m3uUrl);
    if (!cfg) { state.abonnement = null; return; }
    var id = pl.id;
    Xtream.auth(cfg).then(function (r) {
      if (!state.playlist || state.playlist.id !== id || !r || !r.user_info) return;
      Rattrapage.reglerHorloge(r.server_info);
      var info = r.user_info, a = null;
      var exp = Number(info.exp_date) * 1000;
      if (String(info.auth) === '0') {
        a = { niveau: 'erreur', texte: 'Le fournisseur refuse les identifiants de « ' + pl.nom + ' » : abonnement expiré ou mot de passe changé ?' };
      } else if (exp) {
        var jours = Math.ceil((exp - Date.now()) / 86400000);
        var date = new Date(exp).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
        if (jours <= 0) a = { niveau: 'erreur', texte: 'L’abonnement « ' + pl.nom + ' » a expiré le ' + date + '.' };
        else if (jours <= JOURS_ALERTE) {
          a = { niveau: 'alerte', texte: 'L’abonnement « ' + pl.nom + ' » expire le ' + date +
            (jours === 1 ? ' (demain)' : ' (dans ' + jours + ' jours)') + '.' };
        }
        state.abonnementFin = exp;
      }
      state.abonnement = a;
      if (a && isTabActive('accueil')) renderAccueil();
    }).catch(function () { /* serveur muet ou navigateur bloqué : rien à signaler */ });
  }


  // ---------- Vérification manuelle des mises à jour ----------
  // La vérification automatique (www/update-check.js) tourne déjà à chaque
  // démarrage ; ce bouton sert surtout à revérifier sans redémarrer, et
  // rend visible le cas « déjà à jour », que la bannière ne dit jamais
  // puisqu'elle ne s'affiche pas dans ce cas. L'installation elle-même reste
  // celle de la bannière (téléchargement + installation lancés tout seuls
  // dès qu'elle s'affiche, via le plugin natif — voir www/apk-update.js).
  function setupCheckUpdate() {
    var btn = $id('btnCheckUpdate');
    var statut = $id('updateStatus');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var repo = window.UPDATE_REPO, courante = window.APP_VERSION;
      if (!repo || !courante) return;
      btn.disabled = true;
      var libelle = btn.textContent;
      btn.textContent = '⏳ Vérification…';
      statut.textContent = '';
      // Cache-buster : sans lui, un service worker ou un cache HTTP peut
      // resservir la réponse de la vérification précédente.
      Net.fetchJson('https://api.github.com/repos/' + repo + '/releases/latest?_=' + Date.now())
        .then(function (rel) {
          var tag = String((rel && rel.tag_name) || '').replace(/^v/, '');
          if (!tag) throw new Error('réponse inattendue');
          if (compareVersions(tag, courante) <= 0) {
            statut.textContent = '✅ Déjà à jour (v' + courante + ').';
            return;
          }
          var apk = (rel.assets || []).filter(function (a) { return /\.apk$/i.test(a.name || ''); })[0];
          statut.textContent = '🆕 Version v' + tag + ' disponible.';
          // Une version précédemment ignorée doit réapparaître : c'est
          // justement l'utilisateur qui redemande.
          try { localStorage.removeItem('updDismiss:' + repo); } catch (e) {}
          if (window.showUpdateBanner) window.showUpdateBanner(tag, apk ? apk.browser_download_url : rel.html_url);
          else statut.textContent += ' Relance l’app pour l’installer.';
        })
        .catch(function (err) {
          statut.textContent = '⚠️ Vérification impossible : ' + (err && err.message ? err.message : 'réseau');
        })
        .then(function () { btn.disabled = false; btn.textContent = libelle; });
    });
  }

  // "2.14" vs "2.9" : comparaison champ par champ, pas alphabétique.
  function compareVersions(a, b) {
    var xa = String(a).replace(/^v/, '').split('.');
    var xb = String(b).replace(/^v/, '').split('.');
    for (var i = 0; i < Math.max(xa.length, xb.length); i++) {
      var d = (parseInt(xa[i], 10) || 0) - (parseInt(xb[i], 10) || 0);
      if (d) return d;
    }
    return 0;
  }


  function init() {
    startSplash();
    setupCheckUpdate();
    setupModeTv();
    setupFiltreNuit();
    ['plusDirect', 'plusFilms', 'plusSeries', 'plusRadio'].forEach(autoCharger);
    if (window.HaSync) HaSync.start();
    $id('tabs').dataset.version = 'v' + (window.APP_VERSION || '');   // bas du menu TV
    $id('verChip').textContent = 'v' + (window.APP_VERSION || '');
    $id('verText').textContent = 'v' + (window.APP_VERSION || '');
    pruneHiddenFavoris();
    setupLecteurNatif();
    setupReprendreChaine();
    setupFondSonore();
    Options.setupFrequence();
    setTimeout(majAccueilTv, 3000);
    var bOrdre = $id('btnOrdreFavoris');
    if (bOrdre) bOrdre.addEventListener('click', function () { ordreFavoris = !ordreFavoris; renderFavoris(); });
    setupGuideFiltre();
    var activeId = Store.getActivePlaylistId();
    if (activeId) { setActivePlaylist(activeId); refreshOnOpen(); }
    renderAccueil();
    rouvrirDerniereChaine();
    // Démarrage : voir focusStart(). Le WebView peut placer le curseur
    // dans un champ de recherche après le premier rendu, parfois après le
    // chargement des listes — d'où plusieurs tentatives espacées plutôt
    // qu'une seule, abandonnées dès le premier geste de l'utilisateur.
    [0, 200, 600, 1200, 2000].forEach(function (d) {
      setTimeout(function () { if (!userActed) focusStart(); }, d);
    });
    // Le service worker (cache-first du shell applicatif) n'a de sens que
    // pour la PWA/le web (GitHub Pages), où il permet un fonctionnement
    // hors-ligne. Sur l'APK Android, les fichiers sont déjà à jour à chaque
    // installation (npx cap sync copie www/ dans l'APK au moment du build) —
    // un SW y est redondant et activement nuisible : une mise à jour Android
    // installée par-dessus l'existante conserve les données de l'appli (donc
    // tout SW déjà enregistré), qui continue alors de servir depuis SON
    // ancien cache pendant toute la session en cours, malgré des fichiers
    // fraîchement installés sur le disque — jusqu'à une réouverture
    // ultérieure de l'appli, où le nouveau SW (installé en tâche de fond
    // entre-temps) prend enfin le contrôle. D'où des correctifs qui
    // « n'apparaissent jamais » juste après une mise à jour, symptôme observé
    // sur plusieurs versions consécutives malgré un numéro de version déjà à
    // jour (lui bien lu directement du HTML, jamais mis en cache par le SW
    // au moment où celui-ci active son contrôle). Sur natif, on désenregistre
    // plutôt tout SW déjà présent (résidu d'une version antérieure, avant ce
    // correctif) et on vide son cache, pour repartir sur des fichiers
    // toujours lus directement depuis l'APK.
    var isNative = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
    if ('serviceWorker' in navigator) {
      if (isNative) {
        navigator.serviceWorker.getRegistrations().then(function (regs) {
          regs.forEach(function (r) { r.unregister(); });
        }).catch(function () {});
        if (window.caches && caches.keys) {
          caches.keys().then(function (keys) {
            keys.forEach(function (k) { caches.delete(k); });
          }).catch(function () {});
        }
      } else {
        navigator.serviceWorker.register('sw.js').catch(function () {});
      }
    }
  }
  // Rehydratation avant le premier rendu : si le WebView a perdu son
  // localStorage (voir store.js), les playlists sont relues depuis les
  // Preferences natives AVANT que l'interface conclue « aucune playlist » —
  // et surtout avant qu'une écriture ultérieure ne fige ce vide.
  // window.Store, pas global.Store : cette IIFE est `(function () { ... })()`,
  // sans paramètre `global` — s'y référer levait une ReferenceError ici même,
  // et init() n'était alors JAMAIS appelée (en-tête bloqué sur « Aucune
  // playlist », onglets vides, alors que les données étaient bien là).
  if (window.Store && Store.hydrate) Store.hydrate().then(init, init);
  else init();
})();
