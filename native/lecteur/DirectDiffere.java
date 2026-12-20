package com.laurent.iptvlecteur;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/**
 * Pause et retour en arrière sur un direct : la chaîne est enregistrée sur le
 * disque de l'appareil à partir du moment où l'on met en pause, et relue de là.
 *
 * Rien ne tourne tant qu'on regarde normalement : la lecture ordinaire ne
 * passe pas par ici, et la mémoire flash de la TV n'est pas usée pour rien.
 * L'appelant arrête son lecteur AVANT de démarrer l'enregistrement : beaucoup
 * d'abonnements IPTV n'acceptent qu'une connexion à la fois.
 *
 * Deux formes de flux, ramenées à une seule suite d'octets MPEG-TS :
 *  - HLS (.m3u8), essayé d'abord : le serveur garde les dernières dizaines de
 *    secondes, on reprend donc exactement où l'image s'est arrêtée ;
 *  - TS brut, à défaut : on repart de l'instant présent.
 *
 * Sans dépendance Android, pour être testé hors de l'appareil
 * (native/lecteur/test/EssaiDirectDiffere.java).
 */
public class DirectDiffere {
    public interface Ecouteur {
        /** Première image disponible : la relecture peut commencer. */
        void pret();

        /** La chaîne ne se prête pas au différé, ou la réception est perdue. */
        void echec(String cause);
    }

    private static final int TAILLE_BLOC = 8 * 1024 * 1024;
    private static final int MAX_LISTE = 2 * 1024 * 1024;
    private static final long ATTENTE_LECTURE_MS = 15000;
    private static final long PANNE_MAX_MS = 60000;

    private static final class Bloc {
        final long debut;
        final File fichier;
        long taille = 0;

        Bloc(long debut, File fichier) {
            this.debut = debut;
            this.fichier = fichier;
        }
    }

    /** Repère : à cet octet commence cet instant (ms depuis le début). */
    private static final class Repere {
        final long octet;
        final long temps;

        Repere(long octet, long temps) {
            this.octet = octet;
            this.temps = temps;
        }
    }

    /** Flux que cette classe ne sait pas enregistrer (chiffré, fMP4…). */
    private static final class NonPrisEnCharge extends IOException {
        NonPrisEnCharge(String m) {
            super(m);
        }
    }

    private final File dossier;
    private final long maxOctets;
    private final long maxMs;
    private final String urlHls;
    private final String urlTs;
    private final double reculS;
    private final Ecouteur ecouteur;

    private final ArrayDeque<Bloc> blocs = new ArrayDeque<>();
    private final ArrayList<Repere> reperes = new ArrayList<>();
    private RandomAccessFile ecriture;
    private long fin = 0;
    private long tempsFin = 0;
    private boolean pretSignale = false;
    private volatile boolean arrete = false;
    private volatile HttpURLConnection connexion;

    /**
     * @param reculS retard de l'image affichée sur le bord du direct, en
     *               secondes : l'enregistrement HLS commence ce temps-là en arrière.
     */
    public DirectDiffere(File dossier, long maxOctets, long maxMs, String urlHls, String urlTs,
            double reculS, Ecouteur ecouteur) {
        this.dossier = dossier;
        this.maxOctets = maxOctets;
        this.maxMs = maxMs;
        this.urlHls = urlHls;
        this.urlTs = urlTs;
        this.reculS = reculS;
        this.ecouteur = ecouteur;
    }

