package com.laurent.iptvlecteur;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.File;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/** Essai de DirectDiffere contre un faux serveur IPTV (java, sans Android) :
 * javac -d /tmp/x native/lecteur/DirectDiffere.java native/lecteur/test/*.java
 * java -cp /tmp/x com.laurent.iptvlecteur.EssaiDirectDiffere */
public class EssaiDirectDiffere {
    static final int PAQUETS = 400;              // par morceau
    static final int TAILLE = 188 * PAQUETS;
    static final long DEPART = System.currentTimeMillis() - 60000;
    static final AtomicInteger ouvertes = new AtomicInteger(), maxOuvertes = new AtomicInteger(), pannes = new AtomicInteger();
    static int ok = 0, ko = 0;
    static volatile int bordServi = -1;  // direct au premier appel de la liste

    static void est(String nom, boolean v) {
        System.out.println((v ? "  ✓ " : "  ✗ ") + nom);
        if (v) ok++; else ko++;
    }

    // Un morceau toutes les 500 ms ; chaque paquet porte son numéro de morceau.
    static int bord() { return (int) ((System.currentTimeMillis() - DEPART) / 500); }

    static byte[] morceau(int n, int taille) {
        byte[] b = new byte[taille];
        for (int i = 0; i < b.length; i += 188) {
            b[i] = 0x47;
            b[i + 1] = (byte) (n >> 8);
            b[i + 2] = (byte) n;
        }
        return b;
    }

    static int numero(byte[] b, int i) { return ((b[i + 1] & 255) << 8) | (b[i + 2] & 255); }

    static void repondre(HttpExchange x, int code, byte[] corps) throws java.io.IOException {
        x.sendResponseHeaders(code, corps.length == 0 ? -1 : corps.length);
        if (corps.length > 0) x.getResponseBody().write(corps);
        x.close();
    }

    static String liste(String extra, String prefixe) {
        int b = bord();
        if (bordServi < 0) bordServi = b;
        StringBuilder s = new StringBuilder("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:" + (b - 8) + "\n" + extra);
        for (int i = b - 8; i < b; i++) s.append("#EXTINF:0.5,\n").append(prefixe).append(i).append(".ts\n");
        return s.toString();
    }

    static class Suivi implements DirectDiffere.Ecouteur {
        final CountDownLatch pret = new CountDownLatch(1), echec = new CountDownLatch(1);
        volatile String cause;
        public void pret() { pret.countDown(); }
        public void echec(String c) { cause = c; echec.countDown(); }
    }

    static byte[] lire(DirectDiffere d, long pos, int n) throws Exception {
        byte[] b = new byte[n];
        int lu = 0;
        while (lu < n) lu += d.lire(pos + lu, b, lu, n - lu);
        return b;
    }

    static boolean suite(byte[] b, int premier) {
        for (int i = 0; i < b.length; i += 188) if (b[i] != 0x47 || numero(b, i) != premier + i / TAILLE) return false;
        return true;
    }

