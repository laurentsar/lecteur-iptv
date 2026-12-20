package com.laurent.iptvlecteur;

/** Essai de Nivellement (java, sans Android). */
public class EssaiNivellement {
    static int ok = 0, ko = 0;
    static final int TAUX = 48000;

    static void est(String nom, boolean v, Object lu) {
        System.out.println((v ? "  ✓ " : "  ✗ ") + nom + (v ? "" : " : " + lu));
        if (v) ok++; else ko++;
    }

    /** Sinus stéréo au niveau moyen demandé (dB). */
    static short[] son(double s, double db) {
        short[] t = new short[(int) (TAUX * s) * 2];
        double a = Math.pow(10, db / 20) * Math.sqrt(2) * 32768;
        for (int i = 0; i < t.length / 2; i++) {
            t[2 * i] = t[2 * i + 1] = (short) Math.max(-32768, Math.min(32767, a * Math.sin(2 * Math.PI * 440 * i / TAUX)));
        }
        return t;
    }

    static double niveau(short[] t, double de, double a) {
        double x = 0;
        int i0 = (int) (de * TAUX) * 2, i1 = (int) (a * TAUX) * 2;
        for (int i = i0; i < i1; i++) x += (double) t[i] * t[i];
        return 10 * Math.log10(Math.max(1e-12, x / (i1 - i0) / (32768.0 * 32768.0)));
    }

    static int crete(short[] t) {
        int c = 0;
        for (short v : t) c = Math.max(c, Math.abs((int) v));
        return c;
    }

    /** Passe le son par paquets de taille irrégulière, comme ExoPlayer. */
    static short[] passer(Nivellement n, short[] t) {
        int[] tailles = {2304, 2048, 514, 4096};
        for (int i = 0, k = 0; i < t.length; k++) {
            int l = Math.min(tailles[k % 4], t.length - i);
            short[] p = java.util.Arrays.copyOfRange(t, i, i + l);
            n.traiter(p, l);
            System.arraycopy(p, 0, t, i, l);
            i += l;
        }
        return t;
    }

    static Nivellement neuf() {
        Nivellement n = new Nivellement();
        n.configurer(TAUX, 2);
        return n;
    }

    public static void main(String[] a) {
        double faible = niveau(passer(neuf(), son(6, -30)), 3, 6), fort = niveau(passer(neuf(), son(6, -10)), 3, 6);
        est("chaîne faible remontée à la cible", Math.abs(faible + 20) < 1, faible);
        est("chaîne forte baissée à la cible", Math.abs(fort + 20) < 1, fort);
        double juste = niveau(passer(neuf(), son(4, -20)), 0, 4);
        est("chaîne déjà juste : inchangée", Math.abs(juste + 20) < 0.3, juste);
        double vite = niveau(passer(neuf(), son(3, -30)), 1.5, 2);
        est("bon niveau en moins de deux secondes", vite > -22.5, vite);

        Nivellement n = neuf();
        passer(n, son(10, -24));
        short[] pub = passer(n, son(4, -10));
        est("pub plus forte : ramenée en deux secondes", Math.abs(niveau(pub, 2, 4) + 20) < 1.5, niveau(pub, 2, 4));
        est("pub : aucune saturation", crete(pub) <= 0.9 * 32767, crete(pub));

        n = neuf();
        passer(n, son(6, -24));
        double avant = n.gainDb();
        short[] souffle = passer(n, son(10, -60));
        est("silence : le souffle n'est pas remonté", Math.abs(n.gainDb() - avant) < 0.01, n.gainDb() - avant);
        est("silence : le gain reste stable", niveau(souffle, 5, 10) < -54, niveau(souffle, 5, 10));

        double tresFaible = niveau(passer(neuf(), son(6, -45)), 4, 6);
        est("hausse limitée à 12 dB", Math.abs(tresFaible + 33) < 0.6, tresFaible);

        n = neuf();
        short[] calme = passer(n, son(4, -32));
        short[] choc = passer(n, son(1, -4));
        est("coup soudain après un passage faible : plafonné", crete(choc) <= 0.9 * 32767, crete(choc));

        // Pas de marche entre deux tranches : le plus grand écart reste celui du sinus.
        int saut = 0;
        for (int i = 2; i < calme.length; i += 2) saut = Math.max(saut, Math.abs(calme[i] - calme[i - 2]));
        est("aucun craquement", saut < 900, saut);

        n.configurer(44100, 6);
        n.traiter(new short[6 * 100], 600);
        n.traiter(new short[0], 0);
        est("5.1, silence complet et paquet vide acceptés", true, null);
        System.out.println("=== " + ok + " réussis, " + ko + " échoués ===");
        if (ko > 0) System.exit(1);
    }
}