    public void demarrer() {
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                tourner();
            }
        }, "direct-differe");
        t.setDaemon(true);
        t.start();
    }

    /** Arrête tout et efface l'enregistrement. Ne bloque pas. */
    public void arreter() {
        arrete = true;
        final HttpURLConnection c = connexion;
        synchronized (this) {
            notifyAll();
        }
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                if (c != null) {
                    c.disconnect();
                }
                synchronized (DirectDiffere.this) {
                    fermerEcriture();
                    for (Bloc b : blocs) {
                        b.fichier.delete();
                    }
                    blocs.clear();
                }
            }
        }, "direct-differe-fin");
        t.setDaemon(true);
        t.start();
    }

    /** Efface ce qu'une fermeture brutale de l'appli aurait laissé. */
    public static void nettoyer(File dossier) {
        File[] restes = dossier.listFiles();
        if (restes != null) {
            for (File f : restes) {
                if (f.getName().startsWith("differe-")) {
                    f.delete();
                }
            }
        }
    }

    // ---------- Consultation ----------

    public synchronized long tempsFin() {
        return tempsFin;
    }

    public synchronized long tempsDebut() {
        return reperes.isEmpty() ? 0 : reperes.get(0).temps;
    }

    private Repere repere(long temps) {
        Repere r = null;
        for (Repere x : reperes) {
            if (r != null && x.temps > temps) {
                break;
            }
            r = x;
        }
        return r;
    }

    /** Octet d'où relire pour reprendre à cet instant (au plus près avant). */
    public synchronized long octetPour(long temps) {
        Repere r = repere(temps);
        return r == null ? 0 : r.octet;
    }

    /** Instant exact du repère choisi par octetPour(). */
    public synchronized long tempsPour(long temps) {
        Repere r = repere(temps);
        return r == null ? 0 : r.temps;
    }

    /** Lit à partir de cet octet ; attend la suite si elle n'est pas arrivée. */
    public int lire(long position, byte[] tampon, int decalage, int longueur) throws IOException {
        File fichier;
        long dansBloc;
        int n;
        synchronized (this) {
            long limite = System.nanoTime() + ATTENTE_LECTURE_MS * 1000000L;
            while (!arrete && position >= fin) {
                long reste = (limite - System.nanoTime()) / 1000000L;
                if (reste <= 0) {
                    throw new IOException("suite du direct non reçue");
                }
                try {
                    wait(reste);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    throw new java.io.InterruptedIOException();
                }
            }
            if (arrete) {
                throw new IOException("différé arrêté");
            }
            Bloc bloc = null;
            for (Bloc b : blocs) {
                if (position >= b.debut && position < b.debut + b.taille) {
                    bloc = b;
                    break;
                }
            }
            if (bloc == null) {
                throw new IOException("passage effacé");
            }
            fichier = bloc.fichier;
            dansBloc = position - bloc.debut;
            n = (int) Math.min(longueur, bloc.taille - dansBloc);
        }
        try (RandomAccessFile f = new RandomAccessFile(fichier, "r")) {
            f.seek(dansBloc);
            return f.read(tampon, decalage, n);
        }
    }

    // ---------- Enregistrement ----------

    private void tourner() {
        String cause = "cette chaîne ne le permet pas";
        try {
            dossier.mkdirs();
            nettoyer(dossier);
            if (urlHls != null) {
                try {
                    enregistrerHls();
                    return;
                } catch (IOException e) {
                    // Rien d'enregistré : le TS brut peut encore servir. Sinon
                    // la suite ne se raccorderait pas, on s'arrête là.
                    if (arrete || fin > 0 || urlTs == null) {
                        throw e;
                    }
                }
            }
            if (urlTs != null) {
                enregistrerTs();
            }
        } catch (NonPrisEnCharge e) {
            cause = e.getMessage();
        } catch (IOException e) {
            cause = "réception interrompue";
        } catch (RuntimeException e) {
            cause = "erreur interne";
        }
        if (!arrete) {
            ecouteur.echec(cause);
        }
    }

    private synchronized void ecrire(byte[] b, int n) throws IOException {
        if (arrete) {
            throw new IOException("arrêté");
        }
        Bloc dernier = blocs.peekLast();
        if (dernier == null || dernier.taille >= TAILLE_BLOC) {
            fermerEcriture();
            dernier = new Bloc(fin, new File(dossier, "differe-" + System.nanoTime() + ".ts"));
            ecriture = new RandomAccessFile(dernier.fichier, "rw");
            blocs.add(dernier);
        }
        ecriture.write(b, 0, n);
        dernier.taille += n;
        fin += n;
        while (blocs.size() > 1 && (fin - blocs.peekFirst().debut > maxOctets || tropVieux())) {
            blocs.pollFirst().fichier.delete();
            long debut = blocs.peekFirst().debut;
            while (reperes.size() > 1 && reperes.get(0).octet < debut) {
                reperes.remove(0);
            }
        }
        notifyAll();
    }

    private boolean tropVieux() {
        // Le deuxième bloc suffit à garder la durée voulue : le premier part.
        java.util.Iterator<Bloc> it = blocs.iterator();
        it.next();
        long suivant = it.next().debut;
        long temps = tempsFin;
        for (Repere r : reperes) {
            if (r.octet >= suivant) {
                temps = r.temps;
                break;
            }
        }
        return tempsFin - temps > maxMs;
    }

    private void fermerEcriture() {
        if (ecriture != null) {
            try {
                ecriture.close();
            } catch (IOException e) {
                // rien à faire de plus
            }
            ecriture = null;
        }
    }

    private synchronized void poserRepere() {
        reperes.add(new Repere(fin, tempsFin));
    }

    private synchronized void avancer(long ms) {
        tempsFin += ms;
    }

    private void signalerPret() {
        if (!pretSignale && !arrete) {
            pretSignale = true;
            ecouteur.pret();
        }
    }

    // --- TS brut : une seule connexion, gardée ouverte ---

    private void enregistrerTs() throws IOException {
        long derniereReception = System.nanoTime();
        byte[] tampon = new byte[64 * 1024];
        while (!arrete) {
            try {
                HttpURLConnection c = ouvrir(urlTs);
                try (InputStream in = c.getInputStream()) {
                    long dernierRepere = 0;
                    long horloge = System.nanoTime();
                    int n;
                    while (!arrete && (n = in.read(tampon)) > 0) {
                        long t = System.nanoTime();
                        if (fin == 0 && tampon[0] != 0x47) {
                            throw new NonPrisEnCharge("format non pris en charge");
                        }
                        avancer((t - horloge) / 1000000L);
                        horloge += (t - horloge) / 1000000L * 1000000L;
                        if (dernierRepere == 0 || t - dernierRepere > 1000000000L) {
                            poserRepere();
                            dernierRepere = t;
                        }
                        ecrire(tampon, n);
                        derniereReception = t;
                        if (tempsFin() > 2000) {
                            signalerPret();
                        }
                    }
                } finally {
                    c.disconnect();
                }
            } catch (NonPrisEnCharge e) {
                throw e;
            } catch (IOException e) {
                if (fin == 0) {
                    throw e;
                }
            }
            if (System.nanoTime() - derniereReception > PANNE_MAX_MS * 1000000L) {
                throw new IOException("plus rien reçu");
            }
            dormir(1000);
        }
    }

    // --- HLS : la liste est relue, les nouveaux morceaux mis bout à bout ---

    private static final class Morceau {
        long numero;
        double duree;
        String url;
    }

    private void enregistrerHls() throws IOException {
        String liste = urlHls;
        long dernier = -1;
        boolean premierTour = true;
        int echecs = 0;
        long derniereReception = System.nanoTime();
        while (!arrete) {
            double cible = 4;
            boolean nouveau = false;
            try {
                String[] finale = new String[1];
                String texte = telechargerTexte(liste, finale);
                if (!texte.startsWith("#EXTM3U")) {
                    throw new NonPrisEnCharge("format non pris en charge");
                }
                if (texte.contains("#EXT-X-STREAM-INF")) {
                    liste = meilleureVariante(texte, finale[0]);
                    continue;
                }
                List<Morceau> morceaux = new ArrayList<>();
                cible = lireListe(texte, finale[0], morceaux);
                if (premierTour && !morceaux.isEmpty()) {
                    dernier = depart(morceaux) - 1;
                    premierTour = false;
                } else if (!morceaux.isEmpty() && morceaux.get(morceaux.size() - 1).numero < dernier) {
                    // Numérotation repartie de zéro côté serveur.
                    dernier = morceaux.get(0).numero - 1;
                }
                for (Morceau m : morceaux) {
                    if (arrete) {
                        return;
                    }
                    if (m.numero <= dernier) {
                        continue;
                    }
                    telechargerMorceau(m);
                    dernier = m.numero;
                    nouveau = true;
                    derniereReception = System.nanoTime();
                    signalerPret();
                }
                echecs = 0;
                if (texte.contains("#EXT-X-ENDLIST")) {
                    return;
                }
            } catch (NonPrisEnCharge e) {
                throw e;
            } catch (IOException e) {
                echecs++;
                // 404 : pas de version HLS, inutile d'insister. Les autres refus
                // passent souvent (connexion précédente pas encore libérée).
                if (fin == 0 && (echecs >= 3 || "réponse 404".equals(e.getMessage()))) {
                    throw e;
                }
            }
            if (System.nanoTime() - derniereReception > PANNE_MAX_MS * 1000000L) {
                throw new IOException("plus rien reçu");
            }
            dormir(nouveau ? (long) (Math.max(1, Math.min(cible, 10)) * 500) : 1000);
        }
    }

    private long depart(List<Morceau> morceaux) {
        double recul = 0;
        for (int i = morceaux.size() - 1; i >= 0; i--) {
            recul += morceaux.get(i).duree;
            if (recul >= reculS) {
                return morceaux.get(i).numero;
            }
        }
        return morceaux.get(0).numero;
    }

    private static String meilleureVariante(String texte, String base) throws IOException {
        // Son dans une liste à part : les mettre bout à bout donnerait une
        // image muette.
        for (String l : texte.split("\n")) {
            if (l.startsWith("#EXT-X-MEDIA:") && l.contains("TYPE=AUDIO") && l.contains("URI=")) {
                throw new NonPrisEnCharge("son et image séparés");
            }
        }
        String meilleure = null;
        long debit = -1;
        String[] lignes = texte.split("\n");
        for (int i = 0; i < lignes.length; i++) {
            if (!lignes[i].startsWith("#EXT-X-STREAM-INF")) {
                continue;
            }
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("[:,]BANDWIDTH=(\\d+)").matcher(lignes[i]);
            long d = m.find() ? Long.parseLong(m.group(1)) : 0;
            for (int j = i + 1; j < lignes.length; j++) {
                String u = lignes[j].trim();
                if (!u.isEmpty() && !u.startsWith("#")) {
                    if (d > debit) {
                        debit = d;
                        meilleure = new URL(new URL(base), u).toString();
                    }
                    break;
                }
            }
        }
        if (meilleure == null) {
            throw new NonPrisEnCharge("format non pris en charge");
        }
        return meilleure;
    }

    private static double lireListe(String texte, String base, List<Morceau> morceaux) throws IOException {
        long numero = 0;
        double cible = 4;
        double duree = 0;
        URL racine = new URL(base);
        for (String brut : texte.split("\n")) {
            String l = brut.trim();
            if (l.startsWith("#EXT-X-KEY") && !l.contains("METHOD=NONE")) {
                throw new NonPrisEnCharge("flux chiffré");
            } else if (l.startsWith("#EXT-X-MAP") || l.startsWith("#EXT-X-BYTERANGE")) {
                throw new NonPrisEnCharge("format non pris en charge");
            } else if (l.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
                numero = (long) nombre(l.substring(22), 0);
            } else if (l.startsWith("#EXT-X-TARGETDURATION:")) {
                cible = nombre(l.substring(22), 4);
            } else if (l.startsWith("#EXTINF:")) {
                int v = l.indexOf(',');
                duree = nombre(l.substring(8, v < 0 ? l.length() : v), cible);
            } else if (!l.isEmpty() && !l.startsWith("#")) {
                Morceau m = new Morceau();
                m.numero = numero++;
                m.duree = duree > 0 ? duree : cible;
                m.url = new URL(racine, l).toString();
                morceaux.add(m);
                duree = 0;
            }
        }
        return cible;
    }

    private static double nombre(String s, double defaut) {
        try {
            return Double.parseDouble(s.trim());
        } catch (NumberFormatException e) {
            return defaut;
        }
    }

    // Un morceau entier en mémoire avant de l'écrire : une coupure au milieu
    // laisserait sinon un morceau à moitié enregistré puis répété.
    private void telechargerMorceau(Morceau m) throws IOException {
        IOException derniere = null;
        for (int essai = 0; essai < 3 && !arrete; essai++) {
            try {
                byte[] b = telecharger(m.url, 64 * 1024 * 1024, null);
                if (b.length < 188 || b[0] != 0x47) {
                    if (fin == 0) {
                        throw new NonPrisEnCharge("format non pris en charge");
                    }
                    throw new IOException("morceau illisible");
                }
                poserRepere();
                ecrire(b, b.length);
                avancer(Math.round(m.duree * 1000));
                return;
            } catch (NonPrisEnCharge e) {
                throw e;
            } catch (IOException e) {
                derniere = e;
                dormir(500);
            }
        }
        if (arrete) {
            throw new IOException("arrêté");
        }
        // Morceau perdu en cours de route : on passe au suivant plutôt que de
        // perdre tout le différé.
        if (fin == 0) {
            throw derniere;
        }
    }

    private String telechargerTexte(String url, String[] finale) throws IOException {
        String t = new String(telecharger(url, MAX_LISTE, finale), "UTF-8");
        return t.startsWith("\uFEFF") ? t.substring(1) : t;
    }

    private byte[] telecharger(String url, int max, String[] finale) throws IOException {
        HttpURLConnection c = ouvrir(url);
        try (InputStream in = c.getInputStream()) {
            if (finale != null) {
                finale[0] = c.getURL().toString();
            }
            int attendu = c.getContentLength();
            ByteArrayOutputStream out = new ByteArrayOutputStream(attendu > 0 && attendu <= max ? attendu : 64 * 1024);
            byte[] t = new byte[64 * 1024];
            int n;
            while ((n = in.read(t)) > 0) {
                if (arrete) {
                    throw new IOException("arrêté");
                }
                out.write(t, 0, n);
                if (out.size() > max) {
                    throw new NonPrisEnCharge("format non pris en charge");
                }
            }
            if (attendu > 0 && out.size() < attendu) {
                throw new IOException("morceau incomplet");
            }
            return out.toByteArray();
        } finally {
            c.disconnect();
        }
    }

    // Redirections suivies à la main : HttpURLConnection refuse de passer de
    // http à https, ce que font les adresses de secours des fournisseurs.
    private HttpURLConnection ouvrir(String url) throws IOException {
        for (int i = 0; i < 6; i++) {
            if (arrete) {
                throw new IOException("arrêté");
            }
            HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
            connexion = c;
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(10000);
            c.setReadTimeout(15000);
            c.setRequestProperty("Accept-Encoding", "identity");
            int code = c.getResponseCode();
            if (code >= 300 && code < 400 && c.getHeaderField("Location") != null) {
                url = new URL(new URL(url), c.getHeaderField("Location")).toString();
                c.disconnect();
                continue;
            }
            if (code != 200 && code != 206) {
                c.disconnect();
                throw new IOException("réponse " + code);
            }
            return c;
        }
        throw new IOException("trop de redirections");
    }

    private void dormir(long ms) {
        synchronized (this) {
            if (!arrete) {
                try {
                    wait(ms);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
        }
    }
}
