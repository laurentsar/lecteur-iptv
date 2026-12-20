#!/usr/bin/env python3
"""Injecte un lecteur vidéo natif (Media3 ExoPlayer) dans android/ (régénéré
à chaque build par `cap add android`, donc ce script tourne à chaque fois).

Pourquoi : le lecteur web (hls.js / mpegts.js / <video>) ne peut décoder que
les codecs exposés au navigateur/WebView. Beaucoup de rips IPTV utilisent
HEVC ou de l'audio AC3/DTS que Chrome/WebView ne décode pas, alors que le
décodeur MediaCodec de l'appareil (accédé nativement par ExoPlayer, hors
WebView) le peut souvent. Le plugin Capacitor « NativePlayer » ouvre un
écran natif plein écran pour ces cas — pas de contournement CORS nécessaire
non plus, ExoPlayer utilisant le réseau natif comme CapacitorHttp.

L'audio AC3/E-AC3/DTS/TrueHD (courant sur des rips IPTV, non décodé par
MediaCodec sur la plupart des appareils) est pris en charge via l'extension
FFmpeg vendorisée dans native/decoder-ffmpeg/ (voir NOTICE.md dans ce
dossier) : ce script relie ce module au projet Android (settings.gradle +
dépendance app) et configure le lecteur pour la préférer quand disponible.

Diffuse aussi vers une TV (Chromecast) via Media3 CastPlayer + Google Play
Services Cast Framework : un bouton dans l'écran natif bascule la lecture
entre l'ExoPlayer local et la session Cast, sans code de lecture dupliqué
(les deux implémentent la même interface Player).

Commandes de la télécommande : cet écran natif recouvre entièrement la page,
donc tout ce que la télécommande y pilotait disparaîtrait sans ça. Le zapping
(CHAÎNE +/−, page +/−, piste suivante/précédente, flèches haut/bas quand les
contrôles sont masqués), la composition d'un numéro de chaîne au pavé
numérique, la liste des chaînes (touche GUIDE/MENU ou bouton de la barre) et
l'enregistrement sont donc rejoués ici, sur la liste de chaînes que player.js
transmet à l'ouverture. L'habillage (barre, bandeau de zapping, bandeau du
programme en cours, couleurs, boutons arrondis) reprend celui du lecteur web
— voir www/styles.css : basculer sur le lecteur natif ne doit pas donner
l'impression de changer d'application.

Tampon (DefaultLoadControl) élargi par rapport aux réglages par défaut
d'ExoPlayer : priorité à la stabilité sur un débit faible/instable plutôt
qu'au démarrage rapide, cohérent avec le réglage équivalent du lecteur web
(hls.js) dans player.js.
"""
import os
import re

PKG_DIR = "android/app/src/main/java/com/laurent/iptvlecteur"
RES_DIR = "android/app/src/main/res"

PLUGIN_JAVA = """package com.laurent.iptvlecteur;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.json.JSONObject;

@CapacitorPlugin(name = "NativePlayer")
public class NativePlayerPlugin extends Plugin {
    // La liste de zapping transite par un champ statique et non par les
    // extras de l'Intent : un bouquet IPTV compte couramment des milliers de
    // chaînes, bien au-delà de la limite d'une transaction Binder
    // (TransactionTooLargeException). Les deux côtés vivent dans le même
    // processus, il n'y a donc rien à sérialiser.
    static List<NativePlayerActivity.Channel> channels = new ArrayList<>();
    static int channelIndex = -1;
    // Autres versions du même contenu (menu « Sources » du lecteur web) et
    // favoris, pour que la barre native propose exactement les mêmes choix.
    static List<NativePlayerActivity.Channel> versions = new ArrayList<>();
    static Set<String> favorites = new HashSet<>();
    // Arrêt automatique (horloge elapsedRealtime, 0 = aucun) : gardé ici pour
    // survivre à la fermeture et à la réouverture de l'écran de lecture.
    static long sommeilA = 0;

    private static NativePlayerPlugin instance;

    @Override
    public void load() {
        instance = this;
    }

    // Onglet YouTube : ouvre un lien dans l'appli qui sait le lire (YouTube
    // pour TV sur un téléviseur, YouTube sur téléphone). La WebView ne peut
    // pas le faire elle-même : un window.open y reste sans effet.
    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("url manquante");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("aucune appli pour ouvrir ce lien");
        }
    }

    @PluginMethod
    public void open(PluginCall call) {
        String url = call.getString("url");
        String title = call.getString("title", "");
        boolean live = call.getBoolean("live", false);
        if (url == null || url.isEmpty()) {
            call.reject("url manquante");
            return;
        }
        channels = parseChannels(call.getArray("channels"));
        channelIndex = call.getInt("index", -1);
        versions = parseChannels(call.getArray("versions"));
        favorites = new HashSet<>();
        for (NativePlayerActivity.Channel favori : parseChannels(call.getArray("favorites"))) {
            favorites.add(favori.url);
        }
        Intent intent = new Intent(getContext(), NativePlayerActivity.class);
        intent.putExtra("url", url);
        intent.putExtra("title", title);
        intent.putExtra("live", live);
        // Reprise d'un film/épisode : la position mémorisée vit côté web
        // (Store.getProgress), le lecteur natif la reçoit à l'ouverture et
        // la renvoie régulièrement pour qu'elle continue d'être suivie.
        intent.putExtra("positionMs", call.getLong("positionMs", 0L));
        intent.putExtra("fondSonore", call.getBoolean("fondSonore", false));
        intent.putExtra("grandesCibles", call.getInt("grandesCibles", 0));
        intent.putExtra("frequenceAuto", call.getBoolean("frequenceAuto", false));
        getActivity().startActivity(intent);
        call.resolve();
    }

    // Programme en cours : l'EPG vit dans la page (player.js le calcule après
    // chaque zapping et le pousse ici), pour que le bandeau natif affiche la
    // même information que celui du lecteur web.
    @PluginMethod
    public void setInfo(PluginCall call) {
        final String text = call.getString("text", "");
        final boolean revoir = call.getBoolean("revoir", false);
        final long finMs = call.getLong("finMs", 0L);
        final NativePlayerActivity activity = NativePlayerActivity.current();
        if (activity != null) {
            activity.runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    activity.setProgramInfo(text);
                    activity.setRevoirPossible(revoir);
                    activity.finEmissionMs = finMs;
                }
            });
        }
        call.resolve();
    }

    // Zapping fait dans l'écran natif : la page doit suivre (chaîne courante,
    // EPG, reprise à la fermeture), d'où cet évènement.
    static void notifyZap(int index, String url, String title) {
        if (instance == null) {
            return;
        }
        JSObject data = new JSObject();
        data.put("index", index);
        data.put("url", url);
        data.put("title", title);
        instance.notifyListeners("zap", data);
    }

    // Numéro tapé introuvable dans la liste reçue à l'ouverture (souvent une
    // seule catégorie) : la page le cherche dans tout le catalogue et répond
    // par switchTo().
    static void notifyNumber(String number) {
        if (instance == null) {
            return;
        }
        JSObject data = new JSObject();
        data.put("number", number);
        instance.notifyListeners("number", data);
    }

    // Réponse de la page à « number » : nouvelle liste de chaînes (tout le
    // catalogue numéroté) et position de la chaîne demandée, -1 si aucune.
    @PluginMethod
    public void switchTo(PluginCall call) {
        final List<NativePlayerActivity.Channel> list = parseChannels(call.getArray("channels"));
        final int index = call.getInt("index", -1);
        final String number = call.getString("number", "");
        final NativePlayerActivity activity = NativePlayerActivity.current();
        if (activity != null) {
            activity.runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    activity.switchTo(list, index, number);
                }
            });
        }
        call.resolve();
    }

    // Mini-guide : programmes des chaînes affichées, demandés à la page (le
    // guide TV n'existe que là) ; elle répond par programmes().
    static void notifyGuide(List<NativePlayerActivity.Channel> chaines) {
        if (instance == null) {
            return;
        }
        JSArray items = new JSArray();
        for (NativePlayerActivity.Channel c : chaines) {
            JSObject o = new JSObject();
            o.put("url", c.url);
            o.put("name", c.name);
            o.put("epgKey", c.epgKey);
            items.put(o);
        }
        JSObject data = new JSObject();
        data.put("items", items);
        instance.notifyListeners("guide", data);
    }

    @PluginMethod
    public void programmes(PluginCall call) {
        final java.util.Map<String, MiniGuide.Programme> recus = new java.util.HashMap<>();
        JSArray items = call.getArray("items");
        for (int i = 0; items != null && i < items.length(); i++) {
            JSONObject o = items.optJSONObject(i);
            if (o == null) {
                continue;
            }
            MiniGuide.Programme p = new MiniGuide.Programme();
            p.titre = o.optString("titre", "");
            p.debut = o.optLong("debut", 0);
            p.fin = o.optLong("fin", 0);
            p.suivant = o.optString("suivant", "");
            p.suivantDebut = o.optLong("suivantDebut", 0);
            recus.put(o.optString("url", ""), p);
        }
        final NativePlayerActivity activity = NativePlayerActivity.current();
        if (activity != null) {
            activity.runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    activity.recevoirProgrammes(recus);
                }
            });
        }
        call.resolve();
    }

    // Rappel « Me prévenir » : la page dit quoi, cet écran l'affiche s'il est
    // bien visible. affiche = false : elle réessaiera un peu plus tard.
    @PluginMethod
    public void rappel(final PluginCall call) {
        final String titre = call.getString("titre", "");
        final String chaine = call.getString("chaine", "");
        final String url = call.getString("url", "");
        final NativePlayerActivity activity = NativePlayerActivity.current();
        if (activity == null) {
            JSObject non = new JSObject();
            non.put("affiche", false);
            call.resolve(non);
            return;
        }
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                JSObject ret = new JSObject();
                ret.put("affiche", activity.montrerRappel(titre, chaine, url));
                call.resolve(ret);
            }
        });
    }

    // Rappel accepté pour une chaîne absente de la liste de zapping (ou
    // pendant un film) : la page l'ouvre après la fermeture de cet écran.
    static void notifyRappel(String url) {
        if (instance == null) {
            return;
        }
        JSObject data = new JSObject();
        data.put("url", url);
        instance.notifyListeners("rappel", data);
    }

    // Guide TV (XMLTV) : souvent plusieurs dizaines de Mo, et des minutes
    // avant le premier octet quand le serveur le fabrique à la demande. Reçu
    // dans un fichier que la page relit ensuite, au lieu de traverser le pont
    // en texte. Pas de durée totale limitée tant que des données arrivent.
    @PluginMethod
    public void telechargerGuide(final PluginCall call) {
        final String adresse = call.getString("url", "");
        final String agent = call.getString("agent", "");
        final java.io.File fichier = new java.io.File(getContext().getCacheDir(), "guide-" + System.nanoTime() + ".xml");
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    long debut = System.currentTimeMillis();
                    recevoirGuide(adresse, agent, fichier);
                    JSObject ret = new JSObject();
                    ret.put("chemin", fichier.getAbsolutePath());
                    ret.put("octets", fichier.length());
                    ret.put("ms", System.currentTimeMillis() - debut);
                    call.resolve(ret);
                } catch (java.net.SocketTimeoutException e) {
                    fichier.delete();
                    call.reject("le serveur ne répond pas (délai dépassé)");
                } catch (Exception e) {
                    fichier.delete();
                    // Jamais l'adresse dans le message : elle contient les identifiants.
                    String m = e.getMessage() == null ? "" : e.getMessage();
                    call.reject(m.startsWith("HTTP ") ? m : "connexion impossible (" + e.getClass().getSimpleName() + ")");
                }
            }
        }).start();
    }

    private static void recevoirGuide(String adresse, String agent, java.io.File fichier) throws java.io.IOException {
        java.net.URL url = new java.net.URL(adresse);
        for (int saut = 0; saut < 6; saut++) {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection) url.openConnection();
            try {
                c.setConnectTimeout(20000);
                c.setReadTimeout(180000);
                c.setInstanceFollowRedirects(false);
                if (!agent.isEmpty()) {
                    c.setRequestProperty("User-Agent", agent);
                }
                int code = c.getResponseCode();
                if (code >= 300 && code < 400 && c.getHeaderField("Location") != null) {
                    url = new java.net.URL(url, c.getHeaderField("Location"));
                    continue;
                }
                if (code < 200 || code >= 300) {
                    throw new java.io.IOException("HTTP " + code);
                }
                try (java.io.InputStream in = c.getInputStream();
                        java.io.OutputStream out = new java.io.FileOutputStream(fichier)) {
                    byte[] bloc = new byte[65536];
                    int n;
                    while ((n = in.read(bloc)) != -1) {
                        out.write(bloc, 0, n);
                    }
                }
                return;
            } finally {
                c.disconnect();
            }
        }
        throw new java.io.IOException("HTTP 310");
    }

    // Guide relu par la page : le fichier ne sert plus. Emporte aussi ceux
    // qu'une fermeture de l'appli aurait laissés.
    @PluginMethod
    public void effacerGuide(PluginCall call) {
        java.io.File[] tous = getContext().getCacheDir().listFiles();
        for (int i = 0; tous != null && i < tous.length; i++) {
            if (tous[i].getName().matches("guide-[0-9]+[.]xml")) {
                tous[i].delete();
            }
        }
        call.resolve();
    }

    // Fréquences de cet écran à sa définition actuelle, pour n'activer
    // l'option « Adapter l'écran » que là où elle sert.
    @PluginMethod
    public void frequences(PluginCall call) {
        android.view.Display ecran = getActivity().getWindowManager().getDefaultDisplay();
        android.view.Display.Mode actuel = ecran.getMode();
        JSArray hz = new JSArray();
        for (android.view.Display.Mode m : ecran.getSupportedModes()) {
            if (m.getPhysicalWidth() == actuel.getPhysicalWidth()
                    && m.getPhysicalHeight() == actuel.getPhysicalHeight()) {
                hz.put(String.valueOf(m.getRefreshRate()));
            }
        }
        android.app.UiModeManager mode = (android.app.UiModeManager) getContext()
                .getSystemService(android.content.Context.UI_MODE_SERVICE);
        JSObject ret = new JSObject();
        ret.put("hz", hz);
        ret.put("tv", mode != null && mode.getCurrentModeType()
                == android.content.res.Configuration.UI_MODE_TYPE_TELEVISION);
        call.resolve(ret);
    }

    // « Reprendre au début » : la page connaît l'adresse de l'archive, elle
    // rouvre l'émission après la fermeture de l'écran natif.
    static void notifyRevoir(String url) {
        if (instance == null) {
            return;
        }
        JSObject data = new JSObject();
        data.put("url", url);
        instance.notifyListeners("revoir", data);
    }

    // Écran natif refermé : la page arrête de pousser l'EPG (rien ne
    // l'affiche plus) et reprend la main.
    static void notifyClosed() {
        if (instance == null) {
            return;
        }
        instance.notifyListeners("closed", new JSObject());
    }

    static void notifyProgress(String url, long positionMs, long durationMs) {
        if (instance == null) {
            return;
        }
        JSObject data = new JSObject();
        data.put("url", url);
        data.put("positionMs", positionMs);
        data.put("durationMs", durationMs);
        instance.notifyListeners("progress", data);
    }

    // Bouton Accueil de la barre : l'écran natif se referme et la page
    // retourne à l'accueil, comme le 🏠 du lecteur web.
    static void notifyHome() {
        if (instance == null) {
            return;
        }
        instance.notifyListeners("home", new JSObject());
    }

    private List<NativePlayerActivity.Channel> parseChannels(JSArray array) {
        List<NativePlayerActivity.Channel> list = new ArrayList<>();
        if (array == null) {
            return list;
        }
        try {
            List<JSONObject> items = array.toList();
            for (JSONObject item : items) {
                String url = item.optString("url", "");
                if (url.isEmpty()) {
                    continue;
                }
                list.add(new NativePlayerActivity.Channel(
                        item.optString("name", ""), url,
                        item.optString("chno", ""), item.optString("epgKey", ""),
                        item.optString("logo", "")));
            }
        } catch (org.json.JSONException e) {
            // Liste illisible : on repart sans zapping plutôt que d'échouer.
            return new ArrayList<>();
        }
        return list;
    }
}
"""

