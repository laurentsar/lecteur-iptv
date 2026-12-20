package com.laurent.iptvlecteur;

/** Option « Volume égal entre les chaînes » : ramène le son vers un même niveau
 * moyen, sans jamais saturer. Calcul seul, sans Android (voir EssaiNivellement).
 *
 * Par tranches de 10 ms : le niveau moyen est suivi vite quand le son monte (une
 * pub), lentement quand il baisse (un silence dans un film ne doit pas faire
 * remonter le souffle) ; le gain suit ce niveau sans à-coup. */
final class Nivellement {
    static final double CIBLE_DB = -20;
    static final double HAUSSE_MAX_DB = 12;
    static final double BAISSE_MAX_DB = -15;
    private static final double SILENCE_DB = -50;
    private static final double PLAFOND = 0.89 * 32767;
    private static final double TRANCHE_S = 0.01;
    // Début de chaîne : le bon niveau est trouvé en une à deux secondes.
    private static final double DEPART_S = 2.5;

    private int canaux = 2;
    private int trames = 480;
    private double energie = -1;
    private double gainDb = 0;
    private double ecoute = 0;
    private double limiteur = 1;
    private double applique = 1;

    void configurer(int taux, int nbCanaux) {
        canaux = Math.max(1, nbCanaux);
        trames = Math.max(1, (int) Math.round(taux * TRANCHE_S));
        energie = -1;
        gainDb = 0;
        ecoute = 0;
        limiteur = 1;
        applique = 1;
    }

    double gainDb() {
        return gainDb;
    }

    /** Échantillons entrelacés, modifiés sur place. */
    void traiter(short[] s, int n) {
        int pas = trames * canaux;
        for (int i = 0; i < n; i += pas) {
            tranche(s, i, Math.min(n, i + pas));
        }
    }

    private void tranche(short[] s, int de, int a) {
        double somme = 0;
        double crete = 0;
        for (int i = de; i < a; i++) {
            double v = s[i];
            somme += v * v;
            crete = Math.max(crete, Math.abs(v));
        }
        double duree = (double) (a - de) / canaux / trames * TRANCHE_S;
        double e = somme / (a - de) / (32768.0 * 32768.0);
        if (e > 0 && 10 * Math.log10(e) > SILENCE_DB) {
            boolean depart = ecoute < DEPART_S;
            ecoute += duree;
            if (energie < 0) {
                energie = e;
            } else {
                double constante = e > energie ? 0.4 : (depart ? 0.8 : 4);
                energie += (e - energie) * (1 - Math.exp(-duree / constante));
            }
            double voulu = Math.max(BAISSE_MAX_DB, Math.min(HAUSSE_MAX_DB, CIBLE_DB - 10 * Math.log10(energie)));
            double pasMax = (voulu > gainDb ? (depart ? 12 : 2) : (depart ? 30 : 12)) * duree;
            gainDb += Math.max(-pasMax, Math.min(pasMax, voulu - gainDb));
        }
        double gain = Math.pow(10, gainDb / 20);
        // Aucune crête au-dessus du plafond : le limiteur baisse aussitôt et
        // relâche en un dixième de seconde environ.
        double permis = crete * gain > PLAFOND ? PLAFOND / (crete * gain) : 1;
        limiteur = Math.min(permis, limiteur + (1 - limiteur) * 0.1);
        double fin = gain * limiteur;
        double debut = Math.min(applique, crete > 0 ? PLAFOND / crete : applique);
        int total = a - de;
        for (int i = de; i < a; i++) {
            double g = debut + (fin - debut) * (i - de) / total;
            s[i] = (short) Math.max(-32768, Math.min(32767, Math.round(s[i] * g)));
        }
        applique = fin;
    }
}