    public static void main(String[] a) throws Exception {
        HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        s.setExecutor(Executors.newCachedThreadPool());
        s.createContext("/", x -> {
            int o = ouvertes.incrementAndGet();
            maxOuvertes.accumulateAndGet(o, Math::max);
            try {
                String p = x.getRequestURI().getPath();
                if (p.equals("/direct.m3u8")) {
                    repondre(x, 200, liste("", "seg/").getBytes());
                } else if (p.equals("/maitre.m3u8")) {
                    x.getResponseHeaders().add("Location", "/cdn/maitre.m3u8");
                    repondre(x, 302, new byte[0]);
                } else if (p.equals("/cdn/maitre.m3u8")) {
                    repondre(x, 200, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nbas.m3u8\n#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=9,BANDWIDTH=900\n../direct.m3u8\n".getBytes());
                } else if (p.equals("/chiffre.m3u8")) {
                    repondre(x, 200, liste("#EXT-X-KEY:METHOD=AES-128,URI=\"k\"\n", "seg/").getBytes());
                } else if (p.equals("/gros.m3u8")) {
                    repondre(x, 200, liste("", "gros/").getBytes());
                } else if (p.startsWith("/seg/") || p.startsWith("/gros/")) {
                    int n = Integer.parseInt(p.replaceAll("\\D", ""));
                    if (n % 7 == 0 && pannes.incrementAndGet() % 2 == 1) repondre(x, 503, new byte[0]);
                    else repondre(x, 200, morceau(n, p.startsWith("/gros/") ? 188 * 20000 : TAILLE));
                } else if (p.equals("/brut.ts")) {
                    x.sendResponseHeaders(200, 0);
                    OutputStream out = x.getResponseBody();
                    for (int i = 0; i < 200; i++) { out.write(morceau(i, 1880)); out.flush(); Thread.sleep(50); }
                } else {
                    repondre(x, 404, new byte[0]);
                }
            } catch (InterruptedException | java.io.IOException e) {
                // client parti
            } finally {
                ouvertes.decrementAndGet();
                x.close();
            }
        });
        s.start();
        String base = "http://127.0.0.1:" + s.getAddress().getPort();
        File tmp = Files.createTempDirectory("essai").toFile();

        System.out.println("— HLS —");
        Suivi e = new Suivi();
        DirectDiffere d = new DirectDiffere(new File(tmp, "a"), 1L << 30, 1800000, base + "/direct.m3u8", base + "/brut.ts", 2.0, e);
        d.demarrer();
        est("prêt", e.pret.await(5, TimeUnit.SECONDS));
        int premier = numero(lire(d, 0, 188), 0);
        est("commence où l'image s'est arrêtée (2 s = 4 morceaux en arrière) : " + (bordServi - premier), bordServi - premier == 4);
        // Plus que ce qui est reçu : la lecture attend la suite au bord du direct.
        est("14 morceaux à la suite, sans trou ni doublon, malgré des 503", suite(lire(d, 0, 14 * TAILLE), premier));
        est("durée enregistrée", d.tempsFin() >= 7000 && d.tempsFin() < 9000);
        est("repère à 3 s = 6e morceau", d.octetPour(3100) == 6L * TAILLE && d.tempsPour(3100) == 3000);
        est("une seule connexion à la fois (max " + maxOuvertes.get() + ")", maxOuvertes.get() == 1);
        final boolean[] libere = new boolean[1];
        final DirectDiffere dd = d;
        Thread t = new Thread(() -> { try { dd.lire(1L << 40, new byte[10], 0, 10); } catch (Exception ex) { libere[0] = true; } });
        t.start();
        Thread.sleep(200);
        d.arreter();
        t.join(2000);
        Thread.sleep(500);
        est("arrêt : lecture en attente libérée", libere[0]);
        est("arrêt : fichiers effacés", new File(tmp, "a").list().length == 0);

        System.out.println("— Redirection et plusieurs qualités —");
        e = new Suivi();
        d = new DirectDiffere(new File(tmp, "b"), 1L << 30, 1800000, base + "/maitre.m3u8", null, 1, e);
        d.demarrer();
        est("meilleure qualité suivie", e.pret.await(5, TimeUnit.SECONDS) && suite(lire(d, 0, TAILLE), numero(lire(d, 0, 188), 0)));
        d.arreter();

        System.out.println("— Chiffré —");
        e = new Suivi();
        d = new DirectDiffere(new File(tmp, "c"), 1L << 30, 1800000, base + "/chiffre.m3u8", null, 1, e);
        d.demarrer();
        est("refusé, avec la raison", e.echec.await(5, TimeUnit.SECONDS) && "flux chiffré".equals(e.cause));

        System.out.println("— TS brut —");
        e = new Suivi();
        d = new DirectDiffere(new File(tmp, "d"), 1L << 30, 1800000, base + "/absent.m3u8", base + "/brut.ts", 1, e);
        d.demarrer();
        est("prêt sans version HLS", e.pret.await(6, TimeUnit.SECONDS));
        est("repère à l'heure reçue", Math.abs(d.octetPour(2000) / 1880 - 40) < 25);
        d.arreter();

        System.out.println("— Place limitée —");
        e = new Suivi();
        d = new DirectDiffere(new File(tmp, "e"), 20L << 20, 1800000, base + "/gros.m3u8", null, 4, e);
        d.demarrer();
        Thread.sleep(6000);
        long taille = 0;
        for (File f : new File(tmp, "e").listFiles()) taille += f.length();
        est("reste sous la limite : " + (taille >> 20) + " Mo", taille <= (29L << 20));
        long debut = d.tempsDebut();
        est("le début avance : " + debut + " ms", debut > 0);
        byte[] b = lire(d, d.octetPour(debut), 188);
        est("le plus ancien passage se relit", b[0] == 0x47);
        boolean efface = false;
        try { d.lire(0, b, 0, 188); } catch (java.io.IOException x) { efface = true; }
        est("le passage effacé est signalé", efface);
        d.arreter();
        Thread.sleep(300);
        s.stop(0);
        System.out.println("\n=== " + ok + " réussis, " + ko + " échoués ===");
        System.exit(ko > 0 ? 1 : 0);
    }
}