ACTIVITY_JAVA = """package com.laurent.iptvlecteur;

import android.app.AlertDialog;
import android.app.PictureInPictureParams;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.res.Configuration;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.view.animation.AccelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.widget.ImageView;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Rational;
import android.app.UiModeManager;
import android.view.View;
import android.view.KeyEvent;
import android.view.WindowManager;
import android.widget.ImageButton;
import android.widget.TextView;
import android.widget.Toast;
import androidx.appcompat.app.AppCompatActivity;
import androidx.mediarouter.app.MediaRouteButton;
import androidx.media3.cast.CastPlayer;
import androidx.media3.cast.SessionAvailabilityListener;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.TrackGroup;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.Tracks;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.ui.PlayerView;
import com.google.android.gms.cast.framework.CastButtonFactory;
import com.google.android.gms.cast.framework.CastContext;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class NativePlayerActivity extends AppCompatActivity {
    private static final long LOAD_TIMEOUT_MS = 20000; // certaines entrées de
    // playlist (séparateurs de catégorie décoratifs, chaînes mortes) ne
    // renvoient jamais d'erreur et resteraient bloquées indéfiniment sans ça.

    // ---------- Reprise automatique après une coupure ----------
    // Un flux IPTV en direct s'interrompt souvent : micro-coupure du
    // fournisseur, réseau saturé, segment manquant. ExoPlayer, lui, s'arrête à
    // la PREMIÈRE erreur et n'y revient jamais — l'image se fige, et il faut
    // relancer la chaîne à la main. Sur une télé, c'est ce qui rendait
    // l'application pénible : la chaîne « se met en pause » toute seule.
    //
    // On relance donc la lecture sans intervention, avec un délai qui double à
    // chaque échec consécutif pour ne pas marteler un serveur réellement en
    // panne, et remis à zéro dès que l'image revient.
    private static final long RECONNECT_BASE_MS = 1500;
    private static final long RECONNECT_MAX_MS = 15000;
    private static final int RECONNECT_MAX_ATTEMPTS = 12;
    private static final int RECONNECT_MAX_ATTEMPTS_COLD = 2;
    // Le blocage le plus pénible n'émet AUCUNE erreur : le lecteur reste en
    // mise en mémoire tampon indéfiniment, image figée — exactement ce qu'on
    // prend pour une pause. Au-delà de ce délai sans image, on le traite comme
    // une coupure.
    private static final long STALL_TIMEOUT_MS = 12000;

    // Durée d'affichage du bandeau de chaîne après un zapping, alignée sur
    // celle du bandeau équivalent du lecteur web (showZapBanner), un peu plus court.
    private static final long BANNER_MS = 1500;
    // Délai après la dernière touche numérique avant de rejoindre la chaîne :
    // il faut laisser le temps de composer un numéro à deux ou trois chiffres.
    private static final long NUMBER_MS = 1500;
    // Inactivité avant effacement de la barre du haut. Court : elle cache
    // l'image de la chaîne qu'on vient d'ouvrir.
    private static final long UI_IDLE_MS = 2000;
    // Fréquence de remontée de la position de lecture, alignée sur celle du
    // lecteur web (saveProgress toutes les 5 s).
    private static final long PROGRESS_MS = 5000;
    // Le bandeau du programme ne reste pas affiché en permanence : il mange
    // le bas de l'image. Même durée que le bandeau équivalent du lecteur web.
    private static final long PROGBAR_MS = 3000;

    // L'écran natif remplace complètement le lecteur web le temps de la
    // lecture : sans les commandes ci-dessous, basculer en natif ferait
    // perdre tout ce que la télécommande pilotait dans la page (chaîne +/−,
    // numéro de chaîne, liste des chaînes, enregistrement), la page étant
    // cachée derrière cette activité.
    public static class Channel {
        public final String name;
        public final String url;
        public final String chno;
        public final String epgKey;
        public final String logo;

        public Channel(String name, String url, String chno, String epgKey, String logo) {
            this.name = name;
            this.url = url;
            this.chno = chno;
            this.epgKey = epgKey;
            this.logo = logo;
        }
    }

    // Instance visible du plugin : lui sert à pousser le programme en cours
    // (setInfo) dans le bandeau. Une seule activité de lecture à la fois.
    private static NativePlayerActivity currentInstance;

    static NativePlayerActivity current() {
        return currentInstance;
    }

    private ExoPlayer localPlayer;
    private CastPlayer castPlayer;
    private PlayerView playerView;
    private TextView statusView;
    private TextView titleView;
    private View topBar;
    private ImageButton tracksBtn;
    private ImageButton listBtn;
    private ImageButton recordBtn;
    private ImageButton homeBtn;
    private View banner;
    private ImageView bannerLogo;
    private TextView bannerName;
    private TextView bannerProg;
    private TextView progBar;
    private TextView numberView;
    private final StringBuilder numberBuffer = new StringBuilder();
    // Logos des chaînes : téléchargés une fois puis gardés en mémoire. Le
    // cache est borné — un bouquet entier de logos saturerait la mémoire d'un
    // boîtier TV, et seuls les derniers zappés sont réaffichés.
    private static final int LOGO_CACHE_MAX = 60;
    private static final Map<String, Bitmap> LOGO_CACHE = new HashMap<>();
    private ExecutorService logoExecutor;
    private List<Channel> channels = new ArrayList<>();
    private List<Channel> versions = new ArrayList<>();
    private Set<String> favorites = new HashSet<>();
    private int channelIndex = -1;
    // Un menu ouvert épingle la barre : elle ne doit pas s'effacer sous le
    // dialogue qu'on vient d'ouvrir depuis un de ses boutons.
    private int openDialogs = 0;
    // ExoPlayer ne dit pas si la définition en cours vient de son choix
    // automatique ou d'un forçage manuel : on le retient nous-mêmes pour
    // cocher la bonne ligne du menu.
    private boolean qualiteForcee = false;
    // Dernier programme affiché : tant qu'il ne change pas, le rafraîchissement
    // périodique envoyé par la page ne refait pas apparaître le bandeau.
    private String dernierProgramme = "";
    private String mediaUrl;
    // Son en arrière-plan (option Réglages → Lecture, téléphone) : écran
    // verrouillé pendant un direct, le son continue via le service radio
    // (RadioPlaybackService, vidéo désactivée), et l'image revient au retour.
    private boolean fondSonore = false;
    private boolean fondSonoreActif = false;
    private String mediaTitle;
    private long startPositionMs;
    private boolean isLive; // Picture-in-Picture : proposé et auto-activé au
    // bouton Accueil uniquement pour le direct (pas d'intérêt pour la VOD,
    // pas de contrôles lecture/pause depuis la mini-fenêtre système).
    private final Handler timeoutHandler = new Handler(Looper.getMainLooper());
    private final Runnable timeoutRunnable = new Runnable() {
        @Override
        public void run() {
            // Le délai de premier chargement est lui aussi une coupure : une
            // chaîne qui ne répond pas maintenant répond souvent trente
            // secondes plus tard. On réessaie au lieu de rester sur un message.
            scheduleReconnect(reseauDisponible()
                    ? "La chaîne ne démarre pas : le fournisseur ne répond pas (chaîne hors service ?)"
                    : "Pas de connexion internet sur cet appareil (wifi coupé ?)");
        }
    };

    private int reconnectAttempts = 0;
    private boolean userPaused = false;
    // Mise en pause par onStop() (voir plus bas), à distinguer de userPaused
    // (pause volontaire) : seule celle-ci doit reprendre automatiquement au
    // retour dans l'appli.
    private boolean pausedByBackground = false;
    // Une chaîne qui n'a JAMAIS donné d'image depuis qu'on l'a ouverte est
    // probablement morte (entrée de playlist périmée, séparateur décoratif) :
    // insister douze fois ferait patienter pour rien. Une chaîne qui jouait et
    // s'est coupée, elle, mérite qu'on s'accroche.
    private boolean everReady = false;
    // Sources déjà tombées pour la chaîne en cours : on n'y revient pas en
    // boucle. Vidé à chaque changement de chaîne (playUrl).
    private final Set<String> sourcesEchouees = new HashSet<>();
    // Gels récents (passages en chargement après que l'image a déjà joué),
    // horodatés : une source qui se fige sans arrêt mais repart à chaque fois
    // ne tombe jamais assez longtemps pour épuiser les reconnexions — sans ce
    // compteur, la bascule vers une version inférieure n'arrivait jamais.
    private final java.util.ArrayDeque<Long> gelsRecents = new java.util.ArrayDeque<>();
    private static final int GELS_AVANT_BASCULE = 4;
    private static final long FENETRE_GELS_MS = 120000;
    private boolean sonBasculeTente = false;
    private final Handler reconnectHandler = new Handler(Looper.getMainLooper());

    private final Runnable reconnectRunnable = new Runnable() {
        @Override
        public void run() {
            reconnectNow();
        }
    };

    private final Runnable stallRunnable = new Runnable() {
        @Override
        public void run() {
            if (userPaused) {
                return;
            }
            scheduleReconnect(reseauDisponible()
                    ? "Réception interrompue (connexion trop lente ?)"
                    : "Pas de connexion internet sur cet appareil (wifi coupé ?)");
        }
    };

    /** Un direct n'a pas de durée connue : c'est ce qui le distingue d'un film. */
    private boolean isLiveStream() {
        Player p = playerView == null ? null : playerView.getPlayer();
        if (p == null) {
            return false;
        }
        return p.isCurrentMediaItemLive() || p.getDuration() == C.TIME_UNSET;
    }

    private void cancelRecovery() {
        reconnectHandler.removeCallbacks(reconnectRunnable);
        reconnectHandler.removeCallbacks(stallRunnable);
    }

    private void scheduleReconnect(String cause) {
        Player p = playerView == null ? null : playerView.getPlayer();
        // Une pause demandée par l'utilisateur n'est pas une panne : ne rien
        // relancer derrière son dos.
        if (p == null || userPaused) {
            return;
        }
        cancelRecovery();
        timeoutHandler.removeCallbacks(timeoutRunnable);
        int maxTentatives = everReady ? RECONNECT_MAX_ATTEMPTS : RECONNECT_MAX_ATTEMPTS_COLD;
        if (reconnectAttempts >= maxTentatives) {
            // Avant de renoncer : une autre source de la même chaîne passe
            // peut-être là où celle-ci se coupe sans arrêt.
            if (basculerSource(cause)) {
                return;
            }
            statusView.setText(cause + " — la chaîne ne revient pas, et aucune autre source ne répond.");
            statusView.setVisibility(View.VISIBLE);
            return;
        }
        reconnectAttempts++;
        long delai = Math.min(RECONNECT_MAX_MS,
                RECONNECT_BASE_MS * (1L << Math.min(reconnectAttempts - 1, 6)));
        statusView.setText(cause + " — reconnexion… (" + reconnectAttempts + ")");
        statusView.setVisibility(View.VISIBLE);
        reconnectHandler.postDelayed(reconnectRunnable, delai);
    }

    /**
     * Bascule sur la source suivante de la même chaîne.
     *
     * La liste `versions` arrive DÉJÀ TRIÉE par qualité décroissante depuis le
     * JS (voir source-quality.js et groupChannels dans app.js) : avancer d'un
     * cran donne donc toujours une qualité inférieure ou égale, ce qui est ce
     * qu'on veut sur une ligne qui ne suit déjà pas. Inutile de refaire ici
     * l'analyse des noms de chaînes — elle est écrite et testée une seule
     * fois, côté JS.
     */
    private boolean basculerSource(String cause) {
        if (versions == null || versions.size() < 2) {
            return false;
        }
        sourcesEchouees.add(mediaUrl);
        int depart = -1;
        for (int i = 0; i < versions.size(); i++) {
            if (versions.get(i) != null && mediaUrl != null && mediaUrl.equals(versions.get(i).url)) {
                depart = i;
                break;
            }
        }
        for (int j = depart + 1; j < versions.size(); j++) {
            Channel cand = versions.get(j);
            if (cand == null || cand.url == null || cand.url.isEmpty()) {
                continue;
            }
            if (sourcesEchouees.contains(cand.url)) {
                continue;
            }
            statusView.setText(cause + " — bascule sur « " + cand.name + " »…");
            statusView.setVisibility(View.VISIBLE);
            // playUrl remet les compteurs à zéro : la nouvelle source a droit
            // à ses propres tentatives. Les sources déjà tombées, elles,
            // doivent survivre à cette remise à zéro (voir playUrl).
            playUrl(cand.url, cand.name);
            return true;
        }
        return false;
    }

    // ---------- Image figée, son qui continue ----------
    // Le réseau suit (le son arrive) mais le décodeur vidéo de la TV décroche :
    // aucune image n'est plus rendue alors que la lecture avance. Rien ne le
    // signalait — ni erreur, ni chargement. Contrôle chaque seconde du nombre
    // d'images rendues ; figé 3 s : on relance le décodage sur place (sans
    // reconnecter). 3 fois en 3 minutes : la TV ne suit pas cette source, on
    // bascule sur une version plus légère.
    private long dernierRendu = -1;
    private int secondesSansImage = 0;
    private final java.util.ArrayDeque<Long> gelsImage = new java.util.ArrayDeque<>();
    private final Runnable surveillanceImage = new Runnable() {
        @Override
        public void run() {
            verifierImage();
            uiHandler.postDelayed(this, 1000);
        }
    };

    private void verifierImage() {
        if (localPlayer == null || playerView.getPlayer() != localPlayer || !localPlayer.isPlaying() || isInPip()) {
            dernierRendu = -1;
            secondesSansImage = 0;
            return;
        }
        androidx.media3.exoplayer.DecoderCounters compteurs = localPlayer.getVideoDecoderCounters();
        if (compteurs == null) {
            return;   // pas de vidéo (radio) : rien à surveiller
        }
        compteurs.ensureUpdated();
        long rendu = compteurs.renderedOutputBufferCount;
        if (rendu != dernierRendu) {
            dernierRendu = rendu;
            secondesSansImage = 0;
            return;
        }
        if (++secondesSansImage < 3) {
            return;
        }
        dernierRendu = -1;
        secondesSansImage = 0;
        long maintenant = android.os.SystemClock.elapsedRealtime();
        gelsImage.add(maintenant);
        totalGelsImage++;
        while (!gelsImage.isEmpty() && maintenant - gelsImage.peekFirst() > 180000) {
            gelsImage.poll();
        }
        if (gelsImage.size() >= 3) {
            gelsImage.clear();
            if (basculerSource("L'image se fige (la TV ne suit pas cette source)")) {
                return;
            }
        }
        // Relance du décodage à la même position : vide les décodeurs, sans
        // recharger le flux.
        if (enDiffere) {
            allerA(positionDiffere());
            return;
        }
        localPlayer.seekTo(localPlayer.getCurrentPosition());
    }

    // true si les gels répétés ont fait basculer sur une autre source.
    private boolean compterGel() {
        if (versions == null || versions.size() < 2 || playerView.getPlayer() != localPlayer) {
            return false;
        }
        long maintenant = android.os.SystemClock.elapsedRealtime();
        gelsRecents.add(maintenant);
        totalGelsReseau++;
        while (!gelsRecents.isEmpty() && maintenant - gelsRecents.peekFirst() > FENETRE_GELS_MS) {
            gelsRecents.poll();
        }
        if (gelsRecents.size() < GELS_AVANT_BASCULE) {
            return false;
        }
        gelsRecents.clear();
        return basculerSource("L'image se fige trop souvent");
    }

    private void reconnectNow() {
        Player p = playerView == null ? null : playerView.getPlayer();
        if (p == null) {
            return;
        }
        // Sur un direct, reprendre à l'ancienne position n'a aucun sens : elle
        // est probablement sortie de la fenêtre que le serveur garde encore.
        // On repart du bord direct.
        if (enDiffere) {
            allerA(positionDiffere());
            return;
        }
        if (isLiveStream()) {
            p.seekToDefaultPosition();
        }
        p.prepare();
        p.setPlayWhenReady(true);
        timeoutHandler.removeCallbacks(timeoutRunnable);
        timeoutHandler.postDelayed(timeoutRunnable, LOAD_TIMEOUT_MS);
    }

    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    private final Runnable hideBannerRunnable = new Runnable() {
        @Override
        public void run() {
            fadeOut(banner);
        }
    };
    private final Runnable hideChromeRunnable = new Runnable() {
        @Override
        public void run() {
            hideChrome();
        }
    };
    private final Runnable hideProgBarRunnable = new Runnable() {
        @Override
        public void run() {
            fadeOut(progBar);
        }
    };
    private final Runnable numberRunnable = new Runnable() {
        @Override
        public void run() {
            String composed = numberBuffer.toString();
            numberBuffer.setLength(0);
            fadeOut(numberView);
            jumpToNumber(composed);
        }
    };

    // ---------- Son : mode normal / mode compatible ----------
    // Normal (ON, pas PREFER) : priorité au décodeur de la plateforme pour
    // l'audio AC3/E-AC3/DTS/TrueHD. Sur un boîtier/TV relié en HDMI ARC/eARC
    // à un ampli ou une barre de son compatible, la plateforme relaie le flux
    // original en passthrough (bitstream) — la meilleure qualité possible.
    //
    // Compatible : certaines TV annoncent savoir recevoir ce bitstream sans
    // savoir le jouer sur leurs haut-parleurs, ou n'ont aucun décodeur pour la
    // piste : image sans son (constaté sur Canal+, son Dolby). Ici le son est
    // décodé par l'appli (extension FFmpeg, native/decoder-ffmpeg, en
    // priorité) et envoyé en PCM simple, sans passthrough : compris partout.
    // Activé tout seul quand le défaut se voit (piste audio illisible, erreur
    // audio), à la main sinon (menu ⚙️ « Pas de son ? »). Choix mémorisé.
    private boolean autoAudioTente = false;

    private boolean audioCompat() {
        return getSharedPreferences("player", MODE_PRIVATE).getBoolean("audioCompat", false);
    }

    // ---------- Volume égal et décalage du son (menu ⚙️) ----------
    private static final int DECALAGE_MAX_MS = 1000;
    private static final int DECALAGE_PAS_MS = 50;
    private SonDecale sonDecale;

    private boolean volumeEgal() {
        return getSharedPreferences("player", MODE_PRIVATE).getBoolean("volumeEgal", false);
    }

    private void setVolumeEgal(boolean on) {
        getSharedPreferences("player", MODE_PRIVATE).edit().putBoolean("volumeEgal", on).apply();
        reconstruireLecteur();
        Toast.makeText(this, on ? "Volume égal entre les chaînes activé" : "Volume d'origine", Toast.LENGTH_LONG).show();
    }

    // Réglage de la chaîne (par son nom : les adresses changent et portent les
    // identifiants), sinon celui de toutes les chaînes.
    private android.content.SharedPreferences decalages() {
        return getSharedPreferences("decalages", MODE_PRIVATE);
    }

    private int decalageSon() {
        return decalages().getInt("c:" + mediaTitle, decalages().getInt("toutes", 0));
    }

    private static String texteDecalage(int ms) {
        return ms == 0 ? "aucun" : "son " + (ms < 0 ? "avancé" : "retardé") + " de " + Math.abs(ms) + " ms";
    }

    private void regleDecalage(int ms, boolean toutes) {
        ms = Math.max(-DECALAGE_MAX_MS, Math.min(DECALAGE_MAX_MS, ms));
        android.content.SharedPreferences.Editor e = decalages().edit();
        if (toutes) {
            e.clear().putInt("toutes", ms);
        } else {
            e.putInt("c:" + mediaTitle, ms);
        }
        e.apply();
        if (sonDecale != null) {
            sonDecale.regler(ms);
        }
    }

    private android.widget.Button boutonDecalage(android.view.ViewGroup rangee, String texte, final Runnable action) {
        android.widget.Button b = new android.widget.Button(this);
        b.setText(texte);
        b.setAllCaps(false);
        b.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                action.run();
            }
        });
        rangee.addView(b, new android.widget.LinearLayout.LayoutParams(0,
                android.view.ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        return b;
    }

    // En bas de l'écran, sans voile : il faut voir les lèvres pour régler.
    private void montrerDecalage() {
        int marge = Math.round(16 * getResources().getDisplayMetrics().density);
        android.widget.LinearLayout colonne = new android.widget.LinearLayout(this);
        colonne.setOrientation(android.widget.LinearLayout.VERTICAL);
        colonne.setPadding(marge, marge / 2, marge, 0);
        final TextView valeur = new TextView(this);
        valeur.setTextSize(18);
        valeur.setGravity(android.view.Gravity.CENTER);
        colonne.addView(valeur);
        final Runnable montrer = new Runnable() {
            @Override
            public void run() {
                valeur.setText("Décalage : " + texteDecalage(decalageSon()));
            }
        };
        android.widget.LinearLayout haut = new android.widget.LinearLayout(this);
        android.widget.LinearLayout bas = new android.widget.LinearLayout(this);
        colonne.addView(haut);
        colonne.addView(bas);
        final android.widget.Button premier = boutonDecalage(haut, "◀ Avancer le son", new Runnable() {
            @Override
            public void run() {
                regleDecalage(decalageSon() - DECALAGE_PAS_MS, false);
                montrer.run();
            }
        });
        boutonDecalage(haut, "Retarder le son ▶", new Runnable() {
            @Override
            public void run() {
                regleDecalage(decalageSon() + DECALAGE_PAS_MS, false);
                montrer.run();
            }
        });
        boutonDecalage(bas, "Remettre à zéro", new Runnable() {
            @Override
            public void run() {
                regleDecalage(0, false);
                montrer.run();
            }
        });
        boutonDecalage(bas, "Garder pour toutes les chaînes", new Runnable() {
            @Override
            public void run() {
                regleDecalage(decalageSon(), true);
                Toast.makeText(NativePlayerActivity.this, "Décalage appliqué à toutes les chaînes", Toast.LENGTH_SHORT).show();
            }
        });
        montrer.run();
        AlertDialog dialog = new AlertDialog.Builder(this).setView(colonne).setPositiveButton("Fermer", null).create();
        trackDialog(dialog);
        if (dialog.getWindow() != null) {
            dialog.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            dialog.getWindow().setGravity(android.view.Gravity.BOTTOM);
        }
        dialog.show();
        premier.requestFocus();
        hideChrome();
    }

    // ---------- Arrêt automatique (menu ⚙️) ----------
    private static final long MINUTE_MS = 60000;
    volatile long finEmissionMs = 0;
    private boolean sommeilAverti = false;
    private boolean messageSommeil = false;
    private final Runnable sommeilRunnable = new Runnable() {
        @Override
        public void run() {
            verifierSommeil();
        }
    };

    private static long sommeilReste() {
        return NativePlayerPlugin.sommeilA == 0 ? 0
                : NativePlayerPlugin.sommeilA - android.os.SystemClock.elapsedRealtime();
    }

    private void programmerSommeil(long dansMs) {
        NativePlayerPlugin.sommeilA = dansMs <= 0 ? 0 : android.os.SystemClock.elapsedRealtime() + dansMs;
        sommeilAverti = false;
        if (messageSommeil) {
            fermerRappel();
        }
        verifierSommeil();
        Toast.makeText(this, dansMs <= 0 ? "Arrêt automatique annulé"
                : "Arrêt automatique à " + heureCourte(System.currentTimeMillis() + dansMs), Toast.LENGTH_LONG).show();
    }

    private static String heureCourte(long ms) {
        return new java.text.SimpleDateFormat("HH:mm", java.util.Locale.FRANCE).format(new java.util.Date(ms));
    }

    private void verifierSommeil() {
        uiHandler.removeCallbacks(sommeilRunnable);
        if (NativePlayerPlugin.sommeilA == 0) {
            return;
        }
        long reste = sommeilReste();
        if (reste <= 0) {
            arreterPourSommeil();
            return;
        }
        // Un rappel d'émission à l'écran passe d'abord : avertir au tour suivant.
        if (reste <= MINUTE_MS && !sommeilAverti && visible && !isInPip() && rappelUrl == null) {
            sommeilAverti = true;
            afficherMessage("🌙 Arrêt dans une minute\\n"
                    + (surTelevision() ? "OK pour continuer 30 min    Retour pour ignorer" : "Toucher pour continuer 30 min"), reste);
            messageSommeil = true;
        }
        uiHandler.postDelayed(sommeilRunnable, Math.max(200, Math.min(reste, 5000)));
    }

    private void arreterPourSommeil() {
        NativePlayerPlugin.sommeilA = 0;
        fermerRappel();
        if (fondSonoreActif) {
            fondSonoreActif = false;
            try {
                Intent stop = new Intent(this, RadioPlaybackService.class);
                stop.setAction(RadioPlaybackService.ACTION_STOP);
                startService(stop);
            } catch (Exception e) {
                // déjà arrêté
            }
        }
        if (castPlayer != null && playerView.getPlayer() == castPlayer) {
            castPlayer.setPlayWhenReady(false);
        }
        finish();
    }

    private void choisirSommeil() {
        final List<String> labels = new ArrayList<>();
        final List<Long> durees = new ArrayList<>();
        for (int min : new int[] {30, 60, 90, 120}) {
            labels.add("Dans " + min + " minutes");
            durees.add(min * MINUTE_MS);
        }
        // Deux minutes de marge : le guide n'est pas à la seconde près.
        long fin = finEmissionMs + 2 * MINUTE_MS - System.currentTimeMillis();
        if (isLive && finEmissionMs > 0 && fin > 2 * MINUTE_MS) {
            labels.add(0, "À la fin de l'émission (" + heureCourte(finEmissionMs) + ")");
            durees.add(0, fin);
        }
        if (NativePlayerPlugin.sommeilA != 0) {
            labels.add("Annuler l'arrêt automatique");
            durees.add(0L);
        }
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("Arrêt automatique")
                .setItems(labels.toArray(new String[0]), new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface d, int which) {
                        programmerSommeil(durees.get(which));
                    }
                }).create();
        trackDialog(dialog);
        dialog.show();
    }

    private static final int DEPART_HLS_MS = 1500;
    private static final int DEPART_TS_MS = 2500;
    private static final int APRES_GEL_MS = 6000;
    private static final int APRES_GELS_MS = 15000;
    // Lus par le fil de lecture d'ExoPlayer.
    private volatile int gelsChaine = 0;
    private volatile boolean fluxHls = false;

    private static boolean estHls(String url) {
        return url != null && url.toLowerCase(java.util.Locale.ROOT).contains(".m3u8");
    }

    private ExoPlayer buildLocalPlayer() {
        boolean compat = audioCompat();
        final boolean egal = volumeEgal();
        // Volume égal : comme en mode compatible, le son doit être décodé ici ;
        // un Dolby envoyé tel quel à la TV ne peut pas être mesuré ni corrigé.
        final boolean pcm = compat || egal;
        DefaultRenderersFactory renderersFactory = new DefaultRenderersFactory(this) {
            @Override
            protected androidx.media3.exoplayer.audio.AudioSink buildAudioSink(
                    android.content.Context context, boolean enableFloatOutput,
                    boolean enableAudioTrackPlaybackParams) {
                androidx.media3.exoplayer.audio.AudioSink sortie;
                if (pcm) {
                    androidx.media3.exoplayer.audio.DefaultAudioSink.Builder b =
                            new androidx.media3.exoplayer.audio.DefaultAudioSink.Builder(context)
                                    .setAudioCapabilities(
                                            androidx.media3.exoplayer.audio.AudioCapabilities.DEFAULT_AUDIO_CAPABILITIES)
                                    .setEnableFloatOutput(enableFloatOutput)
                                    .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams);
                    if (egal) {
                        b.setAudioProcessors(new androidx.media3.common.audio.AudioProcessor[] {new SonEgal()});
                    }
                    sortie = b.build();
                } else {
                    sortie = super.buildAudioSink(context, enableFloatOutput, enableAudioTrackPlaybackParams);
                }
                if (sortie == null) {
                    return null;
                }
                sonDecale = new SonDecale(sortie);
                sonDecale.regler(decalageSon());
                return sonDecale;
            }
        };
        // Décodeur matériel qui échoue à s'initialiser : essayer le suivant
        // (logiciel) plutôt que d'abandonner la lecture.
        renderersFactory.setEnableDecoderFallback(true);
        renderersFactory.setExtensionRendererMode(compat
                ? DefaultRenderersFactory.EXTENSION_RENDERER_MODE_PREFER
                : DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON);

        // Tampon plus généreux qu'en réglages par défaut : priorité à la
        // stabilité sur un débit faible/instable plutôt qu'au démarrage
        // rapide. La sélection adaptative de piste (ABR) reste celle
        // d'ExoPlayer par défaut pour les sources HLS/DASH multi-débits.
        //
        // Direct : l'image d'abord. Attendre 8 s de réserve avant de la montrer
        // rendait chaque changement de chaîne interminable (constaté sur le
        // Player POP : chaînes quittées avant même de s'afficher). En HLS la
        // réserve se remplit toute seule derrière, le serveur gardant les
        // dernières dizaines de secondes ; en TS brut elle arrive au rythme de
        // la lecture, d'où un départ un peu plus prudent. La marge ne revient
        // que pour une chaîne qui gèle vraiment : 6 s après un premier gel,
        // 15 s à partir du deuxième.
        androidx.media3.exoplayer.LoadControl loadControl = new DefaultLoadControl(
                new androidx.media3.exoplayer.upstream.DefaultAllocator(true, C.DEFAULT_BUFFER_SEGMENT_SIZE),
                30000, isLive ? 120000 : 90000, isLive ? DEPART_TS_MS : 2500, isLive ? APRES_GEL_MS : 15000,
                DefaultLoadControl.DEFAULT_TARGET_BUFFER_BYTES, true, 0, false) {
            @Override
            public boolean shouldStartPlayback(Parameters p) {
                if (isLive) {
                    long reserveMs = p.bufferedDurationUs / 1000;
                    if (p.rebuffering && gelsChaine >= 2) {
                        return reserveMs >= APRES_GELS_MS;
                    }
                    if (!p.rebuffering && fluxHls) {
                        return reserveMs >= DEPART_HLS_MS;
                    }
                }
                return super.shouldStartPlayback(p);
            }
        };
        // WAKE_MODE_NETWORK : verrou wifi « haute performance » tenu pendant
        // la lecture. Sans lui, beaucoup de TV et boîtiers mettent leur puce
        // wifi en économie d'énergie quand rien ne touche l'écran : débit en
        // dents de scie, réserve qui fond, image figée.
        ExoPlayer joueur = new ExoPlayer.Builder(this, renderersFactory)
                .setLoadControl(loadControl)
                .setMediaSourceFactory(new FabriqueSources(this))
                .setWakeMode(C.WAKE_MODE_NETWORK)
                .build();
        if (frequenceImage != null) {
            frequenceImage.nouvelle();
            joueur.setVideoFrameMetadataListener(frequenceImage);
        }
        joueur.addAnalyticsListener(new androidx.media3.exoplayer.analytics.AnalyticsListener() {
            @Override
            public void onVideoDecoderInitialized(EventTime eventTime, String decoderName,
                    long initializedTimestampMs, long initializationDurationMs) {
                decodeurVideo = decoderName;
            }

            @Override
            public void onAudioDecoderInitialized(EventTime eventTime, String decoderName,
                    long initializedTimestampMs, long initializationDurationMs) {
                decodeurAudio = decoderName;
            }
        });
        return joueur;
    }

    // ---------- Diagnostic à l'écran (menu ⚙️) ----------
    // Pour trouver la cause d'une image qui se fige sans questionnaire :
    // réserve (s'effondre → réseau/serveur), images perdues (montent → la TV
    // ne suit pas le décodage), débit, formats et décodeurs réellement
    // utilisés, nombre de gels réseau et image depuis l'ouverture.
    private String decodeurVideo = "";
    private String decodeurAudio = "";
    private int totalGelsReseau = 0;
    private int totalGelsImage = 0;
    private TextView diagView;
    private final Runnable diagRunnable = new Runnable() {
        @Override
        public void run() {
            majDiagnostic();
            uiHandler.postDelayed(this, 1000);
        }
    };

    private boolean diagActif() {
        return getSharedPreferences("player", MODE_PRIVATE).getBoolean("diag", false);
    }

    private void setDiagnostic(boolean on) {
        getSharedPreferences("player", MODE_PRIVATE).edit().putBoolean("diag", on).apply();
        appliquerDiagnostic();
    }

    private void appliquerDiagnostic() {
        uiHandler.removeCallbacks(diagRunnable);
        if (!diagActif()) {
            if (diagView != null) {
                diagView.setVisibility(View.GONE);
            }
            return;
        }
        if (diagView == null) {
            android.view.ViewGroup racine = findViewById(R.id.playerRoot);
            float d = getResources().getDisplayMetrics().density;
            diagView = new TextView(this);
            diagView.setTextColor(0xFFFFFFFF);
            diagView.setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 12);
            diagView.setTypeface(android.graphics.Typeface.MONOSPACE);
            diagView.setBackgroundColor(0xB0000000);
            int pad = Math.round(8 * d);
            diagView.setPadding(pad, pad, pad, pad);
            android.widget.RelativeLayout.LayoutParams lp = new android.widget.RelativeLayout.LayoutParams(
                    android.view.ViewGroup.LayoutParams.WRAP_CONTENT, android.view.ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.addRule(android.widget.RelativeLayout.ALIGN_PARENT_START);
            lp.addRule(android.widget.RelativeLayout.ALIGN_PARENT_TOP);
            lp.setMargins(Math.round(32 * d), Math.round(80 * d), 0, 0);
            racine.addView(diagView, lp);
        }
        diagView.setVisibility(View.VISIBLE);
        majDiagnostic();
        uiHandler.postDelayed(diagRunnable, 1000);
    }

    private void majDiagnostic() {
        if (diagView == null || localPlayer == null) {
            return;
        }
        StringBuilder t = new StringBuilder();
        java.util.Locale fr = java.util.Locale.FRANCE;
        Player p = playerView.getPlayer();
        if (p != localPlayer) {
            diagView.setText("Diagnostic : lecture sur un autre appareil (Chromecast)");
            return;
        }
        long reserve = Math.max(0, localPlayer.getBufferedPosition() - localPlayer.getCurrentPosition());
        t.append(String.format(fr, "Réserve      : %.1f s%n", reserve / 1000.0));
        long debit = androidx.media3.exoplayer.upstream.DefaultBandwidthMeter
                .getSingletonInstance(this).getBitrateEstimate();
        t.append(String.format(fr, "Débit        : %.1f Mb/s%n", debit / 1_000_000.0));
        Format v = localPlayer.getVideoFormat();
        if (v != null) {
            t.append(String.format(fr, "Vidéo        : %dx%d %s %s%n", v.width, v.height,
                    v.frameRate > 0 ? String.format(fr, "%.0f i/s", v.frameRate) : "",
                    v.sampleMimeType == null ? "" : v.sampleMimeType.replace("video/", "")));
            if (v.bitrate > 0) {
                t.append(String.format(fr, "Débit vidéo  : %.1f Mb/s%n", v.bitrate / 1_000_000.0));
            }
        }
        t.append("Décodeur vid.: ").append(decodeurVideo.isEmpty() ? "—" : decodeurVideo).append('\\n');
        androidx.media3.exoplayer.DecoderCounters c = localPlayer.getVideoDecoderCounters();
        if (c != null) {
            c.ensureUpdated();
            t.append(String.format(fr, "Images       : %d affichées, %d perdues, %d sautées%n",
                    c.renderedOutputBufferCount, c.droppedBufferCount, c.skippedOutputBufferCount));
        }
        Format a = localPlayer.getAudioFormat();
        if (a != null) {
            t.append(String.format(fr, "Audio        : %s %d Hz %d can.%n", nomCodec(a.sampleMimeType),
                    a.sampleRate, a.channelCount));
        } else {
            t.append("Audio        : aucune piste\\n");
        }
        t.append("Décodeur aud.: ").append(decodeurAudio.isEmpty() ? "—" : decodeurAudio).append('\\n');
        t.append(String.format(fr, "Gels         : %d réseau, %d image%n", totalGelsReseau, totalGelsImage));
        t.append("Source       : ").append(mediaTitle);
        diagView.setText(t.toString());
    }

    // ---------- Flux sans piste audio détectée (Canal+) ----------
    // Certains serveurs IPTV décrivent leurs flux HLS en ne déclarant que le
    // codec vidéo (CODECS="avc1…") alors que le son est bien dans les
    // segments. ExoPlayer les croit sur parole et n'expose aucune piste audio
    // (image sans son, menu ⚙️ sans ligne « Audio ») ; hls.js, lui, joue le
    // son. On retire cette déclaration incomplète : ExoPlayer découvre alors
    // les pistes dans les segments eux-mêmes.
    private static final class ParseurHlsTolerant
            implements androidx.media3.exoplayer.hls.playlist.HlsPlaylistParserFactory {
        private final androidx.media3.exoplayer.hls.playlist.HlsPlaylistParserFactory base =
                new androidx.media3.exoplayer.hls.playlist.DefaultHlsPlaylistParserFactory();

        @Override
        public androidx.media3.exoplayer.upstream.ParsingLoadable.Parser<
                androidx.media3.exoplayer.hls.playlist.HlsPlaylist> createPlaylistParser() {
            return corrigeant(base.createPlaylistParser());
        }

        @Override
        public androidx.media3.exoplayer.upstream.ParsingLoadable.Parser<
                androidx.media3.exoplayer.hls.playlist.HlsPlaylist> createPlaylistParser(
                androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist multivariantPlaylist,
                @androidx.annotation.Nullable androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist previousMediaPlaylist) {
            return corrigeant(base.createPlaylistParser(multivariantPlaylist, previousMediaPlaylist));
        }

        private static androidx.media3.exoplayer.upstream.ParsingLoadable.Parser<
                androidx.media3.exoplayer.hls.playlist.HlsPlaylist> corrigeant(
                final androidx.media3.exoplayer.upstream.ParsingLoadable.Parser<
                        androidx.media3.exoplayer.hls.playlist.HlsPlaylist> parser) {
            return new androidx.media3.exoplayer.upstream.ParsingLoadable.Parser<
                    androidx.media3.exoplayer.hls.playlist.HlsPlaylist>() {
                @Override
                public androidx.media3.exoplayer.hls.playlist.HlsPlaylist parse(
                        android.net.Uri uri, java.io.InputStream inputStream) throws java.io.IOException {
                    return sansCodecsIncomplets(parser.parse(uri, inputStream));
                }
            };
        }

        private static androidx.media3.exoplayer.hls.playlist.HlsPlaylist sansCodecsIncomplets(
                androidx.media3.exoplayer.hls.playlist.HlsPlaylist playlist) {
            if (!(playlist instanceof androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist)) {
                return playlist;
            }
            androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist mv =
                    (androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist) playlist;
            // Son déclaré à part (pistes audio alternatives) : rien à corriger.
            if (!mv.audios.isEmpty()) {
                return playlist;
            }
            boolean modifie = false;
            List<androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist.Variant> variantes = new ArrayList<>();
            for (androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist.Variant v : mv.variants) {
                String codecs = v.format.codecs;
                if (codecs != null
                        && androidx.media3.common.util.Util.getCodecCountOfType(codecs, C.TRACK_TYPE_AUDIO) == 0) {
                    variantes.add(new androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist.Variant(
                            v.url, v.format.buildUpon().setCodecs(null).build(),
                            v.videoGroupId, v.audioGroupId, v.subtitleGroupId, v.captionGroupId));
                    modifie = true;
                } else {
                    variantes.add(v);
                }
            }
            if (!modifie) {
                return playlist;
            }
            return new androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist(
                    mv.baseUri, mv.tags, variantes, mv.videos, mv.audios, mv.subtitles,
                    mv.closedCaptions, mv.muxedAudioFormat, mv.muxedCaptionFormats,
                    mv.hasIndependentSegments, mv.variableDefinitions, mv.sessionKeyDrmInitData);
        }
    }

    // Un segment ou une playlist qui échoue est retenté plus souvent et plus
    // vite qu'avec les réglages par défaut (3 essais, attente croissante
    // jusqu'à 5 s) : les serveurs IPTV refusent ou perdent ponctuellement une
    // requête, et chaque échec définitif se payait d'une reconnexion
    // complète, image figée. 6 essais, 0,5 s puis 1 s, 2 s… plafonné à 3 s.
    // Les erreurs HTTP « définitives » (404, 403…) restent réessayées : sur
    // un direct IPTV, un segment absent l'est souvent pour une seconde.
    private static final class TentativesIptv extends androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy {
        TentativesIptv() {
            super(6);
        }

        @Override
        public long getRetryDelayMsFor(LoadErrorInfo info) {
            if (info.errorCount > 6) {
                return C.TIME_UNSET;
            }
            Throwable e = info.exception;
            if (e instanceof androidx.media3.common.ParserException
                    || e instanceof java.io.FileNotFoundException
                    || e instanceof androidx.media3.exoplayer.upstream.Loader.UnexpectedLoaderException) {
                return C.TIME_UNSET;
            }
            return Math.min(500L << Math.min(info.errorCount - 1, 3), 3000L);
        }
    }

    // HLS par le parseur tolérant ci-dessus, le reste comme avant. Flux TS :
    // pistes DTS « HDMV » (type 0x82) acceptées, ignorées par défaut.
    private static final class FabriqueSources implements androidx.media3.exoplayer.source.MediaSource.Factory {
        private final androidx.media3.exoplayer.source.DefaultMediaSourceFactory defaut;
        private final androidx.media3.exoplayer.hls.HlsMediaSource.Factory hls;
        private final androidx.media3.extractor.DefaultExtractorsFactory extracteurs;

        FabriqueSources(android.content.Context context) {
            // Délais réseau élargis : un serveur IPTV qui marque une pause de
            // quelques secondes ne doit pas faire échouer la lecture (puis
            // reconnecter, ce qui fige l'image bien plus longtemps). Redirection
            // http→https suivie (adresses de secours des fournisseurs).
            androidx.media3.datasource.DefaultHttpDataSource.Factory http =
                    new androidx.media3.datasource.DefaultHttpDataSource.Factory()
                            .setConnectTimeoutMs(12000)
                            .setReadTimeoutMs(20000)
                            .setAllowCrossProtocolRedirects(true);
            androidx.media3.datasource.DataSource.Factory donnees =
                    new androidx.media3.datasource.DefaultDataSource.Factory(context, http);
            extracteurs =
                    new androidx.media3.extractor.DefaultExtractorsFactory().setTsExtractorFlags(
                            androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory.FLAG_ENABLE_HDMV_DTS_AUDIO_STREAMS);
            defaut = new androidx.media3.exoplayer.source.DefaultMediaSourceFactory(donnees, extracteurs);
            hls = new androidx.media3.exoplayer.hls.HlsMediaSource.Factory(donnees)
                    .setPlaylistParserFactory(new ParseurHlsTolerant());
            defaut.setLoadErrorHandlingPolicy(new TentativesIptv());
            hls.setLoadErrorHandlingPolicy(new TentativesIptv());
        }

        @Override
        public androidx.media3.exoplayer.source.MediaSource.Factory setDrmSessionManagerProvider(
                androidx.media3.exoplayer.drm.DrmSessionManagerProvider provider) {
            defaut.setDrmSessionManagerProvider(provider);
            hls.setDrmSessionManagerProvider(provider);
            return this;
        }

        @Override
        public androidx.media3.exoplayer.source.MediaSource.Factory setLoadErrorHandlingPolicy(
                androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy policy) {
            defaut.setLoadErrorHandlingPolicy(policy);
            hls.setLoadErrorHandlingPolicy(policy);
            return this;
        }

        @Override
        public int[] getSupportedTypes() {
            return defaut.getSupportedTypes();
        }

        @Override
        public androidx.media3.exoplayer.source.MediaSource createMediaSource(MediaItem mediaItem) {
            MediaItem.LocalConfiguration local = mediaItem.localConfiguration;
            DirectDiffere differe = differeCourant;
            if (local != null && differe != null && SourceDifferee.SCHEMA.equals(local.uri.getScheme())) {
                return new androidx.media3.exoplayer.source.ProgressiveMediaSource.Factory(
                        SourceDifferee.fabrique(differe), extracteurs)
                        // Aucun nouvel essai interne : il repartirait du début
                        // de l'extrait. reconnectNow() reprend, lui, à l'instant.
                        .setLoadErrorHandlingPolicy(
                                new androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy(0))
                        .createMediaSource(mediaItem);
            }
            if (local != null && androidx.media3.common.util.Util.inferContentTypeForUriAndMimeType(
                    local.uri, local.mimeType) == C.CONTENT_TYPE_HLS) {
                return hls.createMediaSource(mediaItem);
            }
            return defaut.createMediaSource(mediaItem);
        }
    }

    private void reconstruireLecteur() {
        arreterDiffere();
        ExoPlayer ancien = localPlayer;
        boolean actif = playerView.getPlayer() == ancien;
        localPlayer = buildLocalPlayer();
        if (actif) {
            switchPlayer(localPlayer);
        }
        ancien.release();
    }

    // Reconstruit le lecteur local avec le nouveau mode, sur la même chaîne.
    private void setAudioCompat(boolean on, boolean auto) {
        getSharedPreferences("player", MODE_PRIVATE).edit().putBoolean("audioCompat", on).apply();
        reconstruireLecteur();
        Toast.makeText(this, on
                ? (auto ? "Pas de son détecté : décodage du son par l'appli activé" : "Mode audio compatible activé")
                : "Mode audio normal", Toast.LENGTH_LONG).show();
    }

    // Une piste audio existe mais aucune n'est lisible ici : bascule une fois.
    private void verifierSon(Tracks tracks) {
        if (playerView.getPlayer() != localPlayer) {
            return;
        }
        boolean audioPresent = false;
        boolean audioLisible = false;
        boolean videoPresente = false;
        for (Tracks.Group group : tracks.getGroups()) {
            if (group.getType() == C.TRACK_TYPE_AUDIO && group.length > 0) {
                audioPresent = true;
                if (group.isSupported()) {
                    audioLisible = true;
                }
            } else if (group.getType() == C.TRACK_TYPE_VIDEO && group.length > 0) {
                videoPresente = true;
            }
        }
        // Chaîne en direct avec image mais sans aucune piste son (constaté :
        // Canal+ FHD chez un fournisseur, alors que la HD a du son) : autre
        // source, une fois.
        if (isLive && videoPresente && !audioPresent && !sonBasculeTente) {
            sonBasculeTente = true;
            basculerSource("Pas de son sur cette source");
            return;
        }
        if (!audioPresent || audioLisible) {
            return;
        }
        if (!autoAudioTente && !audioCompat()) {
            autoAudioTente = true;
            setAudioCompat(true, true);
            return;
        }
        // Même décodé par l'appli, le son de cette source reste illisible :
        // une autre version de la chaîne a peut-être un son ordinaire.
        if (!sonBasculeTente) {
            sonBasculeTente = true;
            basculerSource("Pas de son lisible sur cette source");
        }
    }

    // Le serveur IPTV a répondu par un code d'erreur HTTP : on le traduit,
    // au lieu du seul « ERROR_CODE_IO_BAD_HTTP_STATUS » qui ne dit pas quoi
    // faire.
    // Mêmes phrases que www/erreurs.js (lecteur web), pour que l'utilisateur
    // lise la même chose quel que soit le lecteur.
    private String causeLisible(PlaybackException error) {
        if (!reseauDisponible()) {
            return "Pas de connexion internet sur cet appareil (wifi coupé ?)";
        }
        Throwable t = error;
        while (t != null && !(t instanceof androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException)) {
            t = t.getCause();
        }
        if (t == null) {
            switch (error.errorCode) {
                case PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED:
                    return "Serveur du fournisseur injoignable (chaîne hors service, ou adresse du serveur changée ?)";
                case PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT:
                    return "Le serveur du fournisseur ne répond pas (trop lent ou surchargé)";
                case PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED:
                case PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED:
                case PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED:
                case PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED:
                    return "Le fournisseur n'envoie pas de vidéo pour cette chaîne (lien mort, ou abonnement expiré ?)";
                case PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED:
                case PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES:
                    return "Format trop lourd pour cet appareil (4K/HEVC ?) : essaie une version HD ou SD de la chaîne";
                default:
                    return "Lecture interrompue (" + error.getErrorCodeName() + ")";
            }
        }
        int code = ((androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) t).responseCode;
        if (code == 401) {
            return "Identifiants refusés par le fournisseur : abonnement expiré ou mot de passe changé ?";
        } else if (code == 403 || code == 429 || code == 456 || code == 458 || code == 509) {
            return "Le fournisseur refuse la connexion : l'abonnement est déjà utilisé sur un autre appareil "
                    + "(arrête la lecture ailleurs) ou il a expiré";
        } else if (code == 404 || code == 410) {
            return "Chaîne introuvable chez le fournisseur : elle a changé d'adresse ou n'existe plus "
                    + "(recharge la playlist dans Réglages)";
        } else if (code >= 500) {
            return "Serveur du fournisseur en panne ou surchargé : réessaie dans quelques minutes";
        }
        return "Le fournisseur a répondu par une erreur (" + code + ")";
    }

    private boolean reseauDisponible() {
        try {
            android.net.ConnectivityManager cm =
                    (android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) {
                return true;
            }
            android.net.NetworkInfo ni = cm.getActiveNetworkInfo();
            return ni != null && ni.isConnected();
        } catch (Exception e) {
            return true;   // dans le doute, on ne dit pas « pas de réseau »
        }
    }

    private static String nomCodec(String mime) {
        if (mime == null) {
            return "format inconnu";
        }
        switch (mime) {
            case MimeTypes.AUDIO_AAC: return "AAC";
            case MimeTypes.AUDIO_MPEG: return "MP3";
            case MimeTypes.AUDIO_MPEG_L1: return "MP1";
            case MimeTypes.AUDIO_MPEG_L2: return "MP2";
            case MimeTypes.AUDIO_AC3: return "Dolby AC3";
            case MimeTypes.AUDIO_E_AC3: return "Dolby E-AC3";
            case MimeTypes.AUDIO_E_AC3_JOC: return "Dolby Atmos";
            case MimeTypes.AUDIO_AC4: return "Dolby AC4";
            case MimeTypes.AUDIO_DTS: return "DTS";
            case MimeTypes.AUDIO_DTS_HD: return "DTS-HD";
            case MimeTypes.AUDIO_TRUEHD: return "TrueHD";
            case MimeTypes.AUDIO_OPUS: return "Opus";
            default: return mime.replace("audio/", "");
        }
    }

    private static boolean erreurAudio(PlaybackException error) {
        int c = error.errorCode;
        return c == PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED
                || c == PlaybackException.ERROR_CODE_AUDIO_TRACK_WRITE_FAILED
                || c == PlaybackException.ERROR_CODE_DECODER_INIT_FAILED
                || c == PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED
                || c == PlaybackException.ERROR_CODE_DECODING_FAILED
                || c == PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED
                || c == PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES;
    }

    private final Player.Listener playerListener = new Player.Listener() {
        @Override
        public void onTracksChanged(Tracks tracks) {
            verifierSon(tracks);
        }

        @Override
        public void onPlayerError(PlaybackException error) {
            timeoutHandler.removeCallbacks(timeoutRunnable);
            // Cas courant et bénin du direct : le lecteur a pris du retard et
            // la position demandée est sortie de la fenêtre encore disponible
            // côté serveur. Repartir du bord suffit, sans compter un échec —
            // sinon quelques décrochages normaux épuiseraient les tentatives.
            if (error.errorCode == PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW) {
                reconnectNow();
                return;
            }
            // Décodeur ou sortie audio en échec : on retente une fois avec le
            // son décodé par l'appli plutôt que de reconnecter à l'identique.
            if (erreurAudio(error) && !autoAudioTente && !audioCompat()
                    && playerView.getPlayer() == localPlayer) {
                autoAudioTente = true;
                setAudioCompat(true, true);
                return;
            }
            scheduleReconnect(causeLisible(error));
        }

        @Override
        public void onPlaybackStateChanged(int state) {
            if (state == Player.STATE_READY) {
                timeoutHandler.removeCallbacks(timeoutRunnable);
                cancelRecovery();
                reconnectAttempts = 0;   // l'image est revenue : on repart de zéro
                everReady = true;
                statusView.setVisibility(View.GONE);
            } else if (state == Player.STATE_BUFFERING) {
                if (everReady && !userPaused && !enDiffere) {
                    gelsChaine++;
                }
                // En différé, chaque saut recharge : ce n'est pas un gel.
                if (everReady && !userPaused && !enDiffere && compterGel()) {
                    return;
                }
                reconnectHandler.removeCallbacks(stallRunnable);
                if (!userPaused) {
                    reconnectHandler.postDelayed(stallRunnable, STALL_TIMEOUT_MS);
                }
            } else if (state == Player.STATE_ENDED) {
                // Un direct ne « se termine » pas : c'est la source qui a
                // lâché. Un film, si — celui-là on le laisse finir.
                if (isLiveStream()) {
                    scheduleReconnect("Flux terminé par la source");
                } else if (channelIndex >= 0 && channelIndex + 1 < channels.size()) {
                    // Série : la page envoie la liste des épisodes (channels,
                    // inutilisée pour zapper hors direct). Épisode suivant
                    // après un court décompte, annulable par Retour.
                    statusView.setText("Épisode suivant dans 5 s : " + channels.get(channelIndex + 1).name);
                    statusView.setVisibility(View.VISIBLE);
                    uiHandler.removeCallbacks(episodeSuivantRunnable);
                    uiHandler.postDelayed(episodeSuivantRunnable, 5000);
                }
            }
        }

        @Override
        public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
            // Distinguer la pause VOULUE (touche Pause) de l'arrêt SUBI : sans
            // ça, la reprise automatique redémarrerait la chaîne juste après
            // que l'utilisateur l'a mise en pause.
            if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST) {
                userPaused = !playWhenReady;
                if (userPaused) {
                    cancelRecovery();
                    statusView.setVisibility(View.GONE);
                    // Pause voulue d'un direct : la suite est enregistrée.
                    if (!arretSysteme && everReady && !enDiffere) {
                        demarrerDiffere(0, false);
                    }
                } else if (differe != null && !enDiffere && !differeAuto) {
                    // Lecture redemandée avant la première image enregistrée.
                    revenirAuDirect();
                }
                majDiffere();
            }
        }
    };

    // Certaines télévisions (notamment plus anciennes) recadrent
    // (« overscan ») quelques pourcents de l'image sur les bords, coupant
    // les informations du contrôleur de lecture intégré d'ExoPlayer
    // (position/durée en bas de l'écran) et nos propres bandeaux (titre,
    // zapping, numéro de chaîne, programme en cours) — constaté sur une TV
    // branchée à un boîtier Android TV. Android ne peut pas savoir si LA TV
    // fait de l'overscan ; on applique donc, uniquement en mode TV, une marge
    // de sécurité aux seuls éléments d'habillage. La vidéo, elle, garde tout
    // l'écran : une marge sur le conteneur racine la réduisait aussi, et
    // laissait un cadre noir tout autour sur les TV qui ne rognent rien.
    // Tablette (48 dp) et casque VR (60 dp, minimum conseillé par Meta pour un
    // bouton principal) : les boutons de 32 dp y sont trop petits à viser.
    private void agrandirBarre(int dp) {
        if (dp <= 0 || !(topBar instanceof android.view.ViewGroup)) {
            return;
        }
        float d = getResources().getDisplayMetrics().density;
        android.view.ViewGroup barre = (android.view.ViewGroup) topBar;
        for (int i = 0; i < barre.getChildCount(); i++) {
            View v = barre.getChildAt(i);
            if (v instanceof ImageButton) {
                android.view.ViewGroup.MarginLayoutParams lp = (android.view.ViewGroup.MarginLayoutParams) v.getLayoutParams();
                lp.width = Math.round(dp * d);
                lp.height = Math.round(dp * d);
                lp.setMarginStart(Math.round(12 * d));
                v.setLayoutParams(lp);
                int marge = Math.round(dp * d / 4);
                v.setPadding(marge, marge, marge, marge);
            }
        }
    }

    private void applyTvOverscanSafeMargin() {
        UiModeManager uiModeManager = (UiModeManager) getSystemService(UI_MODE_SERVICE);
        if (uiModeManager == null || uiModeManager.getCurrentModeType() != Configuration.UI_MODE_TYPE_TELEVISION) return;
        android.view.ViewGroup root = findViewById(R.id.playerRoot);
        if (root == null) return;
        int margin = Math.round(24 * getResources().getDisplayMetrics().density);
        for (int i = 0; i < root.getChildCount(); i++) {
            View child = root.getChildAt(i);
            if (child == playerView || child.getId() == R.id.playerView) {
                continue;
            }
            if (child.getLayoutParams() instanceof android.view.ViewGroup.MarginLayoutParams) {
                android.view.ViewGroup.MarginLayoutParams lp =
                        (android.view.ViewGroup.MarginLayoutParams) child.getLayoutParams();
                lp.setMargins(lp.leftMargin + margin, lp.topMargin + margin,
                        lp.rightMargin + margin, lp.bottomMargin + margin);
                child.setLayoutParams(lp);
            }
        }
        // Barre de lecture intégrée de PlayerView (position/durée) : dans la
        // vidéo, donc rentrée de la même marge par un padding interne.
        View controles = playerView == null ? null : playerView.findViewById(androidx.media3.ui.R.id.exo_controller);
        if (controles != null) {
            controles.setPadding(margin, margin, margin, margin);
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_native_player);
        // Empêche l'écran de se verrouiller pendant la lecture : cette Activity
        // (pas la WebView de MainActivity) est ce qui est réellement affiché
        // par défaut sur l'APK (voir startPlayback dans player.js — le lecteur
        // natif est utilisé en priorité). Le KeepAwakePlugin posé côté
        // MainActivity (voir ci/patch_keep_awake.py) n'a donc aucun effet ici,
        // sur une fenêtre/Activity différente : le flag doit être posé
        // directement sur cette fenêtre-ci.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        mediaUrl = getIntent().getStringExtra("url");
        fluxHls = estHls(mediaUrl);
        String title = getIntent().getStringExtra("title");
        mediaTitle = title == null ? "" : title;
        isLive = getIntent().getBooleanExtra("live", false);
        startPositionMs = getIntent().getLongExtra("positionMs", 0L);
        fondSonore = getIntent().getBooleanExtra("fondSonore", false);
        if (getIntent().getBooleanExtra("frequenceAuto", false) && surTelevision()) {
            frequenceImage = new FrequenceImage(this);
        }

        // Liste de zapping déposée par le plugin (même processus).
        channels = NativePlayerPlugin.channels;
        channelIndex = NativePlayerPlugin.channelIndex;
        versions = NativePlayerPlugin.versions;
        favorites = NativePlayerPlugin.favorites;
        currentInstance = this;

        titleView = findViewById(R.id.playerTitle);
        titleView.setText(title == null ? "" : title);

        topBar = findViewById(R.id.playerTopBar);
        agrandirBarre(getIntent().getIntExtra("grandesCibles", 0));
        banner = findViewById(R.id.playerBanner);
        bannerName = findViewById(R.id.playerBannerName);
        bannerLogo = findViewById(R.id.playerBannerLogo);
        bannerProg = findViewById(R.id.playerBannerProg);
        logoExecutor = Executors.newSingleThreadExecutor();
        progBar = findViewById(R.id.playerProgBar);
        numberView = findViewById(R.id.playerNumber);

        ImageButton closeBtn = findViewById(R.id.playerCloseBtn);
        closeBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                finish();
            }
        });

        ImageButton pipBtn = findViewById(R.id.playerPipBtn);
        if (isLive && pipAvailable()) {
            pipBtn.setVisibility(View.VISIBLE);
            pipBtn.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    enterPip();
                }
            });
        } else {
            pipBtn.setVisibility(View.GONE);
        }

        tracksBtn = findViewById(R.id.playerTracksBtn);
        tracksBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                showTrackPicker();
            }
        });

        // Liste des chaînes : équivalent natif du panneau « télécommande »
        // du lecteur web, inaccessible tant que cette activité est au premier
        // plan. Touche GUIDE/MENU de la télécommande également.
        listBtn = findViewById(R.id.playerListBtn);
        if (isLive && channels.size() >= 2) {
            listBtn.setVisibility(View.VISIBLE);
            listBtn.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    showChannelList();
                }
            });
        } else {
            listBtn.setVisibility(View.GONE);
        }

        // Enregistrement : le service natif (RecordingService) est déjà celui
        // qu'utilise le bouton du lecteur web, on le pilote directement.
        recordBtn = findViewById(R.id.playerRecordBtn);
        if (isLive) {
            recordBtn.setVisibility(View.VISIBLE);
            recordBtn.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    toggleRecording();
                }
            });
            updateRecordButton();
        } else {
            recordBtn.setVisibility(View.GONE);
        }

        // Accueil : referme l'écran natif et ramène la page à l'accueil, comme
        // le bouton 🏠 du lecteur web.
        homeBtn = findViewById(R.id.playerHomeBtn);
        homeBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                NativePlayerPlugin.notifyHome();
                finish();
            }
        });

        statusView = findViewById(R.id.playerStatusText);
        playerView = findViewById(R.id.playerView);
        applyTvOverscanSafeMargin();
        // L'image reste à l'écran pendant une pause du direct : le lecteur est
        // alors arrêté pour rendre sa connexion au fournisseur.
        playerView.setKeepContentOnPlayerReset(true);
        if (isLive) {
            // Les commandes de lecture posent un voile gris sur toute l'image.
            // Elles s'ouvraient seules au lancement et à chaque chargement :
            // sur un direct, seulement à la demande (OK, toucher), et brièvement.
            playerView.setControllerAutoShow(false);
            playerView.setControllerShowTimeoutMs(2000);
            playerView.hideController();
            if (surTelevision()) {
                topBar.setVisibility(View.GONE);
            }
        }
        miniGuide = new MiniGuide(this, (android.widget.RelativeLayout) findViewById(R.id.playerRoot), hoteMiniGuide,
                surTelevision() ? Math.round(24 * getResources().getDisplayMetrics().density) : 0);
        DirectDiffere.nettoyer(getCacheDir());

        localPlayer = buildLocalPlayer();
        uiHandler.postDelayed(surveillanceImage, 1000);
        appliquerDiagnostic();

        // Diffusion Chromecast : CastPlayer implémente la même interface
        // Player qu'ExoPlayer, donc PlayerView continue de fonctionner à
        // l'identique quel que soit celui des deux qui est actif.
        MediaRouteButton castBtn = findViewById(R.id.playerCastBtn);
        ensureNearbyWifiPermission();
        try {
            CastContext castContext = CastContext.getSharedInstance(this);
            CastButtonFactory.setUpMediaRouteButton(getApplicationContext(), castBtn);
            // Sans ça, androidx.mediarouter masque le bouton tant qu'aucun
            // appareil n'a encore été découvert : impossible de distinguer
            // « pas de TV allumée » de « fonction absente », et impossible
            // d'ouvrir la boîte de dialogue qui relance justement la
            // recherche. On le laisse donc visible en permanence.
            castBtn.setAlwaysVisible(true);
            castPlayer = new CastPlayer(castContext);
            castPlayer.setSessionAvailabilityListener(new SessionAvailabilityListener() {
                @Override
                public void onCastSessionAvailable() {
                    switchPlayer(castPlayer);
                }

                @Override
                public void onCastSessionUnavailable() {
                    switchPlayer(localPlayer);
                }
            });
        } catch (Exception e) {
            // Google Play Services / Cast indisponible (appareil non
            // compatible, émulateur sans Play Services...) : lecture locale
            // uniquement, le bouton de diffusion disparaît.
            castBtn.setVisibility(View.GONE);
        }

        switchPlayer(castPlayer != null && castPlayer.isCastSessionAvailable() ? castPlayer : localPlayer);
        if (sommeilReste() <= 0) {
            NativePlayerPlugin.sommeilA = 0;   // échu pendant que rien ne jouait
        }
        verifierSommeil();
        applyFocusEffect(homeBtn, listBtn, recordBtn, tracksBtn, pipBtn, closeBtn, castBtn);
        scheduleHideChrome();
        if (!isLive) {
            uiHandler.postDelayed(progressRunnable, PROGRESS_MS);
        }
    }

    // Sur une télé, le bouton survolé doit sauter aux yeux de loin : en plus
    // du fond d'accent (bg_player_btn), il grossit légèrement.
    private void applyFocusEffect(View... boutons) {
        View.OnFocusChangeListener listener = new View.OnFocusChangeListener() {
            @Override
            public void onFocusChange(View v, boolean hasFocus) {
                v.animate().cancel();
                v.animate().scaleX(hasFocus ? 1.15f : 1f).scaleY(hasFocus ? 1.15f : 1f)
                        .setDuration(140).setInterpolator(new DecelerateInterpolator()).start();
                if (hasFocus) {
                    showChrome();
                }
            }
        };
        for (View bouton : boutons) {
            if (bouton != null) {
                bouton.setOnFocusChangeListener(listener);
            }
        }
    }

    // Apparitions et disparitions en fondu, comme les transitions CSS du
    // lecteur web (.25s sur .player-top et .zap-banner).
    private void fadeIn(View view) {
        if (view.getVisibility() == View.VISIBLE && view.getAlpha() == 1f) {
            return;
        }
        view.animate().cancel();
        view.setAlpha(view.getVisibility() == View.VISIBLE ? view.getAlpha() : 0f);
        view.setVisibility(View.VISIBLE);
        view.animate().alpha(1f).setDuration(220)
                .setInterpolator(new DecelerateInterpolator()).start();
    }

    private void fadeOut(final View view) {
        if (view.getVisibility() != View.VISIBLE) {
            return;
        }
        view.animate().cancel();
        view.animate().alpha(0f).setDuration(220)
                .setInterpolator(new AccelerateInterpolator())
                .withEndAction(new Runnable() {
                    @Override
                    public void run() {
                        view.setVisibility(View.GONE);
                    }
                }).start();
    }

    // ---------- Masquage auto de la barre du haut ----------
    // Identique au lecteur web : la barre mange le haut de l'image, on
    // l'efface après quelques secondes sans action et on la ramène au moindre
    // geste. Elle reste en place tant qu'un menu est ouvert ou que la
    // télécommande a le focus sur un de ses boutons — sur une télé, le focus
    // doit toujours désigner quelque chose de visible.
    private boolean chromePinned() {
        return openDialogs > 0 || (topBar != null && topBar.findFocus() != null);
    }

    private void hideChrome() {
        if (chromePinned()) {
            scheduleHideChrome();
            return;
        }
        fadeOut(topBar);
    }

    private void scheduleHideChrome() {
        uiHandler.removeCallbacks(hideChromeRunnable);
        uiHandler.postDelayed(hideChromeRunnable, UI_IDLE_MS);
    }

    private void showChrome() {
        if (topBar == null || isInPip() || (miniGuide != null && miniGuide.ouvert())) {
            return;
        }
        fadeIn(topBar);
        // L'utilisateur réveille l'interface : il veut aussi savoir ce qui
        // passe en ce moment.
        showProgBar();
        scheduleHideChrome();
    }

    private boolean isInPip() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInPictureInPictureMode();
    }

    // Appelée par le système à chaque geste ou touche envoyés à l'activité :
    // un seul point d'entrée pour réveiller la barre.
    @Override
    public void onUserInteraction() {
        super.onUserInteraction();
        if (!directTv()) {
            showChrome();
        }
    }

    // Les dialogues (pistes, liste des chaînes) épinglent la barre le temps
    // qu'ils sont affichés, puis relancent le compte à rebours.
    private void trackDialog(AlertDialog dialog) {
        openDialogs++;
        uiHandler.removeCallbacks(hideChromeRunnable);
        dialog.setOnDismissListener(new DialogInterface.OnDismissListener() {
            @Override
            public void onDismiss(DialogInterface d) {
                openDialogs--;
                showChrome();
            }
        });
    }

    // Android 13+ : la découverte des Chromecast se fait par mDNS sur le
    // réseau Wi-Fi local, ce que le système considère depuis comme une
    // permission à part entière (NEARBY_WIFI_DEVICES). Sans elle, le Cast SDK
    // ne trouve jamais aucun appareil — et l'utilisateur ne voit qu'un bouton
    // de diffusion qui n'ouvre rien d'utile. Demandée à l'ouverture de
    // l'écran de lecture, pas au démarrage de l'appli : c'est le seul endroit
    // où elle sert, et la demande y est compréhensible.
    private void ensureNearbyWifiPermission() {
        if (android.os.Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(android.Manifest.permission.NEARBY_WIFI_DEVICES)
                == android.content.pm.PackageManager.PERMISSION_GRANTED) return;
        requestPermissions(new String[]{ android.Manifest.permission.NEARBY_WIFI_DEVICES }, 4201);
    }

    private void switchPlayer(Player newPlayer) {
        Player current = playerView.getPlayer();
        if (current == newPlayer) {
            return;
        }
        arreterDiffere();
        long position = current != null ? current.getCurrentPosition() : startPositionMs;
        boolean playWhenReady = current == null || current.getPlayWhenReady();
        if (current != null) {
            current.pause();
            current.removeListener(playerListener);
        }

        playerView.setPlayer(newPlayer);
        newPlayer.addListener(playerListener);
        // Le choix de langue/sous-titres ne s'applique qu'à la lecture locale
        // (ExoPlayer) : CastPlayer ne partage pas la même API de sélection de
        // pistes, on masque donc le bouton pendant une diffusion Chromecast.
        tracksBtn.setVisibility(newPlayer == localPlayer ? View.VISIBLE : View.GONE);

        timeoutHandler.removeCallbacks(timeoutRunnable);
        if (mediaUrl != null && !mediaUrl.isEmpty()) {
            newPlayer.setMediaItem(buildMediaItem(newPlayer == castPlayer), isLive ? C.TIME_UNSET : position);
            newPlayer.prepare();
            newPlayer.setPlayWhenReady(playWhenReady);
            timeoutHandler.postDelayed(timeoutRunnable, LOAD_TIMEOUT_MS);
        } else {
            statusView.setText("Lecture impossible : URL manquante.");
            statusView.setVisibility(View.VISIBLE);
        }
    }

    // ExoPlayer devine le format d'après l'URL et le contenu ; CastPlayer, non :
    // Media3 exige un mimeType explicite sur le MediaItem, sinon la diffusion
    // échoue sans rien afficher sur la télé. Et le Chromecast ne sait pas lire
    // du MPEG-TS brut (le format habituel des liens IPTV en direct) : on lui
    // demande donc la variante HLS de la même chaîne, celle que le lecteur web
    // utilise déjà comme repli.
    private MediaItem buildMediaItem(boolean forCast) {
        if (!forCast) {
            if (!isLive) {
                return MediaItem.fromUri(mediaUrl);
            }
            // Direct HLS : par défaut ExoPlayer se cale à quelques secondes
            // du bord du direct, sans marge — au moindre retard du réseau ou
            // du serveur IPTV l'image se fige le temps de recharger. On se
            // tient plus loin du bord (20 s visés, 10 s au plus près) : un
            // léger différé contre beaucoup moins de gels. Sans effet sur un
            // flux .ts brut, qui n'a pas de fenêtre de direct.
            return new MediaItem.Builder()
                    .setUri(mediaUrl)
                    .setLiveConfiguration(new MediaItem.LiveConfiguration.Builder()
                            .setTargetOffsetMs(20000)
                            .setMinOffsetMs(10000)
                            .setMaxPlaybackSpeed(1.0f)
                            .build())
                    .build();
        }
        String url = castUrl(mediaUrl);
        String mime = castMimeType(url);
        MediaItem.Builder b = new MediaItem.Builder()
                .setUri(url)
                .setMediaMetadata(new MediaMetadata.Builder().setTitle(mediaTitle).build());
        if (mime != null) {
            b.setMimeType(mime);
        }
        return b.build();
    }

    private String castUrl(String url) {
        String sansQuery = url;
        int coupe = sansQuery.indexOf('?');
        String query = "";
        if (coupe >= 0) {
            query = sansQuery.substring(coupe);
            sansQuery = sansQuery.substring(0, coupe);
        }
        String bas = sansQuery.toLowerCase();
        if (bas.endsWith(".m3u8") || bas.endsWith(".mpd") || bas.endsWith(".mp4") || bas.endsWith(".webm")) {
            return url;
        }
        // .ts, .mkv ou pas d'extension du tout (Xtream sert souvent le direct
        // sans suffixe) : le même flux existe presque toujours en .m3u8.
        int point = sansQuery.lastIndexOf('.');
        int slash = sansQuery.lastIndexOf('/');
        String base = (point > slash) ? sansQuery.substring(0, point) : sansQuery;
        return base + ".m3u8" + query;
    }

    private String castMimeType(String url) {
        String bas = url.toLowerCase();
        if (bas.contains(".m3u8")) return MimeTypes.APPLICATION_M3U8;
        if (bas.contains(".mpd")) return MimeTypes.APPLICATION_MPD;
        if (bas.contains(".webm")) return MimeTypes.VIDEO_WEBM;
        return MimeTypes.VIDEO_MP4;
    }

    // ---------- Commandes de la télécommande ----------
    // Les touches CHAÎNE +/− ne parviennent jamais à une WebView (le système
    // les réserve au tuner de la télé, cf. ci/patch_tv_keys.py) mais une
    // activité les reçoit dans dispatchKeyEvent avant tout le monde : le
    // zapping est donc traité ici, directement sur la liste transmise par la
    // page. Les flèches haut/bas ne servent au zapping que si les contrôles
    // de lecture sont masqués, sinon elles doivent rester à la navigation
    // entre les boutons de l'écran.
    private static boolean isZapUp(int code) {
        return code == KeyEvent.KEYCODE_CHANNEL_UP || code == KeyEvent.KEYCODE_PAGE_UP
                || code == KeyEvent.KEYCODE_MEDIA_NEXT;
    }

    private static boolean isZapDown(int code) {
        return code == KeyEvent.KEYCODE_CHANNEL_DOWN || code == KeyEvent.KEYCODE_PAGE_DOWN
                || code == KeyEvent.KEYCODE_MEDIA_PREVIOUS;
    }

    private static boolean isDigit(int code) {
        return code >= KeyEvent.KEYCODE_0 && code <= KeyEvent.KEYCODE_9;
    }

    private static boolean isMenuKey(int code) {
        return code == KeyEvent.KEYCODE_GUIDE || code == KeyEvent.KEYCODE_TV_CONTENTS_MENU;
    }

    // ---------- Menu ⚙️ à la télécommande ----------
    // Sur TV, haut/bas changent de chaîne : impossible de remonter jusqu'au
    // bouton ⚙️ de la barre du haut. Appui long sur OK, ou touche Menu,
    // l'ouvrent directement (son, qualité, sources, sous-titres).
    private boolean appuiLongOk = false;

    private static boolean isOkKey(int code) {
        return code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                || code == KeyEvent.KEYCODE_NUMPAD_ENTER;
    }

    private boolean focusDansBarre() {
        View f = getCurrentFocus();
        while (f != null) {
            if (f == topBar) {
                return true;
            }
            f = f.getParent() instanceof View ? (View) f.getParent() : null;
        }
        return false;
    }

    private void ouvrirReglages() {
        if (playerView.getPlayer() != localPlayer) {
            return;
        }
        showTrackPicker();
    }

    private boolean canZap() {
        return isLive && channels.size() >= 2;
    }

    // ---------- Rappel « Me prévenir » ----------
    private static final long RAPPEL_MS = 20000;
    // OK pressé pile quand le message arrive visait autre chose.
    private static final long RAPPEL_GARDE_MS = 800;
    private android.widget.TextView rappelView;
    private String rappelUrl = null;
    private long rappelDepuis = 0;
    private int toucheRappel = 0;
    private boolean visible = false;

    private final Runnable finRappel = new Runnable() {
        @Override
        public void run() {
            fermerRappel();
        }
    };

    private void fermerRappel() {
        rappelUrl = null;
        messageSommeil = false;
        uiHandler.removeCallbacks(finRappel);
        if (rappelView != null) {
            rappelView.setVisibility(View.GONE);
        }
    }

    /** Faux si l'écran n'est pas visible : le rappel n'aurait été vu de personne. */
    boolean montrerRappel(String titre, String chaine, String url) {
        if (!visible || isFinishing() || isInPip() || url.isEmpty() || messageSommeil) {
            return false;
        }
        if (url.equals(mediaUrl)) {
            Toast.makeText(this, "🔔 " + titre + " commence", Toast.LENGTH_LONG).show();
            return true;
        }
        afficherMessage("🔔 " + titre + " commence sur " + chaine + "\\n"
                + (surTelevision() ? "OK pour y aller    Retour pour ignorer" : "Toucher pour y aller"), RAPPEL_MS);
        rappelUrl = url;
        return true;
    }

    private void afficherMessage(String texte, long dureeMs) {
        if (rappelView == null) {
            float d = getResources().getDisplayMetrics().density;
            rappelView = new android.widget.TextView(this);
            rappelView.setBackgroundResource(R.drawable.bg_player_card);
            rappelView.setTextColor(0xFFFFFFFF);
            rappelView.setTextSize(16);
            rappelView.setLineSpacing(0, 1.2f);
            rappelView.setPadding(Math.round(18 * d), Math.round(12 * d), Math.round(18 * d), Math.round(12 * d));
            rappelView.setElevation(12 * d);
            rappelView.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    accepterRappel();
                }
            });
            android.widget.FrameLayout.LayoutParams lp = new android.widget.FrameLayout.LayoutParams(
                    android.view.ViewGroup.LayoutParams.WRAP_CONTENT, android.view.ViewGroup.LayoutParams.WRAP_CONTENT,
                    android.view.Gravity.BOTTOM | android.view.Gravity.CENTER_HORIZONTAL);
            lp.setMargins(Math.round(32 * d), 0, Math.round(32 * d), Math.round(48 * d));
            addContentView(rappelView, lp);
        }
        rappelView.setText(texte);
        rappelView.setVisibility(View.VISIBLE);
        rappelDepuis = android.os.SystemClock.uptimeMillis();
        uiHandler.removeCallbacks(finRappel);
        uiHandler.postDelayed(finRappel, dureeMs);
    }

    private void accepterRappel() {
        if (messageSommeil) {
            programmerSommeil(30 * MINUTE_MS);
            return;
        }
        String url = rappelUrl;
        fermerRappel();
        if (url == null) {
            return;
        }
        if (miniGuide != null && miniGuide.ouvert()) {
            miniGuide.fermer();
        }
        for (int i = 0; isLive && i < channels.size(); i++) {
            if (url.equals(channels.get(i).url)) {
                playChannel(i);
                return;
            }
        }
        NativePlayerPlugin.notifyRappel(url);
        finish();
    }

    /** OK et Retour vont au message tant qu'il est affiché, relâchement et
     * répétitions compris : sinon ils ouvriraient les commandes derrière. */
    private boolean toucheRappel(KeyEvent event) {
        int code = event.getKeyCode();
        if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
            toucheRappel = 0;
            boolean retour = code == KeyEvent.KEYCODE_BACK;
            if ((rappelUrl == null && !messageSommeil) || !(retour || isOkKey(code))
                    || android.os.SystemClock.uptimeMillis() - rappelDepuis < RAPPEL_GARDE_MS) {
                return false;
            }
            toucheRappel = code;
            if (retour) {
                fermerRappel();
            } else {
                accepterRappel();
            }
            return true;
        }
        return toucheRappel != 0 && code == toucheRappel;
    }

    // Option « Adapter l'écran à la chaîne » (réglages, TV) ; null sinon.
    private FrequenceImage frequenceImage;

    // Touches enfoncées dans cet écran.
    private final Set<Integer> enfoncees = new HashSet<>();

    // Direct sur une télé : l'image d'abord, l'habillage à la demande (OK).
    private boolean directTv() {
        return isLive && surTelevision();
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        int code = event.getKeyCode();
        // Le OK qui choisit une chaîne dans la page est souvent relâché ici,
        // une fois cet écran ouvert. PlayerView prend ce relâchement pour une
        // demande de commandes et pose son voile gris sur l'image.
        if (event.getAction() == KeyEvent.ACTION_DOWN) {
            enfoncees.add(code);
        } else if (event.getAction() == KeyEvent.ACTION_UP && !enfoncees.remove(code)) {
            return true;
        }
        if (toucheRappel(event)) {
            return true;
        }
        // onUserInteraction() n'est pas appelée pour les touches qu'on
        // consomme ici : on réveille donc la barre explicitement.
        if (miniGuide != null && miniGuide.ouvert()) {
            return toucheMiniGuide(event);
        }
        if (event.getAction() == KeyEvent.ACTION_DOWN && (!directTv() || isOkKey(code))) {
            showChrome();
        }
        if (code == KeyEvent.KEYCODE_MENU) {
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
                ouvrirReglages();
            }
            return true;
        }
        // OK maintenu (hors bouton de la barre, où OK doit cliquer).
        if (isOkKey(code) && (appuiLongOk || !focusDansBarre())) {
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 1) {
                appuiLongOk = true;
                ouvrirReglages();
                return true;
            }
            if (appuiLongOk) {
                if (event.getAction() == KeyEvent.ACTION_UP) {
                    appuiLongOk = false;
                }
                return true;
            }
        }
        if (toucheDirect(event)) {
            return true;
        }
        boolean mine;
        if (canZap() && code == KeyEvent.KEYCODE_LAST_CHANNEL) {
            mine = true;
        } else if (canZap() && (isZapUp(code) || isZapDown(code))) {
            mine = true;
        } else if (canZap() && (code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN)
                && playerView != null && !playerView.isControllerFullyVisible()) {
            mine = true;
        } else if (isDigit(code) && canZap()) {
            mine = true;
        } else {
            mine = isMenuKey(code) && channels.size() >= 2 && isLive;
        }
        if (!mine) {
            return super.dispatchKeyEvent(event);
        }
        // Le relâchement est consommé lui aussi : sinon le système rendrait la
        // touche au tuner du téléviseur, ou provoquerait un second saut.
        if (event.getAction() != KeyEvent.ACTION_DOWN) {
            return true;
        }
        if (code == KeyEvent.KEYCODE_LAST_CHANNEL) {
            // Touche « chaîne précédente » des télécommandes Android TV :
            // aller-retour entre les deux dernières chaînes.
            chainePrecedente();
        } else if (isDigit(code)) {
            pushDigit(code - KeyEvent.KEYCODE_0);
        } else if (isMenuKey(code)) {
            showChannelList();
        } else {
            zap(isZapUp(code) || code == KeyEvent.KEYCODE_DPAD_UP ? 1 : -1);
        }
        return true;
    }

    private final Runnable episodeSuivantRunnable = new Runnable() {
        @Override
        public void run() {
            if (isFinishing() || channelIndex < 0 || channelIndex + 1 >= channels.size()) {
                return;
            }
            statusView.setVisibility(View.GONE);
            playChannel(channelIndex + 1);
        }
    };

    private void zap(int delta) {
        int size = channels.size();
        if (size < 2) {
            return;
        }
        // Chaîne ouverte hors bouquet (favoris, guide, recherche) : la page
        // envoie index = −1, on entre alors dans la liste par un bout, comme
        // le fait zapStep() côté web.
        int next = channelIndex < 0
                ? (delta > 0 ? 0 : size - 1)
                : ((channelIndex + delta) % size + size) % size;
        playChannel(next);
    }

    // Position de lecture renvoyée à la page (qui la mémorise) : à l'arrêt,
    // au changement de flux, et périodiquement — sinon une coupure de courant
    // perdrait toute la séance.
    private final Runnable progressRunnable = new Runnable() {
        @Override
        public void run() {
            reportProgress();
            uiHandler.postDelayed(this, PROGRESS_MS);
        }
    };

    private void reportProgress() {
        if (isLive || mediaUrl == null || mediaUrl.isEmpty()) {
            return;
        }
        Player player = playerView == null ? null : playerView.getPlayer();
        if (player == null) {
            return;
        }
        long duration = player.getDuration();
        if (duration <= 0) {
            return;
        }
        NativePlayerPlugin.notifyProgress(mediaUrl, player.getCurrentPosition(), duration);
    }

    private void playUrl(String url, String title) {
        // Changement de CHAÎNE (et non bascule de source au sein de la même) :
        // les sources tombées de la précédente ne concernent pas la nouvelle.
        boolean memeChaine = false;
        if (versions != null) {
            for (int i = 0; i < versions.size(); i++) {
                if (versions.get(i) != null && url != null && url.equals(versions.get(i).url)) {
                    memeChaine = true;
                    break;
                }
            }
        }
        if (!memeChaine) {
            sourcesEchouees.clear();
        }
        reportProgress();
        // Nouvelle chaîne : les échecs de la précédente ne la concernent pas.
        cancelRecovery();
        reconnectAttempts = 0;
        userPaused = false;
        everReady = false;
        gelsRecents.clear();
        gelsChaine = 0;
        gelsImage.clear();
        sonBasculeTente = false;
        arreterDiffere();
        feuillete = -1;
        revoirPossible = false;
        dernierProgramme = "";
        finEmissionMs = 0;
        startPositionMs = 0;
        qualiteForcee = false;
        mediaUrl = url;
        if (frequenceImage != null) {
            frequenceImage.nouvelle();
        }
        fluxHls = estHls(url);
        mediaTitle = title == null ? "" : title;
        if (sonDecale != null) {
            sonDecale.regler(decalageSon());
        }
        titleView.setText(mediaTitle);
        statusView.setVisibility(View.GONE);

        Player player = playerView.getPlayer();
        if (player != null) {
            player.setMediaItem(buildMediaItem(player == castPlayer));
            player.prepare();
            player.setPlayWhenReady(true);
            timeoutHandler.removeCallbacks(timeoutRunnable);
            timeoutHandler.postDelayed(timeoutRunnable, LOAD_TIMEOUT_MS);
        }
        updateRecordButton();
    }

    private void playChannel(int index) {
        if (index < 0 || index >= channels.size()) {
            return;
        }
        Channel channel = channels.get(index);
        if (channelIndex >= 0 && channelIndex != index) {
            chainePrecedente = channels.get(channelIndex);
        } else if (channelIndex < 0 && chainePrecedente == null) {
            chainePrecedente = chaineAffichee();
        }
        channelIndex = index;
        NativePlayerPlugin.channelIndex = index;
        playUrl(channel.url, channel.name);
        showBanner(channel);
        NativePlayerPlugin.notifyZap(index, channel.url, mediaTitle);
    }

    private String channelLabel(Channel channel) {
        String name = channel.name == null ? "" : channel.name;
        return (channel.chno == null || channel.chno.isEmpty()) ? name : channel.chno + "  " + name;
    }

    private void showBanner(Channel channel) {
        bannerName.setText(channelLabel(channel));
        // Le programme en cours arrive juste après, poussé par la page
        // (NativePlayerPlugin.setInfo) : l'EPG n'existe que côté web.
        bannerProg.setText("");
        bannerProg.setVisibility(View.GONE);
        showLogo(channel.logo);
        fadeIn(banner);
        uiHandler.removeCallbacks(hideBannerRunnable);
        uiHandler.postDelayed(hideBannerRunnable, BANNER_MS);
    }

    // Logo de la chaîne, comme dans le bandeau du lecteur web. Téléchargé une
    // seule fois par chaîne (cache mémoire), sur un fil à part : le bandeau
    // s'affiche immédiatement, le logo se pose ensuite s'il arrive.
    private void showLogo(String url) {
        poserLogo(url, bannerLogo, true);
    }

    private void poserLogo(final String url, final ImageView vue, final boolean bandeau) {
        vue.setImageDrawable(null);
        vue.setTag(url);
        if (bandeau) {
            vue.setVisibility(View.GONE);
        }
        if (url == null || url.isEmpty() || logoExecutor == null) {
            return;
        }
        Bitmap cached;
        synchronized (LOGO_CACHE) {
            cached = LOGO_CACHE.get(url);
        }
        if (cached != null) {
            vue.setImageBitmap(cached);
            vue.setVisibility(View.VISIBLE);
            return;
        }
        logoExecutor.execute(new Runnable() {
            @Override
            public void run() {
                // Défilement rapide du mini-guide : la ligne montre déjà une
                // autre chaîne, inutile de télécharger son logo.
                if (!url.equals(vue.getTag())) {
                    return;
                }
                final Bitmap bitmap = downloadLogo(url);
                if (bitmap == null) {
                    return;
                }
                synchronized (LOGO_CACHE) {
                    if (LOGO_CACHE.size() >= LOGO_CACHE_MAX) {
                        LOGO_CACHE.clear();
                    }
                    LOGO_CACHE.put(url, bitmap);
                }
                uiHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        // La chaîne a pu changer entre-temps (zapping rapide).
                        if (url.equals(vue.getTag())) {
                            vue.setImageBitmap(bitmap);
                            if (bandeau) {
                                fadeIn(vue);
                            }
                        }
                    }
                });
            }
        });
    }

    private Bitmap downloadLogo(String url) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(4000);
            connection.setReadTimeout(4000);
            connection.setInstanceFollowRedirects(true);
            InputStream stream = connection.getInputStream();
            // inSampleSize : un logo de chaîne fait 28dp à l'écran, inutile de
            // garder une image de 500 px en mémoire.
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inSampleSize = 2;
            Bitmap bitmap = BitmapFactory.decodeStream(stream, null, options);
            stream.close();
            return bitmap;
        } catch (Exception e) {
            // Logo absent ou serveur muet : le bandeau se passe d'image.
            return null;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    // Deux affichages, comme côté web : le bandeau de zapping (temporaire) et
    // le bandeau du bas (permanent tant que la chaîne joue, rafraîchi par la
    // page puisque le programme change tout seul au fil du temps).
    void setProgramInfo(String text) {
        if (bannerProg == null) {
            return;
        }
        boolean vide = text == null || text.isEmpty();
        if (vide) {
            dernierProgramme = "";
            uiHandler.removeCallbacks(hideProgBarRunnable);
            fadeOut(progBar);
            bannerProg.setVisibility(View.GONE);
            return;
        }
        boolean nouveau = !text.equals(dernierProgramme);
        dernierProgramme = text;
        // Chaîne ouverte depuis la page (pas par zapping) : le nom n'a pas
        // encore été posé, le bandeau montrait une ligne vide au-dessus du
        // programme.
        if (bannerName != null && bannerName.getText().length() == 0 && mediaTitle != null) {
            bannerName.setText(mediaTitle);
        }
        progBar.setText(text);
        bannerProg.setText(text);
        // Même émission qu'avant (simple rafraîchissement) : on met le texte à
        // jour sans refaire surgir les bandeaux.
        if (!nouveau) {
            return;
        }
        // Sur une télé, le bandeau de la chaîne le dit déjà.
        if (!directTv()) {
            showProgBar();
        }
        bannerProg.setVisibility(View.VISIBLE);
        fadeIn(banner);
        uiHandler.removeCallbacks(hideBannerRunnable);
        uiHandler.postDelayed(hideBannerRunnable, BANNER_MS);
    }

    private void showProgBar() {
        if (dernierProgramme.isEmpty() || isInPip()) {
            return;
        }
        fadeIn(progBar);
        uiHandler.removeCallbacks(hideProgBarRunnable);
        uiHandler.postDelayed(hideProgBarRunnable, PROGBAR_MS);
    }

    // Numéro de chaîne composé au pavé numérique de la télécommande, comme
    // sur un décodeur : les chiffres s'accumulent, le saut a lieu après une
    // courte pause.
    private void pushDigit(int digit) {
        if (numberBuffer.length() >= 4) {
            numberBuffer.setLength(0);
        }
        numberBuffer.append(digit);
        numberView.setText(numberBuffer.toString());
        fadeIn(numberView);
        uiHandler.removeCallbacks(numberRunnable);
        uiHandler.postDelayed(numberRunnable, NUMBER_MS);
    }

    private static String normalizeNumber(String value) {
        int i = 0;
        while (i < value.length() - 1 && value.charAt(i) == '0') {
            i++;
        }
        return value.substring(i);
    }

    private void jumpToNumber(String composed) {
        if (composed.isEmpty()) {
            return;
        }
        String wanted = normalizeNumber(composed);
        for (int i = 0; i < channels.size(); i++) {
            String chno = channels.get(i).chno;
            if (chno != null && !chno.isEmpty() && normalizeNumber(chno).equals(wanted)) {
                playChannel(i);
                return;
            }
        }
        // Pas dans la liste reçue : la page cherche dans tout le catalogue.
        NativePlayerPlugin.notifyNumber(wanted);
    }

    // Réponse de la page (voir NativePlayerPlugin.switchTo) : la liste devient
    // le catalogue complet, pour que chaîne +/− suive la numérotation.
    void switchTo(List<Channel> list, int index, String number) {
        if (index < 0 || list == null || index >= list.size()) {
            Toast.makeText(this, "Aucune chaîne n° " + number, Toast.LENGTH_SHORT).show();
            return;
        }
        // L'index de la chaîne précédente désignait l'ancienne liste : sans
        // ça, « chaîne précédente » menait à une chaîne au hasard.
        if (channelIndex >= 0 && channelIndex < channels.size()) {
            chainePrecedente = channels.get(channelIndex);
        }
        channels = list;
        channelIndex = -1;
        NativePlayerPlugin.channels = list;
        playChannel(index);
    }

    private void showChannelList() {
        if (channels.isEmpty()) {
            return;
        }
        playerView.hideController();
        fadeOut(topBar);
        fadeOut(banner);
        fadeOut(progBar);
        feuillete = -1;
        miniGuide.ouvrir(channels, channelIndex, chainePrecedente == null ? null : chainePrecedente.name);
    }

    // ---------- Mini-guide ----------
    private MiniGuide miniGuide;
    private Channel chainePrecedente;
    private boolean revoirPossible = false;

    private final MiniGuide.Hote hoteMiniGuide = new MiniGuide.Hote() {
        @Override
        public void choisir(int index) {
            if (index != channelIndex) {
                playChannel(index);
            }
        }

        @Override
        public void demander(List<Channel> chaines) {
            NativePlayerPlugin.notifyGuide(chaines);
        }

        @Override
        public void logo(String url, ImageView vue) {
            poserLogo(url, vue, false);
        }

        @Override
        public boolean favori(String url) {
            return favorites.contains(url);
        }

        @Override
        public void ferme() {
            playerView.requestFocus();
        }
    };

    void recevoirProgrammes(Map<String, MiniGuide.Programme> recus) {
        if (miniGuide == null) {
            return;
        }
        miniGuide.recevoir(recus);
        if (feuillete >= 0) {
            montrerFeuillete();
        }
    }

    void setRevoirPossible(boolean possible) {
        revoirPossible = possible && isLive;
    }

    private int indexDe(Channel c) {
        for (int i = 0; c != null && i < channels.size(); i++) {
            if (channels.get(i).url.equals(c.url)) {
                return i;
            }
        }
        return -1;
    }

    private void chainePrecedente() {
        int i = indexDe(chainePrecedente);
        if (i >= 0) {
            playChannel(i);
        } else if (chainePrecedente != null) {
            // Hors de la liste reçue (ouverte depuis le guide, la recherche…).
            Channel cible = chainePrecedente;
            chainePrecedente = channelIndex >= 0 ? channels.get(channelIndex) : chaineAffichee();
            channelIndex = -1;
            NativePlayerPlugin.channelIndex = -1;
            playUrl(cible.url, cible.name);
            showBanner(cible);
            NativePlayerPlugin.notifyZap(-1, cible.url, cible.name);
        }
    }

    private Channel chaineAffichee() {
        return isLive && mediaUrl != null ? new Channel(mediaTitle, mediaUrl, "", "", "") : null;
    }

    private int fermetureArmee = 0;

    // Toucher l'image à côté du panneau le referme (téléphone, souris).
    @Override
    public boolean dispatchTouchEvent(android.view.MotionEvent event) {
        if (miniGuide != null && miniGuide.ouvert() && event.getX() > miniGuide.largeur()) {
            if (event.getAction() == android.view.MotionEvent.ACTION_UP) {
                miniGuide.fermer();
            }
            return true;
        }
        return super.dispatchTouchEvent(event);
    }

    private boolean toucheMiniGuide(KeyEvent event) {
        int code = event.getKeyCode();
        boolean appui = event.getAction() == KeyEvent.ACTION_DOWN;
        miniGuide.activite();
        if (code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_DPAD_RIGHT || isMenuKey(code)
                || code == KeyEvent.KEYCODE_MENU) {
            // Au relâchement : sinon celui-ci, reçu panneau fermé, agirait
            // encore (Retour quitterait la chaîne). Et seulement si l'appui a eu
            // lieu ici : le relâchement de la touche qui a ouvert le panneau ne
            // doit pas le refermer.
            if (appui) {
                fermetureArmee = code;
            } else if (fermetureArmee == code) {
                fermetureArmee = 0;
                miniGuide.fermer();
            }
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_LEFT) {
            if (appui && event.getRepeatCount() == 0 && chainePrecedente != null) {
                toucheAvalee = code;
                miniGuide.fermer();
                chainePrecedente();
            }
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    // ---------- Feuilleter sans changer de chaîne ----------
    // Droite : le bandeau montre la chaîne suivante et son émission ; OK la
    // met à l'antenne, Retour (ou quelques secondes) annule.
    private static final long FEUILLETER_MS = 7000;
    private int feuillete = -1;
    private final Runnable finFeuilleter = new Runnable() {
        @Override
        public void run() {
            feuillete = -1;
            fadeOut(banner);
        }
    };

    private void feuilleter(int pas) {
        int n = channels.size();
        int de = feuillete >= 0 ? feuillete : channelIndex;
        feuillete = de < 0 ? (pas > 0 ? 0 : n - 1) : ((de + pas) % n + n) % n;
        List<Channel> voulues = new ArrayList<>();
        for (int k = 0; k < Math.min(6, n); k++) {
            Channel c = channels.get(((feuillete + pas * k) % n + n) % n);
            if (miniGuide.perime(c.url)) {
                voulues.add(c);
            }
        }
        if (!voulues.isEmpty()) {
            NativePlayerPlugin.notifyGuide(voulues);
        }
        showLogo(channels.get(feuillete).logo);
        montrerFeuillete();
        uiHandler.removeCallbacks(hideBannerRunnable);
        uiHandler.removeCallbacks(finFeuilleter);
        uiHandler.postDelayed(finFeuilleter, FEUILLETER_MS);
    }

    private void montrerFeuillete() {
        Channel c = channels.get(feuillete);
        MiniGuide.Programme p = miniGuide.programme(c.url);
        bannerName.setText("◀ " + channelLabel(c) + " ▶");
        boolean connu = p != null && !p.titre.isEmpty() && p.fin > System.currentTimeMillis();
        bannerProg.setText((connu ? p.titre + "  ·  " : "") + "OK pour regarder");
        bannerProg.setVisibility(View.VISIBLE);
        fadeIn(banner);
    }

    // ---------- Touches propres au direct ----------
    // Commandes de lecture masquées seulement : affichées, les flèches et OK
    // servent à s'y déplacer.
    private int toucheAvalee = 0;

    private boolean toucheDirect(KeyEvent event) {
        int code = event.getKeyCode();
        boolean appui = event.getAction() == KeyEvent.ACTION_DOWN;
        if (!appui && code == toucheAvalee) {
            toucheAvalee = 0;
            return true;
        }
        if (appui) {
            toucheAvalee = 0;
        }
        if (!isLive || playerView == null || playerView.getPlayer() != localPlayer) {
            return false;
        }
        if (code == KeyEvent.KEYCODE_MEDIA_REWIND || code == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD) {
            if (appui) {
                toucheAvalee = code;
                sauter(code == KeyEvent.KEYCODE_MEDIA_REWIND ? -1 : 1);
            }
            return true;
        }
        if (!appui || focusDansBarre()) {
            return false;
        }
        boolean fait = false;
        if (feuillete >= 0) {
            if (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT) {
                feuilleter(code == KeyEvent.KEYCODE_DPAD_RIGHT ? 1 : -1);
                fait = true;
            } else if (isOkKey(code) && event.getRepeatCount() == 0) {
                int choisie = feuillete;
                uiHandler.removeCallbacks(finFeuilleter);
                finFeuilleter.run();
                if (choisie != channelIndex) {
                    playChannel(choisie);
                }
                fait = true;
            } else if (code == KeyEvent.KEYCODE_BACK) {
                uiHandler.removeCallbacks(finFeuilleter);
                finFeuilleter.run();
                fait = true;
            } else {
                uiHandler.removeCallbacks(finFeuilleter);
                finFeuilleter.run();
            }
        } else if (!playerView.isControllerFullyVisible()) {
            if (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT) {
                boolean droite = code == KeyEvent.KEYCODE_DPAD_RIGHT;
                if (enDiffere) {
                    sauter(droite ? 1 : -1);
                    fait = true;
                } else if (canZap() && differe == null) {
                    if (droite) {
                        feuilleter(1);
                    } else if (event.getRepeatCount() == 0) {
                        showChannelList();
                    }
                    fait = true;
                }
            }
        }
        if (fait) {
            toucheAvalee = code;
        }
        return fait;
    }

    // ---------- Pause et retour en arrière sur le direct ----------
    // Voir DirectDiffere. Le lecteur passe de la chaîne à son enregistrement,
    // puis revient à la chaîne quand on rattrape le direct.
    private static final long DIFFERE_MAX_MS = 30 * 60 * 1000L;
    private static final long DIFFERE_MAX_OCTETS = 2000L * 1024 * 1024;
    // Laissé libre quoi qu'il arrive : une TV au stockage plein devient
    // instable (mises à jour et applis en échec).
    private static final long RESERVE_OCTETS = 700L * 1024 * 1024;
    private static final long PAS_MS = 15000;
    // Plus près du bord que cela, la réserve manque : autant revenir au direct.
    private static final long BORD_MS = 12000;
    private static final int RECUL_DEPART_S = 30;

    private static volatile DirectDiffere differeCourant;
    private DirectDiffere differe;
    private boolean enDiffere = false;
    // Lecture dès la première image (retour en arrière), sans attendre la
    // touche Lecture (pause).
    private boolean differeAuto = false;
    private boolean differeAbandonne = false;
    private boolean arretSysteme = false;
    private long departDiffereMs = 0;
    private long sautVise = -1;
    private TextView differeView;
    private final Runnable rafraichirDiffere = new Runnable() {
        @Override
        public void run() {
            majDiffere();
        }
    };
    private final Runnable appliquerSaut = new Runnable() {
        @Override
        public void run() {
            long cible = sautVise;
            sautVise = -1;
            if (enDiffere && cible >= 0) {
                if (cible >= differe.tempsFin() - BORD_MS) {
                    revenirAuDirect();
                } else {
                    allerA(cible);
                }
            }
        }
    };

    private void demarrerDiffere(double reculEnPlusS, boolean auto) {
        if (!isLive || differe != null || localPlayer == null || playerView.getPlayer() != localPlayer
                || mediaUrl == null || isInPip()) {
            return;
        }
        long place = Math.min(DIFFERE_MAX_OCTETS, getCacheDir().getUsableSpace() - RESERVE_OCTETS);
        if (place < 200L * 1024 * 1024) {
            Toast.makeText(this, "Pas assez de place sur l'appareil : le direct ne peut pas être gardé",
                    Toast.LENGTH_LONG).show();
            return;
        }
        // Retard de l'image sur ce que le serveur propose de plus récent :
        // l'enregistrement repart de là, pour ne rien manquer.
        double recul = localPlayer.getTotalBufferedDuration() / 1000.0;
        long duree = localPlayer.getDuration();
        if (duree != C.TIME_UNSET) {
            recul = Math.max(recul, (duree - localPlayer.getCurrentPosition()) / 1000.0);
        }
        String hls = castUrl(mediaUrl);
        boolean dejaHls = hls.equals(mediaUrl);
        final DirectDiffere[] moi = new DirectDiffere[1];
        moi[0] = new DirectDiffere(getCacheDir(), place, DIFFERE_MAX_MS, hls, dejaHls ? null : mediaUrl,
                recul + reculEnPlusS, new DirectDiffere.Ecouteur() {
            @Override
            public void pret() {
                uiHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (differe == moi[0]) {
                            differePret();
                        }
                    }
                });
            }

            @Override
            public void echec(final String cause) {
                uiHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (differe == moi[0]) {
                            differeEchoue(cause);
                        }
                    }
                });
            }
        });
        differe = moi[0];
        differeCourant = differe;
        differeAuto = auto;
        // Le lecteur rend sa connexion AVANT que l'enregistrement n'ouvre la
        // sienne ; la dernière image reste affichée.
        cancelRecovery();
        timeoutHandler.removeCallbacks(timeoutRunnable);
        if (auto) {
            // Affichées, les commandes prendraient les flèches, qui doivent
            // servir à reculer encore.
            playerView.hideController();
        }
        localPlayer.stop();
        differe.demarrer();
        majDiffere();
    }

    private void differePret() {
        enDiffere = true;
        allerA(differe.tempsDebut());
        differeAuto = false;
        majDiffere();
    }

    private void differeEchoue(String cause) {
        boolean lisait = enDiffere || differeAuto;
        Toast.makeText(this, "Pause du direct impossible : " + cause, Toast.LENGTH_LONG).show();
        if (lisait && !userPaused) {
            revenirAuDirect();
            return;
        }
        // En pause : on y reste, la touche Lecture reprendra au direct.
        arreterDiffere();
        localPlayer.setMediaItem(buildMediaItem(false));
    }

    private long positionDiffere() {
        return departDiffereMs + (localPlayer == null ? 0 : Math.max(0, localPlayer.getCurrentPosition()));
    }

    // Reprend l'enregistrement à cet instant. Un TS sans longueur connue ne
    // permet pas de s'y déplacer : on le rouvre à l'octet voulu.
    private void allerA(long temps) {
        long octet = differe.octetPour(temps);
        departDiffereMs = differe.tempsPour(temps);
        boolean jouer = differeAuto || !userPaused;
        localPlayer.setMediaItem(MediaItem.fromUri(SourceDifferee.adresse(octet)));
        if (jouer) {
            localPlayer.prepare();
            localPlayer.setPlayWhenReady(true);
        } else {
            // En pause : préparé à la touche Lecture (commandes du lecteur),
            // l'image figée n'est pas remplacée d'ici là.
            localPlayer.stop();
        }
        majDiffere();
    }

    // Plusieurs appuis de suite se cumulent avant de recharger l'image.
    private void sauter(int sens) {
        if (!enDiffere) {
            if (sens < 0 && differe == null && everReady) {
                demarrerDiffere(RECUL_DEPART_S, true);
            }
            return;
        }
        long de = sautVise >= 0 ? sautVise : positionDiffere();
        sautVise = Math.max(differe.tempsDebut() + (differe.tempsDebut() > 0 ? 15000 : 0), Math.min(differe.tempsFin(), de + sens * PAS_MS));
        uiHandler.removeCallbacks(appliquerSaut);
        uiHandler.postDelayed(appliquerSaut, 600);
        majDiffere();
    }

    private void arreterDiffere() {
        uiHandler.removeCallbacks(appliquerSaut);
        sautVise = -1;
        enDiffere = false;
        differeAuto = false;
        if (differe != null) {
            // Lecteur arrêté d'abord : sinon la fin brutale de l'enregistrement
            // lui ferait signaler une panne, et relancer la chaîne.
            if (localPlayer != null) {
                localPlayer.stop();
            }
            differe.arreter();
            differe = null;
            differeCourant = null;
        }
        majDiffere();
    }

    private void revenirAuDirect() {
        arreterDiffere();
        if (localPlayer == null || playerView.getPlayer() != localPlayer) {
            return;
        }
        userPaused = false;
        // Le rechargement qui suit n'est pas un gel.
        everReady = false;
        gelsRecents.clear();
        localPlayer.setMediaItem(buildMediaItem(false));
        localPlayer.prepare();
        localPlayer.setPlayWhenReady(true);
        timeoutHandler.removeCallbacks(timeoutRunnable);
        timeoutHandler.postDelayed(timeoutRunnable, LOAD_TIMEOUT_MS);
    }

    private static String duree(long ms) {
        long s = Math.max(0, ms / 1000);
        return (s / 60) + ":" + (s % 60 < 10 ? "0" : "") + (s % 60);
    }

    private void majDiffere() {
        uiHandler.removeCallbacks(rafraichirDiffere);
        if (enDiffere && userPaused && positionDiffere() < differe.tempsDebut()) {
            // Pause plus longue que ce qu'on garde : inutile de continuer à
            // enregistrer (réseau, usure du stockage) toute la nuit.
            arreterDiffere();
            localPlayer.setMediaItem(buildMediaItem(false));
            statusView.setText("Pause trop longue pour être gardée : la lecture reprendra au direct.");
            statusView.setVisibility(View.VISIBLE);
            return;
        }
        if (differe == null || isInPip()) {
            if (differeView != null) {
                differeView.setVisibility(View.GONE);
            }
            return;
        }
        if (differeView == null) {
            float d = getResources().getDisplayMetrics().density;
            differeView = new TextView(this);
            differeView.setTextColor(0xFFFFFFFF);
            differeView.setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 14);
            differeView.setBackgroundResource(R.drawable.bg_player_card);
            differeView.setGravity(android.view.Gravity.CENTER);
            differeView.setPadding(Math.round(16 * d), Math.round(8 * d), Math.round(16 * d), Math.round(8 * d));
            android.widget.RelativeLayout.LayoutParams lp = new android.widget.RelativeLayout.LayoutParams(
                    android.view.ViewGroup.LayoutParams.WRAP_CONTENT, android.view.ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.addRule(android.widget.RelativeLayout.CENTER_HORIZONTAL);
            lp.addRule(android.widget.RelativeLayout.ALIGN_PARENT_TOP);
            lp.setMargins(0, Math.round(72 * d), 0, 0);
            ((android.view.ViewGroup) findViewById(R.id.playerRoot)).addView(differeView, lp);
        }
        String t;
        if (!enDiffere) {
            t = userPaused ? "⏸ Pause" : "⏪ Un instant…";
        } else if (sautVise >= 0) {
            t = sautVise >= differe.tempsFin() - BORD_MS ? "🔴 Retour au direct"
                    : "−" + duree(differe.tempsFin() - sautVise);
        } else {
            t = (userPaused ? "⏸ Pause · " : "Différé · ") + "−" + duree(differe.tempsFin() - positionDiffere())
                    + (surTelevision() ? "    ◀ ▶ 15 s" : "");
        }
        differeView.setText(t);
        differeView.setVisibility(View.VISIBLE);
        uiHandler.postDelayed(rafraichirDiffere, 1000);
    }

    // ---------- Enregistrement ----------
    // Même service que le bouton du lecteur web (voir ci/patch_recorder.py) :
    // il tourne en avant-plan et survit à la fermeture de cet écran.
    private void toggleRecording() {
        if (RecordingService.isRunning()) {
            Intent stop = new Intent(this, RecordingService.class);
            stop.setAction(RecordingService.ACTION_STOP);
            startService(stop);
            Toast.makeText(this, "Enregistrement arrêté", Toast.LENGTH_SHORT).show();
        } else if (mediaUrl != null && !mediaUrl.isEmpty()) {
            Intent start = new Intent(this, RecordingService.class);
            start.setAction(RecordingService.ACTION_START);
            start.putExtra("id", UUID.randomUUID().toString());
            start.putExtra("url", mediaUrl);
            start.putExtra("title", mediaTitle.isEmpty() ? "Enregistrement" : mediaTitle);
            start.putExtra("channelKey", "");
            // Même garde-fou que côté web : 4 h maximum pour un enregistrement
            // lancé à la volée, sinon un oubli remplit le stockage.
            start.putExtra("endAtMs", System.currentTimeMillis() + 4L * 60L * 60L * 1000L);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(start);
            } else {
                startService(start);
            }
            Toast.makeText(this, "Enregistrement démarré", Toast.LENGTH_SHORT).show();
        }
        updateRecordButton();
    }

    private void updateRecordButton() {
        if (recordBtn == null || recordBtn.getVisibility() != View.VISIBLE) {
            return;
        }
        // Pas de second jeu d'icônes : l'enregistrement en cours se voit à la
        // pastille pleinement opaque, à l'arrêt elle est estompée.
        recordBtn.setAlpha(RecordingService.isRunning() ? 1f : 0.55f);
    }

    private boolean pipAvailable() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
    }

    private void enterPip() {
        if (!pipAvailable()) {
            return;
        }
        PictureInPictureParams params = new PictureInPictureParams.Builder()
                .setAspectRatio(new Rational(16, 9))
                .build();
        enterPictureInPictureMode(params);
    }

    // Plus de passage automatique en PiP en quittant l'appli : la chaîne
    // continuait à jouer dans une mini-fenêtre alors que l'utilisateur
    // voulait passer à autre chose. Quitter l'appli met désormais en pause
    // (onStop) ; la mini-fenêtre reste au choix, par son bouton.

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        playerView.setUseController(!isInPictureInPictureMode);
        if (isInPictureInPictureMode) {
            // Quelques centimètres carrés : tout l'habillage masquerait l'image.
            uiHandler.removeCallbacks(hideChromeRunnable);
            topBar.setVisibility(View.GONE);
            banner.setVisibility(View.GONE);
            numberView.setVisibility(View.GONE);
            progBar.setVisibility(View.GONE);
            miniGuide.fermer();
            majDiffere();
        } else {
            majDiffere();
            showChrome();
        }
    }

    // Liste à plat (audio puis sous-titres) plutôt qu'un dialogue à onglets :
    // ExoPlayer expose les pistes disponibles pour n'importe quel conteneur
    // (HLS, mp4, mkv...) via la même API, contrairement au web où seul hls.js
    // sait le faire — c'est justement pour ces cas (VOD HEVC/mkv multi-pistes)
    // que ce lecteur natif de secours est utilisé.
    private void showTrackPicker() {
        if (localPlayer == null) {
            return;
        }
        Tracks tracks = localPlayer.getCurrentTracks();
        final List<String> labels = new ArrayList<>();
        final List<Runnable> actions = new ArrayList<>();

        // Liste des chaînes en tête : à la télécommande, ce menu s'ouvre par
        // OK maintenu ou la touche Menu (qui ouvrait la liste auparavant).
        if (isLive && channels.size() >= 2) {
            labels.add("📋 Liste des chaînes");
            actions.add(new Runnable() {
                @Override
                public void run() {
                    showChannelList();
                }
            });
        }

        if (revoirPossible) {
            labels.add("⏮ Reprendre l'émission au début");
            actions.add(new Runnable() {
                @Override
                public void run() {
                    NativePlayerPlugin.notifyRevoir(mediaUrl);
                    finish();
                }
            });
        }
        if (enDiffere) {
            labels.add("🔴 Revenir au direct");
            actions.add(new Runnable() {
                @Override
                public void run() {
                    revenirAuDirect();
                }
            });
        } else if (isLive && everReady && differe == null) {
            labels.add("⏸ Mettre le direct en pause");
            actions.add(new Runnable() {
                @Override
                public void run() {
                    localPlayer.setPlayWhenReady(false);
                }
            });
            labels.add("⏪ Revenir quelques secondes en arrière");
            actions.add(new Runnable() {
                @Override
                public void run() {
                    demarrerDiffere(RECUL_DEPART_S, true);
                }
            });
        }

        long sommeil = sommeilReste();
        labels.add("🌙 Arrêt automatique" + (sommeil > 0
                ? " ✓ (" + heureCourte(System.currentTimeMillis() + sommeil) + ")" : ""));
        actions.add(new Runnable() {
            @Override
            public void run() {
                choisirSommeil();
            }
        });
        final boolean egal = volumeEgal();
        labels.add("🔉 Volume égal entre les chaînes" + (egal ? " ✓" : ""));
        actions.add(new Runnable() {
            @Override
            public void run() {
                setVolumeEgal(!egal);
            }
        });
        labels.add("👄 Décalage du son : " + texteDecalage(decalageSon()));
        actions.add(new Runnable() {
            @Override
            public void run() {
                montrerDecalage();
            }
        });

        // Sources : autres versions du même contenu (menu « Sources » du
        // lecteur web) — changer de source se fait sur place, sans repasser
        // par la page.
        for (int i = 0; i < versions.size(); i++) {
            final Channel version = versions.get(i);
            boolean courante = version.url.equals(mediaUrl);
            labels.add("🎬 Source : " + version.name + (courante ? " ✓" : ""));
            actions.add(new Runnable() {
                @Override
                public void run() {
                    playUrl(version.url, version.name);
                }
            });
        }

        // Qualité : forçage manuel d'une définition, en plus de la sélection
        // automatique d'ExoPlayer — même usage que le menu « Qualité » du web
        // (image figée sur une connexion limitée, ou définition trop basse
        // alors que le débit suit).
        labels.add("🎚 Qualité : automatique" + (qualiteForcee ? "" : " ✓"));
        actions.add(new Runnable() {
            @Override
            public void run() {
                qualiteForcee = false;
                localPlayer.setTrackSelectionParameters(
                        localPlayer.getTrackSelectionParameters().buildUpon()
                                .clearOverridesOfType(C.TRACK_TYPE_VIDEO)
                                .build());
            }
        });

        for (Tracks.Group group : tracks.getGroups()) {
            if (group.getType() != C.TRACK_TYPE_VIDEO) {
                continue;
            }
            for (int i = 0; i < group.length; i++) {
                if (!group.isTrackSupported(i)) {
                    continue;
                }
                Format format = group.getTrackFormat(i);
                String name = format.height > 0
                        ? format.height + "p"
                        : (format.bitrate > 0 ? (format.bitrate / 1000) + " kb/s" : "Piste " + (i + 1));
                boolean selected = qualiteForcee && group.isTrackSelected(i);
                labels.add("🎚 Qualité : " + name + (selected ? " ✓" : ""));
                final TrackGroup mediaTrackGroup = group.getMediaTrackGroup();
                final int trackIndex = i;
                actions.add(new Runnable() {
                    @Override
                    public void run() {
                        qualiteForcee = true;
                        localPlayer.setTrackSelectionParameters(
                                localPlayer.getTrackSelectionParameters().buildUpon()
                                        .setOverrideForType(new TrackSelectionOverride(mediaTrackGroup, trackIndex))
                                        .build());
                    }
                });
            }
        }

        for (Tracks.Group group : tracks.getGroups()) {
            if (group.getType() != C.TRACK_TYPE_AUDIO) {
                continue;
            }
            for (int i = 0; i < group.length; i++) {
                Format format = group.getTrackFormat(i);
                String name = format.label != null ? format.label : (format.language != null ? format.language : "Piste " + (i + 1));
                // Format affiché (AC3, MP2…) : sans lui, impossible de savoir
                // pourquoi une chaîne reste muette. Les pistes illisibles sur
                // cet appareil restent listées, signalées, au lieu de
                // disparaître sans explication.
                String codec = nomCodec(format.sampleMimeType);
                if (!group.isTrackSupported(i)) {
                    labels.add("🔇 Audio : " + name + " (" + codec + ") — illisible sur cet appareil");
                    actions.add(new Runnable() {
                        @Override
                        public void run() {
                        }
                    });
                    continue;
                }
                boolean selected = group.isTrackSelected(i);
                labels.add("🔊 Audio : " + name + " (" + codec + ")" + (selected ? " ✓" : ""));
                final TrackGroup mediaTrackGroup = group.getMediaTrackGroup();
                final int trackIndex = i;
                actions.add(new Runnable() {
                    @Override
                    public void run() {
                        localPlayer.setTrackSelectionParameters(
                                localPlayer.getTrackSelectionParameters().buildUpon()
                                        .setOverrideForType(new TrackSelectionOverride(mediaTrackGroup, trackIndex))
                                        .build());
                    }
                });
            }
        }

        long debit = androidx.media3.exoplayer.upstream.DefaultBandwidthMeter
                .getSingletonInstance(this).getBitrateEstimate();
        if (debit > 0) {
            labels.add(String.format(java.util.Locale.FRANCE, "📶 Débit mesuré : %.1f Mb/s", debit / 1_000_000.0));
            actions.add(new Runnable() {
                @Override
                public void run() {
                }
            });
        }
        final boolean diag = diagActif();
        labels.add(diag ? "🩺 Diagnostic à l'écran ✓ (toucher pour le masquer)" : "🩺 Afficher le diagnostic à l'écran");
        actions.add(new Runnable() {
            @Override
            public void run() {
                setDiagnostic(!diag);
            }
        });
        final boolean compat = audioCompat();
        labels.add(compat ? "🔈 Mode audio compatible ✓ (toucher pour revenir au mode normal)"
                : "🔈 Pas de son ? Mode audio compatible");
        actions.add(new Runnable() {
            @Override
            public void run() {
                setAudioCompat(!compat, false);
            }
        });

        boolean subtitlesDisabled = localPlayer.getTrackSelectionParameters().disabledTrackTypes.contains(C.TRACK_TYPE_TEXT);
        labels.add("💬 Sous-titres : désactivés" + (subtitlesDisabled ? " ✓" : ""));
        actions.add(new Runnable() {
            @Override
            public void run() {
                localPlayer.setTrackSelectionParameters(
                        localPlayer.getTrackSelectionParameters().buildUpon()
                                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                                .build());
            }
        });

        for (Tracks.Group group : tracks.getGroups()) {
            if (group.getType() != C.TRACK_TYPE_TEXT) {
                continue;
            }
            for (int i = 0; i < group.length; i++) {
                if (!group.isTrackSupported(i)) {
                    continue;
                }
                Format format = group.getTrackFormat(i);
                String name = format.label != null ? format.label : (format.language != null ? format.language : "Piste " + (i + 1));
                boolean selected = !subtitlesDisabled && group.isTrackSelected(i);
                labels.add("💬 Sous-titres : " + name + (selected ? " ✓" : ""));
                final TrackGroup mediaTrackGroup = group.getMediaTrackGroup();
                final int trackIndex = i;
                actions.add(new Runnable() {
                    @Override
                    public void run() {
                        localPlayer.setTrackSelectionParameters(
                                localPlayer.getTrackSelectionParameters().buildUpon()
                                        .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
                                        .setOverrideForType(new TrackSelectionOverride(mediaTrackGroup, trackIndex))
                                        .build());
                    }
                });
            }
        }

        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle("Source, qualité, langue et sous-titres")
                .setItems(labels.toArray(new String[0]), new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface d, int which) {
                        actions.get(which).run();
                    }
                })
                .create();
        trackDialog(dialog);
        dialog.show();
    }

    @Override
    protected void onStop() {
        super.onStop();
        visible = false;
        fermerRappel();
        // Le bouton Accueil (ou tout passage en arrière-plan) ne détruit pas
        // l'activité — seul onStop() est appelé, pas onDestroy() — donc sans
        // ceci le son continuait à jouer indéfiniment en arrière-plan. Seule
        // la mini-fenêtre (PiP, ouverte par son bouton) continue à jouer :
        // elle met l'activité en pause, pas à l'arrêt.
        Player p = playerView == null ? null : playerView.getPlayer();
        if (isInPip()) {
            // Arrêté alors qu'il est en mini-fenêtre : c'est qu'on vient de
            // la fermer (croix ou glissé vers le bas). Sans ceci le son
            // continuait sans aucune fenêtre pour l'arrêter.
            if (p != null && p == localPlayer) {
                p.setPlayWhenReady(false);
            }
            finish();
            return;
        }
        if (differe != null) {
            // Appli quittée pendant un différé : on n'enregistre pas derrière
            // son dos. Au retour, le direct reprend.
            arreterDiffere();
            cancelRecovery();
            differeAbandonne = true;
            arretSysteme = true;
            localPlayer.setPlayWhenReady(false);
            arretSysteme = false;
        } else if (p != null && p == localPlayer && p.getPlayWhenReady() && !userPaused) {
            arretSysteme = true;
            p.setPlayWhenReady(false);
            arretSysteme = false;
            pausedByBackground = true;
            if (fondSonore && isLive && !surTelevision() && mediaUrl != null) {
                try {
                    Intent son = new Intent(this, RadioPlaybackService.class);
                    son.setAction(RadioPlaybackService.ACTION_PLAY);
                    son.putExtra("url", mediaUrl);
                    son.putExtra("title", mediaTitle == null ? "" : mediaTitle);
                    son.putExtra("logo", "");
                    if (android.os.Build.VERSION.SDK_INT >= 26) {
                        startForegroundService(son);
                    } else {
                        startService(son);
                    }
                    fondSonoreActif = true;
                } catch (Exception e) {
                    // service refusé (restrictions du système) : simple pause
                }
            }
        }
    }

    private boolean surTelevision() {
        UiModeManager ui = (UiModeManager) getSystemService(UI_MODE_SERVICE);
        return ui != null && ui.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION;
    }

    @Override
    protected void onStart() {
        super.onStart();
        visible = true;
        if (fondSonoreActif) {
            fondSonoreActif = false;
            try {
                Intent stop = new Intent(this, RadioPlaybackService.class);
                stop.setAction(RadioPlaybackService.ACTION_STOP);
                startService(stop);
            } catch (Exception e) {
                // déjà arrêté
            }
        }
        if (differeAbandonne) {
            differeAbandonne = false;
            revenirAuDirect();
        } else if (pausedByBackground) {
            pausedByBackground = false;
            Player p = playerView == null ? null : playerView.getPlayer();
            if (p != null) {
                p.setPlayWhenReady(true);
            }
        }
    }

    @Override
    protected void onDestroy() {
        reportProgress();
        uiHandler.removeCallbacks(progressRunnable);
        uiHandler.removeCallbacks(surveillanceImage);
        uiHandler.removeCallbacks(diagRunnable);
        arreterDiffere();
        if (miniGuide != null) {
            miniGuide.detruire();
        }
        if (currentInstance == this) {
            currentInstance = null;
            NativePlayerPlugin.notifyClosed();
        }
        if (logoExecutor != null) {
            logoExecutor.shutdownNow();
            logoExecutor = null;
        }
        uiHandler.removeCallbacks(hideChromeRunnable);
        uiHandler.removeCallbacks(hideBannerRunnable);
        uiHandler.removeCallbacks(hideProgBarRunnable);
        uiHandler.removeCallbacks(numberRunnable);
        uiHandler.removeCallbacks(finRappel);
        uiHandler.removeCallbacks(sommeilRunnable);
        timeoutHandler.removeCallbacks(timeoutRunnable);
        if (castPlayer != null) {
            castPlayer.setSessionAvailabilityListener(null);
            castPlayer.release();
            castPlayer = null;
        }
        if (localPlayer != null) {
            localPlayer.release();
            localPlayer = null;
        }
        super.onDestroy();
    }
}
"""

