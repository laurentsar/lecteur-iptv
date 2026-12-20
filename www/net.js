/* net.js — requêtes réseau qui évitent les CORS sur Android.
 *
 * La plupart des serveurs IPTV (M3U, Xtream Codes) sont pensés pour des
 * lecteurs natifs (VLC, apps mobiles) : ils ne renvoient pas les en-têtes
 * CORS qu'un navigateur exige pour un fetch() JS, qui échoue alors avec
 * "Failed to fetch" même si le serveur répond correctement.
 *
 * Sur l'APK Android, on route donc ces requêtes par le plugin natif
 * CapacitorHttp (réseau natif, jamais soumis aux CORS puisque ce n'est pas
 * un navigateur). Sur la PWA (aucun pont natif disponible), on reste sur le
 * fetch() du navigateur — la limite CORS documentée dans Infos s'y applique
 * toujours. La lecture vidéo (hls.js) n'est volontairement pas touchée ici :
 * elle continue d'utiliser fetch/XHR du navigateur normalement.
 */
(function (global) {
  'use strict';

  // Aucune des deux voies réseau ci-dessous (CapacitorHttp natif ou fetch()
  // du navigateur) n'a de délai par défaut : une requête qui ne répond
  // jamais (DNS qui traîne, connexion TCP ouverte mais silencieuse, serveur
  // hors service qui ne renvoie ni erreur ni fermeture...) reste sinon en
  // attente indéfiniment, avec l'appli bloquée sur « Chargement… » sans
  // jamais afficher d'erreur ni permettre de réessayer — constaté sur un
  // boîtier TV Android dont le réseau vers le serveur Xtream restait
  // silencieux. Au-delà de ce délai, on abandonne et on remonte une erreur
  // exploitable plutôt que de rester bloqué pour toujours.
  var REQUEST_TIMEOUT_MS = 20000;
  // Le même délai ne peut pas servir aux deux usages : 20 s conviennent à une
  // réponse d'API ou à une playlist (quelques centaines de kilooctets), mais
  // pas au guide TV, dont le XMLTV pèse couramment des dizaines de mégaoctets
  // — sur un boîtier TV en Wi-Fi moyen, un téléchargement qui progresse
  // normalement était tué en plein milieu et remonté comme « le serveur ne
  // répond pas ». Ni CapacitorHttp ni fetch() sur le chemin natif ne donnent
  // d'événement de progression exploitable ici : on ne peut pas compter les
  // octets, seulement laisser une marge honnête au transfert.
  var BYTES_TIMEOUT_MS = 120000;

  function withTimeout(promise, delai) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error('le serveur ne répond pas (délai dépassé)'));
      }, delai || REQUEST_TIMEOUT_MS);
      promise.then(function (v) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      }, function (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  function nativeHttp() {
    var cap = global.Capacitor;
    if (!cap || !cap.isNativePlatform || !cap.isNativePlatform()) return null;
    return (cap.Plugins && cap.Plugins.CapacitorHttp) || null;
  }

  // Certains réseaux/boîtiers filtrent le trafic sortant d'une appli tierce
  // sur la base d'heuristiques anti-piratage (parfois juste l'en-tête
  // User-Agent générique envoyé par défaut par le client HTTP natif
  // d'Android, très différent de celui d'un navigateur) — constaté sur un
  // boîtier TV où l'appli échouait à joindre un serveur Xtream alors que
  // d'autres applis du même boîtier, sur le même réseau, y arrivaient très
  // bien. Se faire passer pour un navigateur ordinaire ne coûte rien sur les
  // appareils où ça fonctionne déjà, et peut débloquer ceux où ce filtrage
  // existe.
  var BROWSER_UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

  // Repli sur fetch() du navigateur si le réseau natif échoue (erreur de
  // connexion, pas un simple statut HTTP d'erreur) : sur un boîtier dont le
  // système bloque les sockets natifs d'une appli tierce tout en laissant
  // passer la WebView, ce chemin peut réussir là où CapacitorHttp échoue.
  // S'il échoue aussi (probable si c'est vraiment le réseau qui est en
  // cause, ou par CORS si le serveur ne renvoie pas les en-têtes
  // nécessaires), on remonte l'erreur native d'origine — plus parlante
  // ("Failed to connect...") qu'une erreur CORS générique ("Failed to
  // fetch").
  function withNativeFallback(nativeAttempt, browserAttempt) {
    return nativeAttempt.catch(function (nativeErr) {
      return browserAttempt().catch(function () { throw nativeErr; });
    });
  }

  // Certains fournisseurs IPTV distribuent des URLs en https:// dont le
  // serveur ne parle en réalité que du HTTP en clair sur ce port (panel mal
  // configuré, ou URL copiée depuis un autre service) — constaté en usage
  // réel : "Impossible de charger la playlist : Unable to parse TLS packet
  // header", une erreur de handshake TLS bas niveau plutôt qu'un simple
  // statut HTTP. Une tentative de repli en http:// suffit à débloquer ces
  // cas ; limité aux erreurs qui ressemblent explicitement à un échec
  // TLS/SSL pour ne pas masquer une vraie panne réseau derrière un second
  // essai inutile. "handshake" est inclus séparément de "tls"/"ssl" : sur
  // Android, ce même scénario (poignée de main TLS tentée contre un
  // serveur qui ne parle pas TLS) remonte parfois un message du genre
  // "Handshake failed" (SSLHandshakeException) qui ne contient ni "tls" ni
  // "ssl" en tant que mot isolé — constaté en usage réel, la playlist
  // restait bloquée alors que ce repli aurait dû s'appliquer.
  function isTlsFailure(err) {
    return /\btls\b|\bssl\b|\bhandshake\b/i.test(String((err && err.message) || err || ''));
  }

  // Page servie en https:// (PWA GitHub Pages) qui tente de joindre un
  // serveur IPTV en http:// (le cas quasi général — la plupart des panels
  // Xtream/M3U n'ont pas de certificat) : tous les navigateurs bloquent ce
  // "contenu mixte" avant même d'émettre la requête, aucune en-tête
  // serveur ni code JS ne peut lever cette restriction — contrairement au
  // CORS (qui dépend du serveur), c'est une politique fixe du navigateur.
  // Sans ce contrôle, l'échec remonte comme "Load failed" (Safari) ou
  // "Failed to fetch" (Chrome), indiscernable d'une vraie panne réseau —
  // constaté en usage réel sur iPhone. On le détecte ici pour donner tout
  // de suite un message exploitable, plutôt que de tenter un fetch() voué
  // à l'échec.
  function isMixedContentBlocked(url) {
    return !!(global.location && global.location.protocol === 'https:' && /^http:\/\//i.test(url));
  }

  function mixedContentError() {
    return new Error('le navigateur bloque l’accès à un serveur en http:// (non sécurisé) depuis ' +
      'cette page en https:// — restriction de sécurité systématique, sans contournement possible ' +
      'ici. Utilise l’APK Android (pas soumise à cette limite), ou une adresse de serveur en ' +
      'https:// si ton fournisseur IPTV en propose une.');
  }

  // Factorise le contrôle de contenu mixte ci-dessus sur les 6 points
  // d'appel à fetch() du fichier (texte/octets/JSON × natif absent ou en
  // repli) : rejette tout de suite plutôt que de laisser fetch() échouer
  // avec un message générique.
  function browserFetch(url, transform, timeout) {
    if (isMixedContentBlocked(url)) {
      // Relais Home Assistant configuré (voir hasync.js et
      // homeassistant/iptv_proxy) : la requête passe par lui, en https://,
      // au lieu d'échouer directement — sinon, message d'erreur clair
      // plutôt qu'un fetch() voué à l'échec.
      var relais = (global.HaSync && global.HaSync.proxyActif && global.HaSync.proxyActif())
        ? global.HaSync.proxyUrl(url) : null;
      if (relais) return withTimeout(fetchRelais(relais).then(transform), timeout);
      return Promise.reject(mixedContentError());
    }
    // Serveur en https:// mais sans en-têtes CORS (cas de la plupart des
    // fournisseurs IPTV) : fetch() rejette avec un TypeError « Failed to
    // fetch » sans autre détail, affiché tel quel à l'utilisateur. On retente
    // alors par le relais Home Assistant s'il est configuré (il n'était
    // jusqu'ici utilisé que pour les serveurs http://), sinon on remplace le
    // message par une explication exploitable.
    var essai = fetch(url).catch(function (err) {
      if (!(err instanceof TypeError)) throw err;
      var relais = (global.HaSync && global.HaSync.proxyActif && global.HaSync.proxyActif())
        ? global.HaSync.proxyUrl(url) : null;
      if (relais) return fetchRelais(relais);
      throw corsError();
    });
    return withTimeout(essai.then(transform), timeout);
  }

  // Le relais lui-même peut échouer (composant iptv_proxy non installé :
  // HA répond 404 sans en-têtes CORS ; HA injoignable) — sans ce message,
  // l'échec remontait à nouveau en « Failed to fetch » brut, indiscernable
  // du blocage que le relais devait justement contourner.
  function fetchRelais(relais) {
    return fetch(relais).then(function (r) {
      if (r.status === 404) throw relaisError('le composant iptv_proxy n’est pas installé sur Home Assistant (voir homeassistant/README.md)');
      if (r.status === 401 || r.status === 403) throw relaisError('jeton Home Assistant refusé');
      return r;
    }, function (err) {
      if (!(err instanceof TypeError)) throw err;
      throw relaisError('Home Assistant injoignable, ou composant iptv_proxy absent (voir homeassistant/README.md)');
    });
  }

  function relaisError(detail) {
    return new Error('le relais Home Assistant (« relais vidéo ») a échoué : ' + detail +
      '. Décoche « relais vidéo » ou utilise l’APK Android.');
  }

  function corsError() {
    return new Error('le serveur n’accepte pas les requêtes venant d’une page web (CORS) ou est ' +
      'injoignable. Utilise l’APK Android (pas soumise à cette limite), ou coche « relais vidéo » ' +
      'dans Réglages → Home Assistant pour passer par ton Home Assistant.');
  }

  function withHttpsDowngrade(url, attempt) {
    return attempt(url).catch(function (err) {
      if (!/^https:\/\//i.test(url) || !isTlsFailure(err)) throw err;
      return attempt(url.replace(/^https:\/\//i, 'http://'));
    });
  }

  // `delai` facultatif : une playlist M3U complète pèse des dizaines de Mo et
  // dépasse largement les 20 s par défaut sur une télé — elle échouait à
  // chaque lancement sans jamais atteindre le cache, et le téléchargement
  // natif, lui, continuait en arrière-plan pour rien.
  function fetchText(url, delai) {
    return withHttpsDowngrade(url, function (u) { return fetchTextAttempt(u, delai); });
  }

  function fetchTextAttempt(url, delai) {
    var http = nativeHttp();
    if (http) {
      return withNativeFallback(
        withTimeout(http.request({ url: url, method: 'GET', responseType: 'text', headers: { 'User-Agent': BROWSER_UA } }).then(function (res) {
          if (res.status && (res.status < 200 || res.status >= 300)) throw new Error('HTTP ' + res.status);
          return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
        }), delai),
        function () {
          return browserFetch(url, function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.text();
          }, delai);
        }
      );
    }
    return browserFetch(url, function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    }, delai);
  }

  // Octets bruts (pour l'EPG XMLTV, potentiellement gzip — voir epg.js) :
  // sur natif, CapacitorHttp ne peut renvoyer un binaire qu'encodé en
  // base64 à travers le pont JS (pas d'ArrayBuffer direct possible),
  // décodé ici avec atob().
  function fetchBytes(url) {
    return withHttpsDowngrade(url, fetchBytesAttempt);
  }

  // Guide TV : reçu par Android dans un fichier (telechargerGuide, voir
  // ci/patch_native_player.py), sans durée totale limitée. Ailleurs, ou sur
  // un APK qui n'a pas encore cette fonction : fetchBytes.
  function fetchGuide(url) {
    var C = global.Capacitor, P = nativeHttp() && C.Plugins.NativePlayer;
    if (!P || !P.telechargerGuide || !C.convertFileSrc) return fetchBytes(url);
    return withHttpsDowngrade(url, function (u) {
      return P.telechargerGuide({ url: u, agent: BROWSER_UA }).then(function (r) {
        note('✔ guide reçu : ' + (r.octets / 1e6).toFixed(1) + ' Mo en ' + Math.round(r.ms / 1000) + ' s');
        function fini() { if (P.effacerGuide) P.effacerGuide().catch(function () {}); }
        return fetch(C.convertFileSrc(r.chemin)).then(function (x) {
          if (!x.ok) throw new Error('fichier du guide illisible');
          return x.arrayBuffer();
        }).then(function (b) { fini(); return b; }, function (e) { fini(); throw e; });
      });
    });
  }

  function fetchBytesAttempt(url) {
    var http = nativeHttp();
    if (http) {
      return withNativeFallback(
        withTimeout(http.request({ url: url, method: 'GET', responseType: 'arraybuffer', headers: { 'User-Agent': BROWSER_UA } }).then(function (res) {
          if (res.status && (res.status < 200 || res.status >= 300)) throw new Error('HTTP ' + res.status);
          var bin = atob(res.data);
          var bytes = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return bytes.buffer;
        }), BYTES_TIMEOUT_MS),
        function () {
          return browserFetch(url, function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.arrayBuffer();
          }, BYTES_TIMEOUT_MS);
        }
      );
    }
    return browserFetch(url, function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.arrayBuffer();
    }, BYTES_TIMEOUT_MS);
  }

  function fetchJson(url) {
    return withHttpsDowngrade(url, fetchJsonAttempt);
  }

  function fetchJsonAttempt(url) {
    var http = nativeHttp();
    if (http) {
      return withNativeFallback(
        withTimeout(http.request({ url: url, method: 'GET', headers: { 'User-Agent': BROWSER_UA } }).then(function (res) {
          if (res.status && (res.status < 200 || res.status >= 300)) throw new Error('HTTP ' + res.status);
          return typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
        })),
        function () {
          return browserFetch(url, function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
          });
        }
      );
    }
    return browserFetch(url, function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  /* Journal réseau de la session (Réglages → Infos → Journal réseau).
   *
   * Sert à répondre à « l'appli retélécharge-t-elle tout au démarrage ? » sur
   * un téléviseur, où aucun outil de développeur n'est accessible : chaque
   * téléchargement y est noté avec sa taille et sa durée, et les autres
   * modules y notent leurs lectures de cache (note()). Mots de passe masqués. */
  var journal = [];
  var debutSession = Date.now();
  function masquer(url) {
    return String(url).replace(/(password=)[^&]*/i, '$1***').replace(/(username=)[^&]*/i, '$1***');
  }
  function note(texte) {
    journal.push({ t: Date.now() - debutSession, texte: texte });
    if (journal.length > 200) journal.shift();
  }
  function taille(v) {
    if (v == null) return 0;
    if (typeof v === 'string') return v.length;
    if (v.byteLength != null) return v.byteLength;
    try { return JSON.stringify(v).length; } catch (e) { return 0; }
  }
  function journalise(fn, genre) {
    return function (url) {
      var t0 = Date.now();
      return fn.apply(null, arguments).then(function (v) {
        note('⬇ ' + genre + ' ' + Math.round(taille(v) / 1024) + ' Ko en ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s — ' + masquer(url));
        return v;
      }, function (err) {
        note('✖ ' + genre + ' échec après ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s (' + ((err && err.message) || err) + ') — ' + masquer(url));
        throw err;
      });
    };
  }
  fetchText = journalise(fetchText, 'texte');
  fetchJson = journalise(fetchJson, 'json');
  fetchBytes = journalise(fetchBytes, 'octets');

  /* Le serveur répond-il ? Toute réponse HTTP (même 404 ou redirection)
   * compte : on veut seulement savoir s'il est vivant, vite (8 s), pour
   * choisir entre les adresses de secours d'une playlist (serveurs.js). */
  function joignable(url, delai) {
    var http = nativeHttp();
    var essai = http
      ? http.request({ url: url, method: 'GET', responseType: 'text', headers: { 'User-Agent': BROWSER_UA }, connectTimeout: delai || 8000, readTimeout: delai || 8000 })
          .then(function () { return true; })
      : fetch(url, { mode: 'no-cors' }).then(function () { return true; });
    return withTimeout(essai, delai || 8000).then(function (ok) {
      note((ok ? '✔ joignable ' : '✖ injoignable ') + masquer(url));
      return ok;
    }, function () { note('✖ injoignable ' + masquer(url)); return false; });
  }

  global.Net = {
    joignable: joignable,
    journal: function () { return journal.slice(); }, note: note,
    fetchText: fetchText, fetchJson: fetchJson, fetchBytes: fetchBytes, fetchGuide: fetchGuide,
    isNative: function () { return !!nativeHttp(); },
    isMixedContentBlocked: isMixedContentBlocked
  };
})(window);
