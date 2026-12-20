package com.laurent.iptvlecteur;

/** Essai de Cadence (java, sans Android). Les fréquences sont celles qu'annonce
 * le Freebox Player POP. */
public class EssaiCadence {
    static int ok = 0, ko = 0;

    static void est(String nom, float a, float b) {
        boolean v = a == b;
        System.out.println((v ? "  ✓ " : "  ✗ ") + nom + (v ? "" : " : " + a + " au lieu de " + b));
        if (v) ok++; else ko++;
    }

    static long[] suite(double ips, int perdues) {
        long[] t = new long[40];
        double x = 0;
        for (int i = 0; i < t.length; i++) {
            double pas = 1e6 / ips * (i < perdues ? 2 : 1);
            t[i] = Math.round(x + pas) - Math.round(x);
            x += pas;
        }
        return t;
    }

    public static void main(String[] a) {
        float[] pop = {59.94006f, 50f, 29.97003f, 25f, 23.976025f};
        est("mesure 25", Cadence.mesurer(suite(25, 0)), 25f);
        est("mesure 50 avec images perdues", Cadence.mesurer(suite(50, 8)), 50f);
        est("mesure 23,976", Cadence.mesurer(suite(24000 / 1001.0, 0)), 23.976f);
        est("mesure 59,94", Cadence.mesurer(suite(60000 / 1001.0, 3)), 59.94f);
        est("trop d'images perdues : rien", Cadence.mesurer(suite(25, 15)), 0f);
        est("cadence inconnue : rien", Cadence.mesurer(suite(18, 0)), 0f);
        est("aucune mesure : rien", Cadence.mesurer(new long[0]), 0f);
        est("25 i/s sur 50 Hz : on ne touche à rien", Cadence.choisir(pop, 50f, 25f), -1);
        est("25 i/s sur 59,94 Hz : 50 Hz", Cadence.choisir(pop, 59.94f, 25f), 1);
        est("film 23,976 sur 50 Hz", Cadence.choisir(pop, 50f, 23.976f), 4);
        est("film 24 sur 50 Hz : 23,976 accepté", Cadence.choisir(pop, 50f, 24f), 4);
        est("30 i/s sur 50 Hz : 59,94", Cadence.choisir(pop, 50f, 30f), 0);
        est("TV à fréquence unique : rien", Cadence.choisir(new float[] {50f}, 50f, 59.94f), -1);
        est("autre définition (0 Hz) ignorée", Cadence.choisir(new float[] {0f, 50f}, 50f, 59.94f), -1);
        System.out.println("\n=== " + ok + " réussis, " + ko + " échoués ===");
        System.exit(ko == 0 ? 0 : 1);
    }
}