CAST_OPTIONS_PROVIDER_JAVA = """package com.laurent.iptvlecteur;

import android.content.Context;
import com.google.android.gms.cast.CastMediaControlIntent;
import com.google.android.gms.cast.framework.CastOptions;
import com.google.android.gms.cast.framework.OptionsProvider;
import com.google.android.gms.cast.framework.SessionProvider;
import java.util.List;

/** Récepteur Cast générique (Default Media Receiver de Google) — pas
 * besoin d'enregistrer une application Cast dédiée pour un usage perso. */
public class CastOptionsProvider implements OptionsProvider {
    @Override
    public CastOptions getCastOptions(Context context) {
        return new CastOptions.Builder()
                .setReceiverApplicationId(CastMediaControlIntent.DEFAULT_MEDIA_RECEIVER_APPLICATION_ID)
                .build();
    }

    @Override
    public List<SessionProvider> getAdditionalSessionProviders(Context context) {
        return null;
    }
}
"""

LAYOUT_XML = """<?xml version="1.0" encoding="utf-8"?>
<!-- Habillage repris à l'identique du lecteur web (.player-top, .zap-banner,
     .prog-bar, .player-status dans www/styles.css) : passer sur le lecteur
     natif ne doit pas donner l'impression de changer d'application. Mêmes
     couleurs (#0A1018 à 85 %, trait #223447, accent #3FC7C7), mêmes tailles
     et mêmes emplacements. -->
<RelativeLayout xmlns:android="http://schemas.android.com/apk/res/android"
    android:id="@+id/playerRoot"
    android:layout_width="match_parent"
    android:layout_height="match_parent"
    android:background="#000000">

    <androidx.media3.ui.PlayerView
        android:id="@+id/playerView"
        android:layout_width="match_parent"
        android:layout_height="match_parent" />

    <LinearLayout
        android:id="@+id/playerTopBar"
        android:layout_width="match_parent"
        android:layout_height="wrap_content"
        android:orientation="horizontal"
        android:gravity="center_vertical"
        android:background="@drawable/bg_player_scrim_top"
        android:paddingStart="16dp"
        android:paddingEnd="16dp"
        android:paddingTop="10dp"
        android:paddingBottom="18dp">

        <TextView
            android:id="@+id/playerTitle"
            android:layout_width="0dp"
            android:layout_height="wrap_content"
            android:layout_weight="1"
            android:textColor="#FFFFFF"
            android:textSize="14sp"
            android:textStyle="bold"
            android:maxLines="1"
            android:ellipsize="end" />

        <androidx.mediarouter.app.MediaRouteButton
            android:id="@+id/playerCastBtn"
            android:layout_width="32dp"
            android:layout_height="32dp"
            android:layout_marginStart="6dp"
            android:background="@drawable/bg_player_btn"
            android:contentDescription="Diffuser sur une TV" />

        <ImageButton
            android:id="@+id/playerListBtn"
            android:layout_width="32dp"
            android:layout_height="32dp"
            android:layout_marginStart="6dp"
            android:padding="6dp"
            android:scaleType="fitCenter"
            android:background="@drawable/bg_player_btn"
            android:src="@drawable/ic_channels"
            android:contentDescription="Liste des chaînes"
            android:visibility="gone" />

        <ImageButton
            android:id="@+id/playerRecordBtn"
            android:layout_width="32dp"
            android:layout_height="32dp"
            android:layout_marginStart="6dp"
            android:padding="6dp"
            android:scaleType="fitCenter"
            android:background="@drawable/bg_player_btn"
            android:src="@drawable/ic_record"
            android:contentDescription="Enregistrer"
            android:visibility="gone" />

        <ImageButton
            android:id="@+id/playerPipBtn"
            android:layout_width="32dp"
            android:layout_height="32dp"
            android:layout_marginStart="6dp"
            android:padding="6dp"
            android:scaleType="fitCenter"
            android:background="@drawable/bg_player_btn"
            android:src="@drawable/ic_pip"
            android:contentDescription="Picture-in-Picture"
            android:visibility="gone" />

        <ImageButton
            android:id="@+id/playerTracksBtn"
            android:layout_width="32dp"
            android:layout_height="32dp"
            android:layout_marginStart="6dp"
            android:padding="6dp"
            android:scaleType="fitCenter"
            android:background="@drawable/bg_player_btn"
            android:src="@drawable/ic_tracks"
            android:contentDescription="Langue et sous-titres" />

        <ImageButton
            android:id="@+id/playerHomeBtn"
            android:layout_width="32dp"
            android:layout_height="32dp"
            android:layout_marginStart="6dp"
            android:padding="6dp"
            android:scaleType="fitCenter"
            android:background="@drawable/bg_player_btn"
            android:src="@drawable/ic_home"
            android:contentDescription="Accueil" />

        <ImageButton
            android:id="@+id/playerCloseBtn"
            android:layout_width="32dp"
            android:layout_height="32dp"
            android:layout_marginStart="6dp"
            android:padding="7dp"
            android:scaleType="fitCenter"
            android:background="@drawable/bg_player_btn"
            android:src="@drawable/ic_close"
            android:contentDescription="Fermer" />
    </LinearLayout>

    <!-- Bandeau de zapping : même position que celui du web (sous la barre,
         à gauche), affiché quelques secondes à chaque prise d'antenne. -->
    <LinearLayout
        android:id="@+id/playerBanner"
        android:layout_width="wrap_content"
        android:layout_height="wrap_content"
        android:layout_below="@id/playerTopBar"
        android:layout_alignParentStart="true"
        android:layout_marginStart="16dp"
        android:layout_marginEnd="16dp"
        android:orientation="horizontal"
        android:gravity="center_vertical"
        android:background="@drawable/bg_player_card"
        android:elevation="8dp"
        android:paddingStart="12dp"
        android:paddingEnd="16dp"
        android:paddingTop="10dp"
        android:paddingBottom="10dp"
        android:visibility="gone">

        <ImageView
            android:id="@+id/playerBannerLogo"
            android:layout_width="34dp"
            android:layout_height="34dp"
            android:layout_marginEnd="12dp"
            android:scaleType="fitCenter"
            android:contentDescription="@null"
            android:visibility="gone" />

        <LinearLayout
            android:layout_width="wrap_content"
            android:layout_height="wrap_content"
            android:orientation="vertical">

            <TextView
                android:id="@+id/playerBannerName"
                android:layout_width="wrap_content"
                android:layout_height="wrap_content"
                android:textColor="#FFFFFF"
                android:textSize="15sp"
                android:textStyle="bold"
                android:maxLines="1"
                android:ellipsize="end" />

            <TextView
                android:id="@+id/playerBannerProg"
                android:layout_width="wrap_content"
                android:layout_height="wrap_content"
                android:layout_marginTop="2dp"
                android:textColor="#92A5BA"
                android:textSize="12sp"
                android:maxLines="2"
                android:ellipsize="end"
                android:visibility="gone" />
        </LinearLayout>
    </LinearLayout>

    <!-- Numéro de chaîne en cours de composition (pavé numérique de la
         télécommande) : même carte que le bandeau. -->
    <TextView
        android:id="@+id/playerNumber"
        android:layout_width="wrap_content"
        android:layout_height="wrap_content"
        android:layout_below="@id/playerTopBar"
        android:layout_alignParentEnd="true"
        android:layout_marginEnd="16dp"
        android:background="@drawable/bg_player_card"
        android:elevation="8dp"
        android:paddingStart="20dp"
        android:paddingEnd="20dp"
        android:paddingTop="10dp"
        android:paddingBottom="10dp"
        android:textColor="#FFFFFF"
        android:textSize="30sp"
        android:textStyle="bold"
        android:fontFamily="monospace"
        android:letterSpacing="0.08"
        android:visibility="gone" />

    <!-- Bandeau permanent du programme en cours, comme .prog-bar côté web. -->
    <TextView
        android:id="@+id/playerProgBar"
        android:layout_width="match_parent"
        android:layout_height="wrap_content"
        android:layout_alignParentBottom="true"
        android:background="@drawable/bg_player_scrim_bottom"
        android:paddingStart="16dp"
        android:paddingEnd="16dp"
        android:paddingTop="18dp"
        android:paddingBottom="10dp"
        android:textColor="#FFFFFF"
        android:textSize="12sp"
        android:textAlignment="center"
        android:maxLines="2"
        android:ellipsize="end"
        android:visibility="gone" />

    <TextView
        android:id="@+id/playerStatusText"
        android:layout_width="wrap_content"
        android:layout_height="wrap_content"
        android:layout_centerInParent="true"
        android:layout_marginStart="24dp"
        android:layout_marginEnd="24dp"
        android:background="@drawable/bg_player_card"
        android:elevation="8dp"
        android:textColor="#FFB454"
        android:textSize="13sp"
        android:textAlignment="center"
        android:paddingStart="20dp"
        android:paddingEnd="20dp"
        android:paddingTop="14dp"
        android:paddingBottom="14dp"
        android:visibility="gone" />

</RelativeLayout>
"""

