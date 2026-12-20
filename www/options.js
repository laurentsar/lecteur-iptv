/* options.js — cases à cocher des Réglages qui ne touchent qu'au stockage
 * (Store) et à l'affichage : affichage TV, filtre lumière bleue, lecteur
 * natif, dernière chaîne au démarrage, son en arrière-plan. Sorties
 * d'app.js, qui les appelle au démarrage (init). */
(function (global) {
  'use strict';

  function $id(id) { return document.getElementById(id); }
  // window.AppToast est posé par app.js, chargé après : lu à l'appel.
  function toast(msg) { if (global.AppToast) global.AppToast(msg); }
  var Store = global.Store;

  // ---------- Affichage TV (grands caractères) ----------
  // Une interface pensée pour un téléphone tenu à 30 cm devient illisible sur
  // une télé regardée à trois mètres. Dans l'APK, le système dit si l'appareil
  // est une télé (TvLinkUI.whenTv) : le mode s'active alors tout seul, avec
  // l'interface Android TV (html.atv : menu à gauche, deux volets). Tablette
  // et casque VR sont reconnus par appareil() ; Réglages permet de forcer.
  // Affichage qui convient à l'appareil. Le casque passe avant la télé, et la
  // tablette se reconnaît à son petit côté : un téléphone ne fait jamais
  // 600 px de large, même couché. Un iPad se présente comme un Mac tactile.
  function appareil(nav, ecran, androidTv) {
    var ua = nav.userAgent || '';
    if (/\bQuest\b|Oculus|\bPico\b/i.test(ua)) return 'casque';
    if (androidTv || /Tizen|SMART-TV/i.test(ua)) return 'tv';
    var mobile = /Android|iPad/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1);
    return mobile && Math.min(ecran.width, ecran.height) >= 600 ? 'tablette' : 'telephone';
  }
  // Choix enregistré, ou celui que disait l'ancienne case « mode TV ».
  // Sur tablette ou casque, la case était un pis-aller : on passe en auto.
  function affichageChoisi(androidTv, detecte) {
    var a = Store.getAffichage();
    if (a) return a;
    if (!Store.modeTvChoisi() || detecte === 'tablette' || detecte === 'casque') return 'auto';
    return Store.getModeTv() ? 'tv' : androidTv ? 'telephone' : 'auto';
  }
  function setupModeTv() {
    var sel = $id('optAffichage');
    if (!sel) return;
    var noms = { telephone: 'téléphone', tablette: 'tablette', tv: 'TV', casque: 'casque VR' };
    var androidTv = false;
    function voletsTv() { var c = document.documentElement.classList; return c.contains('atv') || c.contains('casque'); }
    function appliquer() {
      var racine = document.documentElement, avant = voletsTv();
      var detecte = appareil(navigator, screen, androidTv), choix = affichageChoisi(androidTv, detecte);
      var mode = choix === 'auto' ? detecte : choix;
      sel.value = choix;
      $id('affichageDetecte').textContent = 'Appareil reconnu : ' + noms[detecte] + '.';
      // Casque : grands caractères comme sur une télé, l'image est à distance.
      document.body.classList.toggle('tv', mode === 'tv' || mode === 'casque');
      racine.classList.toggle('mode-tv', mode === 'tv');
      racine.classList.toggle('atv', mode === 'tv' && androidTv);
      racine.classList.toggle('lateral', mode === 'tablette' || mode === 'casque');
      racine.classList.toggle('casque', mode === 'casque');
      if (avant !== voletsTv()) global.dispatchEvent(new Event('interfacetv'));
    }
    appliquer();
    sel.addEventListener('change', function () {
      Store.setAffichage(sel.value);
      appliquer();
      toast(sel.value === 'auto' ? 'Affichage automatique' : 'Affichage ' + noms[sel.value]);
    });
    if (global.TvLinkUI && global.TvLinkUI.whenTv) global.TvLinkUI.whenTv(function () { androidTv = true; appliquer(); });
  }

  // Filtre lumière bleue : superposition ambre sur toute l'appli, pour le
  // confort visuel en soirée (l'appli est déjà entièrement en thème sombre —
  // il n'existe pas de mode clair à remplacer, voir body.filtre-nuit dans
  // styles.css). Réglage manuel comme le mode TV : aucun moyen fiable de
  // détecter l'heure du visionnage sans plus d'intrusion que ça n'en vaut
  // la peine pour un simple confort d'affichage.
  function setupFiltreNuit() {
    var box = $id('optFiltreNuit');
    if (!box) return;
    function appliquer(actif) { document.body.classList.toggle('filtre-nuit', !!actif); }
    box.checked = Store.getFiltreNuit();
    appliquer(box.checked);
    box.addEventListener('change', function () {
      Store.setFiltreNuit(box.checked);
      appliquer(box.checked);
      toast(box.checked ? '🌙 Filtre lumière bleue activé' : 'Filtre lumière bleue désactivé');
    });
  }

  function setupLecteurNatif() {
    var natif = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform() &&
      window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer);
    if (!natif) return;
    $id('cat-lecture').style.display = '';
    $id('card-lecture').style.display = '';
    var box = $id('optLecteurNatif');
    box.checked = Store.getLecteurNatif();
    box.addEventListener('change', function () {
      Store.setLecteurNatif(box.checked);
      toast(box.checked ? 'Lecteur natif activé' : 'Lecteur web activé');
    });
  }

  function setupReprendreChaine() {
    var box = $id('optReprendreChaine');
    if (!box) return;
    box.checked = Store.getReprendreChaine();
    box.addEventListener('change', function () {
      Store.setReprendreChaine(box.checked);
      toast(box.checked ? 'La dernière chaîne s’ouvrira au démarrage' : 'Démarrage sur l’accueil');
    });
  }

  function setupFondSonore() {
    var natif = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
    var box = $id('optFondSonore');
    if (!natif || !box) return;
    $id('card-fond-sonore').style.display = '';
    box.checked = Store.getFondSonore();
    box.addEventListener('change', function () {
      Store.setFondSonore(box.checked);
      toast(box.checked ? 'Le son continuera écran verrouillé' : 'Pause quand l’écran se verrouille');
    });
  }

  function setupFrequence() {
    var C = window.Capacitor, P = C && C.isNativePlatform && C.isNativePlatform() && C.Plugins && C.Plugins.NativePlayer;
    var box = $id('optFrequence');
    if (!P || !P.frequences || !box) return;
    P.frequences().then(function (r) {
      if (!r || !r.tv || !Array.isArray(r.hz)) return;   // téléphone : sans objet
      $id('card-frequence').style.display = '';
      var hz = r.hz.map(Number);
      if (hz.length < 2) {
        box.disabled = true;
        $id('frequenceAide').textContent = 'Cet écran n’a qu’une fréquence (' + Math.round(hz[0] || 0) + ' Hz) : rien à adapter ici.';
        return;
      }
      box.checked = Store.getFrequenceAuto();
      box.addEventListener('change', function () {
        Store.setFrequenceAuto(box.checked);
        toast(box.checked ? 'L’écran s’adaptera à la prochaine chaîne ouverte' : 'Fréquence de l’écran fixe');
      });
    }).catch(function () {});
  }

  global.Options = {
    appareil: appareil,
    setupModeTv: setupModeTv, setupFiltreNuit: setupFiltreNuit, setupLecteurNatif: setupLecteurNatif,
    setupReprendreChaine: setupReprendreChaine, setupFondSonore: setupFondSonore, setupFrequence: setupFrequence
  };
})(window);
