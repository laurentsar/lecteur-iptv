package com.laurent.iptvlecteur;

import android.app.Activity;
import android.media.MediaFormat;
import android.os.Handler;
import android.os.Looper;
import android.view.Display;
import android.view.WindowManager;
import androidx.media3.common.Format;
import androidx.media3.exoplayer.video.VideoFrameMetadataListener;

/** Option « Adapter l'écran à la chaîne » (TV) : met l'écran sur un multiple
 * de la fréquence de la vidéo, pour des mouvements réguliers. La TV peut rester
 * noire une à deux secondes pendant le changement : une seule fois par chaîne,
 * et jamais si la fréquence en cours convient. Android rend la fréquence
 * d'origine quand l'écran de lecture se ferme. */
final class FrequenceImage implements VideoFrameMetadataListener {
    private static final int IMAGES = 40;

    private final Activity activite;
    private final Handler principal = new Handler(Looper.getMainLooper());
    private final long[] ecarts = new long[IMAGES];
    // Écrits par le fil de lecture, remis à zéro par nouvelle().
    private int n = 0;
    private long derniere = -1;
    private float premiere = 0;
    private boolean decide = false;
    private volatile boolean remiseAZero = false;
    private volatile int tour = 0;

    FrequenceImage(Activity activite) {
        this.activite = activite;
    }

    /** Chaîne ou film différent : la cadence est à mesurer de nouveau. */
    void nouvelle() {
        tour++;
        remiseAZero = true;
    }

    @Override
    public void onVideoFrameAboutToBeRendered(long imageUs, long sortieNs, Format format, MediaFormat mf) {
        if (remiseAZero) {
            remiseAZero = false;
            decide = false;
            n = 0;
            derniere = -1;
            premiere = 0;
        }
        if (decide) {
            return;
        }
        // La cadence annoncée par le flux manque souvent en IPTV : on mesure,
        // deux fois de suite, avant de toucher à l'écran.
        long ecart = imageUs - derniere;
        boolean suite = derniere >= 0 && ecart > 0 && ecart < 500000;
        derniere = imageUs;
        if (!suite) {
            n = 0;
            return;
        }
        ecarts[n++] = ecart;
        if (n < IMAGES) {
            return;
        }
        n = 0;
        final float ips = Cadence.mesurer(ecarts);
        if (ips == 0 || ips != premiere) {
            premiere = ips;
            return;
        }
        decide = true;
        final int pour = tour;
        principal.post(new Runnable() {
            @Override
            public void run() {
                if (pour == tour && !activite.isFinishing()) {
                    appliquer(ips);
                }
            }
        });
    }

    private void appliquer(float ips) {
        Display ecran = activite.getWindowManager().getDefaultDisplay();
        Display.Mode actuel = ecran.getMode();
        Display.Mode[] modes = ecran.getSupportedModes();
        float[] hz = new float[modes.length];
        for (int i = 0; i < modes.length; i++) {
            // Même définition seulement : on ne change que la fréquence.
            boolean meme = modes[i].getPhysicalWidth() == actuel.getPhysicalWidth()
                    && modes[i].getPhysicalHeight() == actuel.getPhysicalHeight();
            hz[i] = meme ? modes[i].getRefreshRate() : 0;
        }
        int choix = Cadence.choisir(hz, actuel.getRefreshRate(), ips);
        if (choix < 0) {
            return;
        }
        WindowManager.LayoutParams p = activite.getWindow().getAttributes();
        p.preferredDisplayModeId = modes[choix].getModeId();
        activite.getWindow().setAttributes(p);
    }
}