# Voiles dégradés derrière la barre du haut et le bandeau du bas : le texte
# reste lisible sur une image claire sans poser un bandeau opaque en travers
# de la vidéo, comme le font les lecteurs vidéo courants.
SCRIM_TOP_XML = """<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android"
    android:shape="rectangle">
    <gradient
        android:startColor="#E60A1018"
        android:centerColor="#800A1018"
        android:endColor="#000A1018"
        android:angle="270" />
</shape>
"""

SCRIM_BOTTOM_XML = """<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android"
    android:shape="rectangle">
    <gradient
        android:startColor="#E60A1018"
        android:centerColor="#800A1018"
        android:endColor="#000A1018"
        android:angle="90" />
</shape>
"""

# Fond des boutons de la barre : pastille arrondie translucide comme
# .player-cast côté web, et teinte d'accent quand la télécommande s'y pose
# (état « focus » — sans lui, impossible de voir où on est sur une télé).
BTN_BG_XML = """<?xml version="1.0" encoding="utf-8"?>
<selector xmlns:android="http://schemas.android.com/apk/res/android">
    <item android:state_focused="true">
        <shape android:shape="rectangle">
            <corners android:radius="8dp" />
            <solid android:color="#3FC7C7" />
        </shape>
    </item>
    <item android:state_pressed="true">
        <shape android:shape="rectangle">
            <corners android:radius="8dp" />
            <solid android:color="#3FC7C7" />
        </shape>
    </item>
    <item>
        <shape android:shape="rectangle">
            <corners android:radius="8dp" />
            <solid android:color="#1FFFFFFF" />
        </shape>
    </item>
</selector>
"""

