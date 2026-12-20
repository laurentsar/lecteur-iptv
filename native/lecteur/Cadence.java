package com.laurent.iptvlecteur;

import java.util.Arrays;

/** Fréquence d'image d'une vidéo et fréquence d'écran qui lui convient.
 * Calcul pur, sans Android : essayé par test/EssaiCadence. */
final class Cadence {
    private static final float[] CONNUES = {23.976f, 24f, 25f, 29.97f, 30f, 50f, 59.94f, 60f};

    private Cadence() {}

    /** Valeur normalisée la plus proche, 0 si aucune à 0,4 % près. */
    static float normaliser(double ips) {
        float choix = 0;
        double ecart = 0.004;
        for (float c : CONNUES) {
            double e = Math.abs(ips / c - 1);
            if (e < ecart) {
                ecart = e;
                choix = c;
            }
        }
        return choix;
    }

    /** Images par seconde d'après les écarts entre images (µs). Une image
     * perdue double un écart : seuls ceux proches de la médiane comptent, et
     * il en faut 70 %, sinon 0 (cadence irrégulière). */
    static float mesurer(long[] ecartsUs) {
        if (ecartsUs.length == 0) {
            return 0;
        }
        long[] tries = ecartsUs.clone();
        Arrays.sort(tries);
        long mediane = tries[tries.length / 2];
        if (mediane <= 0) {
            return 0;
        }
        long somme = 0;
        int n = 0;
        for (long e : ecartsUs) {
            if (Math.abs(e - mediane) * 12 <= mediane) {
                somme += e;
                n++;
            }
        }
        return n * 10 < ecartsUs.length * 7 ? 0 : normaliser(1e6 * n / somme);
    }

    /** Indice de la fréquence d'écran à prendre, -1 pour ne rien changer :
     * l'actuelle convient déjà, ou aucune ne convient. Convient : multiple
     * entier de la cadence. La plus haute l'emporte (50 Hz plutôt que 25),
     * la TV y désentrelace mieux et les menus restent fluides. */
    static int choisir(float[] hz, float actuelle, float ips) {
        if (ips <= 0 || convient(actuelle, ips)) {
            return -1;
        }
        int choix = -1;
        for (int i = 0; i < hz.length; i++) {
            if (convient(hz[i], ips) && (choix < 0 || hz[i] > hz[choix])) {
                choix = i;
            }
        }
        return choix;
    }

    private static boolean convient(float hz, float ips) {
        int k = Math.round(hz / ips);
        return k >= 1 && Math.abs(hz / (k * ips) - 1) < 0.003;
    }
}