# Carte du bandeau / du numéro composé : mêmes fond, trait et rayon que
# .zap-banner côté web.
CARD_BG_XML = """<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android"
    android:shape="rectangle">
    <corners android:radius="12dp" />
    <solid android:color="#E00A1018" />
    <stroke android:width="1dp" android:color="#223447" />
</shape>
"""

# Icône « home » — Google Material Icons (Apache License 2.0).
IC_HOME_XML = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24"
    android:tint="#FFFFFF">
    <path
        android:fillColor="#FF000000"
        android:pathData="M10,20v-6h4v6h5v-8h3L12,3 2,12h3v8z" />
</vector>
"""

# Icône « close » — Google Material Icons (Apache License 2.0). Remplace
# l'icône système, dont le style (contour gris) jure avec le reste.
IC_CLOSE_XML = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24"
    android:tint="#FFFFFF">
    <path
        android:fillColor="#FF000000"
        android:pathData="M19,6.41L17.59,5 12,10.59 6.41,5 5,6.41 10.59,12 5,17.59 6.41,19 12,13.41 17.59,19 19,17.59 13.41,12z" />
</vector>
"""

# Icône « picture_in_picture » — Google Material Icons (Apache License 2.0).
IC_PIP_XML = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24"
    android:tint="#FFFFFF">
    <path
        android:fillColor="#FF000000"
        android:pathData="M19,7h-8v6h8V7zM23,3H1v18h22V3zM21,19H3V5h18V19z" />
</vector>
"""

# Icône « format_list_bulleted » — Google Material Icons (Apache License 2.0).
IC_CHANNELS_XML = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24"
    android:tint="#FFFFFF">
    <path
        android:fillColor="#FF000000"
        android:pathData="M4,10.5c-0.83,0 -1.5,0.67 -1.5,1.5s0.67,1.5 1.5,1.5 1.5,-0.67 1.5,-1.5 -0.67,-1.5 -1.5,-1.5zM4,4.5c-0.83,0 -1.5,0.67 -1.5,1.5S3.17,7.5 4,7.5 5.5,6.83 5.5,6 4.83,4.5 4,4.5zM4,16.5c-0.83,0 -1.5,0.68 -1.5,1.5s0.68,1.5 1.5,1.5 1.5,-0.68 1.5,-1.5 -0.67,-1.5 -1.5,-1.5zM7,19h14v-2L7,17v2zM7,13h14v-2L7,11v2zM7,5v2h14L21,5L7,5z" />
</vector>
"""

# Icône « fiber_manual_record » (pastille d'enregistrement) — Google Material
# Icons (Apache License 2.0). Rouge plutôt que blanche : même code couleur que
# le bouton ⏺ du lecteur web.
IC_RECORD_XML = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24"
    android:tint="#FF5C5C">
    <path
        android:fillColor="#FF000000"
        android:pathData="M12,2C6.48,2 2,6.48 2,12s4.48,10 10,10 10,-4.48 10,-10S17.52,2 12,2z" />
</vector>
"""

# Icône « language » (globe) — Google Material Icons (Apache License 2.0).
IC_TRACKS_XML = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24"
    android:tint="#FFFFFF">
    <path
        android:fillColor="#FF000000"
        android:pathData="M12,2C6.48,2 2,6.48 2,12s4.48,10 10,10 10,-4.48 10,-10S17.52,2 12,2zM11,19.93c-3.95,-0.49 -7,-3.85 -7,-7.93c0,-0.62 0.08,-1.21 0.21,-1.79L9,15v1c0,1.1 0.9,2 2,2v1.93zM17.9,17.39c-0.26,-0.81 -1,-1.39 -1.9,-1.39h-1v-3c0,-0.55 -0.45,-1 -1,-1H8v-2h2c0.55,0 1,-0.45 1,-1V7h2c1.1,0 2,-0.9 2,-2v-0.41c2.93,1.19 5,4.06 5,7.41c0,2.08 -0.8,3.97 -2.1,5.39z" />
</vector>
"""

MEDIA3_VERSION = "1.4.1"
DEPENDENCY_LINES = (
    '    implementation "androidx.media3:media3-exoplayer:%s"\n'
    '    implementation "androidx.media3:media3-exoplayer-hls:%s"\n'
    '    implementation "androidx.media3:media3-ui:%s"\n'
    '    implementation "androidx.media3:media3-cast:%s"\n'
    '    implementation "com.google.android.gms:play-services-cast-framework:21.4.0"\n'
) % (MEDIA3_VERSION, MEDIA3_VERSION, MEDIA3_VERSION, MEDIA3_VERSION)


def write_if_changed(path, content):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.exists(path) and open(path).read() == content:
        print(path, "déjà à jour")
        return
    open(path, "w").write(content)
    print(path, "écrit")


def patch_build_gradle():
    p = "android/app/build.gradle"
    s = open(p).read()
    lines = DEPENDENCY_LINES
    if "decoder-ffmpeg" not in s:
        lines += '    implementation project(":decoder-ffmpeg")\n'
    if "media3-exoplayer" in s and "decoder-ffmpeg" in s:
        print("build.gradle : dépendances media3/decoder-ffmpeg déjà présentes")
        return
    s = s.replace("dependencies {\n", "dependencies {\n" + lines, 1)
    open(p, "w").write(s)
    print("build.gradle : dépendances media3/decoder-ffmpeg ajoutées")


def patch_settings_gradle():
    p = "android/settings.gradle"
    s = open(p).read()
    if "decoder-ffmpeg" in s:
        print("settings.gradle : module decoder-ffmpeg déjà inclus")
        return
    s += (
        "\n"
        "include ':decoder-ffmpeg'\n"
        "project(':decoder-ffmpeg').projectDir = new File(rootDir, '../native/decoder-ffmpeg')\n"
    )
    open(p, "w").write(s)
    print("settings.gradle : module decoder-ffmpeg inclus")


def patch_manifest_permissions():
    """Permissions nécessaires à la découverte des Chromecast (mDNS local)."""
    p = "android/app/src/main/AndroidManifest.xml"
    s = open(p).read()
    perms = [
        ('android.permission.ACCESS_WIFI_STATE', ''),
        ('android.permission.CHANGE_WIFI_MULTICAST_STATE', ''),
        # neverForLocation : on cherche des télés, pas la position de
        # l'utilisateur — sans ce drapeau, Android exige en plus la
        # localisation précise.
        ('android.permission.NEARBY_WIFI_DEVICES', ' android:usesPermissionFlags="neverForLocation"'),
        # Verrou wifi pendant la lecture (setWakeMode, voir buildLocalPlayer).
        ('android.permission.WAKE_LOCK', ''),
        # « Pas de connexion internet » plutôt qu'une erreur serveur quand le
        # wifi de l'appareil est coupé (reseauDisponible, causeLisible).
        ('android.permission.ACCESS_NETWORK_STATE', ''),
    ]
    added = False
    for perm, extra in perms:
        if perm in s:
            continue
        s = s.replace(
            '<uses-permission android:name="android.permission.INTERNET" />',
            '<uses-permission android:name="android.permission.INTERNET" />\n'
            '    <uses-permission android:name="%s"%s />' % (perm, extra),
            1,
        )
        added = True
    if added:
        open(p, "w").write(s)
        print("AndroidManifest.xml : permissions de découverte Cast ajoutées")
    else:
        print("AndroidManifest.xml : permissions de découverte Cast déjà présentes")


def patch_manifest():
    p = "android/app/src/main/AndroidManifest.xml"
    s = open(p).read()
    if "NativePlayerActivity" in s:
        print("AndroidManifest.xml : NativePlayerActivity déjà déclarée")
        return
    activity = (
        '        <activity\n'
        '            android:name=".NativePlayerActivity"\n'
        '            android:theme="@style/AppTheme.NoActionBar"\n'
        '            android:supportsPictureInPicture="true"\n'
        '            android:configChanges="orientation|keyboardHidden|keyboard|screenSize|smallestScreenSize|screenLayout|uiMode"\n'
        '            android:exported="false">\n'
        '            <layout android:defaultWidth="1280dp" android:defaultHeight="800dp" />\n'
        '        </activity>\n\n'
        '        <meta-data\n'
        '            android:name="com.google.android.gms.cast.framework.OPTIONS_PROVIDER_CLASS_NAME"\n'
        '            android:value="com.laurent.iptvlecteur.CastOptionsProvider" />\n\n'
        '        <provider\n'
    )
    s = re.sub(r"[ \t]*<provider\n", activity, s, count=1)
    open(p, "w").write(s)
    print("AndroidManifest.xml : NativePlayerActivity + CastOptionsProvider déclarées")


def patch_main_activity():
    p = "android/app/src/main/java/com/laurent/iptvlecteur/MainActivity.java"
    s = open(p).read()
    if "registerPlugin(NativePlayerPlugin.class)" in s:
        print("MainActivity.java : plugin déjà enregistré")
        return
    s = s.replace(
        "public class MainActivity extends BridgeActivity {}",
        "public class MainActivity extends BridgeActivity {\n"
        "    @Override\n"
        "    public void onCreate(android.os.Bundle savedInstanceState) {\n"
        "        registerPlugin(NativePlayerPlugin.class);\n"
        "        super.onCreate(savedInstanceState);\n"
        "        applyImmersiveForOrientation(getResources().getConfiguration().orientation);\n"
        "    }\n"
        "\n"
        "    // @capacitor/screen-orientation (verrouillage paysage du plein écran,\n"
        "    // voir player.js) appelle Activity.setRequestedOrientation() en natif :\n"
        "    // sur pas mal d'appareils/thèmes (fenêtre pas strictement opaque —\n"
        "    // barre de statut translucide, mode fenêtré/split-screen...), Android\n"
        "    // lève IllegalStateException(\"Only fullscreen activities can request\n"
        "    // orientation\") — une exception native non rattrapable côté JS (elle\n"
        "    // survient avant toute réponse au pont Capacitor) qui fait planter\n"
        "    // toute l'appli. On l'avale ici : au pire la rotation forcée est\n"
        "    // ignorée sur ces appareils, plutôt qu'un crash.\n"
        "    @Override\n"
        "    public void setRequestedOrientation(int requestedOrientation) {\n"
        "        try {\n"
        "            super.setRequestedOrientation(requestedOrientation);\n"
        "        } catch (IllegalStateException e) {\n"
        "            // ignoré volontairement — voir commentaire ci-dessus\n"
        "        }\n"
        "    }\n"
        "\n"
        "    @Override\n"
        "    public void onConfigurationChanged(android.content.res.Configuration newConfig) {\n"
        "        super.onConfigurationChanged(newConfig);\n"
        "        applyImmersiveForOrientation(newConfig.orientation);\n"
        "    }\n"
        "\n"
        "    // Plein écran vidéo (verrouillage paysage ci-dessus) : masque aussi la\n"
        "    // barre de statut et la barre de navigation Android en paysage — sans\n"
        "    // ça, seule l'orientation change : la vidéo ne prend pas tout l'écran\n"
        "    // et les boutons système restent visibles par-dessus (bandeau noir\n"
        "    // avec les icônes retour/accueil/récents à côté de la vidéo). Ré-\n"
        "    // appliqué à chaque changement d'orientation plutôt que déclenché\n"
        "    // depuis le JS : suit directement l'état réel de l'activité, sans\n"
        "    // aller-retour supplémentaire par le pont Capacitor. Un balayage\n"
        "    // depuis le bord fait réapparaître les barres temporairement\n"
        "    // (BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE), pour ne pas coincer\n"
        "    // l'utilisateur sans accès aux boutons système.\n"
        "    private void applyImmersiveForOrientation(int orientation) {\n"
        "        android.view.Window window = getWindow();\n"
        "        androidx.core.view.WindowInsetsControllerCompat controller =\n"
        "                androidx.core.view.WindowCompat.getInsetsController(window, window.getDecorView());\n"
        "        if (orientation == android.content.res.Configuration.ORIENTATION_LANDSCAPE) {\n"
        "            androidx.core.view.WindowCompat.setDecorFitsSystemWindows(window, false);\n"
        "            controller.setSystemBarsBehavior(androidx.core.view.WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);\n"
        "            controller.hide(androidx.core.view.WindowInsetsCompat.Type.systemBars());\n"
        "        } else {\n"
        "            androidx.core.view.WindowCompat.setDecorFitsSystemWindows(window, true);\n"
        "            controller.show(androidx.core.view.WindowInsetsCompat.Type.systemBars());\n"
        "        }\n"
        "    }\n"
        "}\n",
    )
    open(p, "w").write(s)
    print("MainActivity.java : NativePlayerPlugin enregistré + garde anti-crash orientation")


write_if_changed(PKG_DIR + "/NativePlayerPlugin.java", PLUGIN_JAVA)
write_if_changed(PKG_DIR + "/NativePlayerActivity.java", ACTIVITY_JAVA)
for _nom in ("DirectDiffere", "SourceDifferee", "MiniGuide", "Cadence", "FrequenceImage", "Nivellement", "SonEgal", "SonDecale"):
    write_if_changed(PKG_DIR + "/" + _nom + ".java", open("native/lecteur/" + _nom + ".java", encoding="utf-8").read())
write_if_changed(PKG_DIR + "/CastOptionsProvider.java", CAST_OPTIONS_PROVIDER_JAVA)
write_if_changed(RES_DIR + "/layout/activity_native_player.xml", LAYOUT_XML)
write_if_changed(RES_DIR + "/drawable/ic_pip.xml", IC_PIP_XML)
write_if_changed(RES_DIR + "/drawable/ic_tracks.xml", IC_TRACKS_XML)
write_if_changed(RES_DIR + "/drawable/ic_channels.xml", IC_CHANNELS_XML)
write_if_changed(RES_DIR + "/drawable/ic_record.xml", IC_RECORD_XML)
write_if_changed(RES_DIR + "/drawable/ic_close.xml", IC_CLOSE_XML)
write_if_changed(RES_DIR + "/drawable/ic_home.xml", IC_HOME_XML)
write_if_changed(RES_DIR + "/drawable/bg_player_btn.xml", BTN_BG_XML)
write_if_changed(RES_DIR + "/drawable/bg_player_card.xml", CARD_BG_XML)
write_if_changed(RES_DIR + "/drawable/bg_player_scrim_top.xml", SCRIM_TOP_XML)
write_if_changed(RES_DIR + "/drawable/bg_player_scrim_bottom.xml", SCRIM_BOTTOM_XML)
patch_settings_gradle()
patch_build_gradle()
patch_manifest()
patch_manifest_permissions()
patch_main_activity()
