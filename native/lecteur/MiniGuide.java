package com.laurent.iptvlecteur;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.AbsListView;
import android.widget.AdapterView;
import android.widget.BaseAdapter;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.ProgressBar;
import android.widget.RelativeLayout;
import android.widget.TextView;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Liste des chaînes par-dessus l'image, avec l'émission en cours et la
 * suivante. Les programmes ne sont connus que de la page : le panneau demande
 * ceux des lignes visibles (Hote.demander) et les reçoit par recevoir().
 */
public class MiniGuide {
    public interface Hote {
        void choisir(int index);

        void demander(List<NativePlayerActivity.Channel> chaines);

        void logo(String url, ImageView vue);

        boolean favori(String url);

        void ferme();
    }

    public static class Programme {
        public String titre = "";
        public long debut = 0;
        public long fin = 0;
        public String suivant = "";
        public long suivantDebut = 0;
        long recu = 0;
    }

    private static final int ACCENT = 0xFF3FC7C7;
    private static final int GRIS = 0xFF92A5BA;
    private static final long FERMETURE_MS = 15000;
    // Chaîne sans programme connu : redemandée au bout de ce délai (le guide
    // peut finir de charger entre-temps).
    private static final long REDEMANDE_MS = 60000;

    private final Activity activite;
    private final Hote hote;
    private final LinearLayout panneau;
    private final TextView entete;
    private final ListView liste;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Map<String, Programme> programmes = new HashMap<>();
    private final SimpleDateFormat heure = new SimpleDateFormat("HH:mm", Locale.FRANCE);
    private List<NativePlayerActivity.Channel> chaines = new ArrayList<>();
    private int courante = -1;

    private final Runnable fermeture = new Runnable() {
        @Override
        public void run() {
            fermer();
        }
    };
    private final Runnable demande = new Runnable() {
        @Override
        public void run() {
            if (ouvert()) {
                demanderVisibles();
            }
        }
    };
    private final BaseAdapter adaptateur = new BaseAdapter() {
        @Override
        public int getCount() {
            return chaines.size();
        }

        @Override
        public Object getItem(int i) {
            return chaines.get(i);
        }

        @Override
        public long getItemId(int i) {
            return i;
        }

        @Override
        public View getView(int i, View recyclee, ViewGroup parent) {
            Ligne l = recyclee == null ? new Ligne() : (Ligne) recyclee.getTag();
            l.remplir(i);
            return l.racine;
        }
    };

    private int dp(float v) {
        return Math.round(v * activite.getResources().getDisplayMetrics().density);
    }

    private TextView texte(int sp, int couleur, boolean gras) {
        TextView t = new TextView(activite);
        t.setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, sp);
        t.setTextColor(couleur);
        t.setSingleLine(true);
        t.setEllipsize(TextUtils.TruncateAt.END);
        if (gras) {
            t.setTypeface(Typeface.DEFAULT_BOLD);
        }
        return t;
    }

    private final class Ligne {
        final LinearLayout racine = new LinearLayout(activite);
        final ImageView logo = new ImageView(activite);
        final TextView nom = texte(15, Color.WHITE, true);
        final TextView enCours = texte(13, 0xFFE8EEF6, false);
        final ProgressBar avance = new ProgressBar(activite, null, android.R.attr.progressBarStyleHorizontal);
        final TextView suite = texte(12, GRIS, false);

        Ligne() {
            racine.setTag(this);
            racine.setOrientation(LinearLayout.HORIZONTAL);
            racine.setGravity(Gravity.CENTER_VERTICAL);
            racine.setPadding(dp(12), dp(7), dp(12), dp(7));
            racine.setMinimumHeight(dp(68));
            logo.setScaleType(ImageView.ScaleType.FIT_CENTER);
            LinearLayout.LayoutParams pl = new LinearLayout.LayoutParams(dp(44), dp(32));
            pl.setMarginEnd(dp(12));
            racine.addView(logo, pl);
            LinearLayout col = new LinearLayout(activite);
            col.setOrientation(LinearLayout.VERTICAL);
            racine.addView(col, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
            col.addView(nom);
            col.addView(enCours);
            avance.setMax(1000);
            avance.setProgressTintList(android.content.res.ColorStateList.valueOf(ACCENT));
            avance.setProgressBackgroundTintList(android.content.res.ColorStateList.valueOf(0xFF6B7F95));
            LinearLayout.LayoutParams pa = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(3));
            pa.setMargins(0, dp(3), 0, dp(2));
            col.addView(avance, pa);
            col.addView(suite);
        }

        void remplir(int i) {
            NativePlayerActivity.Channel c = chaines.get(i);
            String n = c.chno == null || c.chno.isEmpty() ? c.name : c.chno + "  " + c.name;
            nom.setText((i == courante ? "▶ " : "") + (hote.favori(c.url) ? "★ " : "") + n);
            nom.setTextColor(i == courante ? ACCENT : Color.WHITE);
            hote.logo(c.logo, logo);
            Programme p = programmes.get(c.url);
            long t = System.currentTimeMillis();
            boolean enAntenne = p != null && !p.titre.isEmpty() && p.fin > t;
            enCours.setVisibility(enAntenne ? View.VISIBLE : View.GONE);
            avance.setVisibility(enAntenne ? View.VISIBLE : View.GONE);
            if (enAntenne) {
                enCours.setText(p.titre);
                avance.setProgress((int) (1000 * Math.max(0, t - p.debut) / Math.max(1, p.fin - p.debut)));
            }
            boolean apres = p != null && !p.suivant.isEmpty();
            suite.setVisibility(apres ? View.VISIBLE : View.GONE);
            if (apres) {
                suite.setText(heure.format(new Date(p.suivantDebut)) + "  " + p.suivant);
            }
        }
    }

    public MiniGuide(Activity activite, RelativeLayout parent, Hote hote, int marge) {
        this.activite = activite;
        this.hote = hote;
        panneau = new LinearLayout(activite);
        panneau.setOrientation(LinearLayout.VERTICAL);
        panneau.setBackgroundColor(0xEB0A1018);
        panneau.setPadding(marge, marge, 0, marge);
        panneau.setElevation(dp(12));
        panneau.setClickable(true);
        entete = texte(13, GRIS, false);
        entete.setPadding(dp(12), dp(8), dp(12), dp(8));
        panneau.addView(entete);
        liste = new ListView(activite);
        liste.setDivider(null);
        liste.setVerticalScrollBarEnabled(false);
        liste.setItemsCanFocus(false);
        liste.setSelector(selecteur());
        liste.setAdapter(adaptateur);
        panneau.addView(liste, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        liste.setOnItemClickListener(new AdapterView.OnItemClickListener() {
            @Override
            public void onItemClick(AdapterView<?> p, View v, int i, long id) {
                fermer();
                MiniGuide.this.hote.choisir(i);
            }
        });
        liste.setOnScrollListener(new AbsListView.OnScrollListener() {
            @Override
            public void onScrollStateChanged(AbsListView v, int etat) {
                activite();
            }

            @Override
            public void onScroll(AbsListView v, int premier, int nb, int total) {
                handler.removeCallbacks(demande);
                handler.postDelayed(demande, 120);
            }
        });
        int ecran = activite.getResources().getDisplayMetrics().widthPixels;
        RelativeLayout.LayoutParams lp = new RelativeLayout.LayoutParams(
                Math.min(dp(400) + marge, Math.round(ecran * 0.88f)), ViewGroup.LayoutParams.MATCH_PARENT);
        lp.addRule(RelativeLayout.ALIGN_PARENT_START);
        panneau.setVisibility(View.GONE);
        parent.addView(panneau, lp);
    }

    private StateListDrawable selecteur() {
        GradientDrawable plein = new GradientDrawable();
        plein.setCornerRadius(dp(10));
        plein.setColor(0xFF1F5F64);
        plein.setStroke(dp(2), Color.WHITE);
        StateListDrawable s = new StateListDrawable();
        s.addState(new int[]{android.R.attr.state_pressed}, plein);
        s.addState(new int[]{android.R.attr.state_focused}, plein);
        s.addState(new int[0], new android.graphics.drawable.ColorDrawable(Color.TRANSPARENT));
        return s;
    }

    public boolean ouvert() {
        return panneau.getVisibility() == View.VISIBLE;
    }

    public int largeur() {
        return panneau.getWidth();
    }

    public void ouvrir(List<NativePlayerActivity.Channel> chaines, int courante, String precedente) {
        this.chaines = chaines;
        this.courante = courante;
        entete.setText(precedente == null ? "Chaînes" : "◀ encore : revenir à " + precedente);
        panneau.setVisibility(View.VISIBLE);
        adaptateur.notifyDataSetChanged();
        liste.setSelectionFromTop(Math.max(0, courante), dp(68) * 2);
        liste.requestFocus();
        activite();
        handler.removeCallbacks(demande);
        handler.postDelayed(demande, 60);
    }

    public void fermer() {
        handler.removeCallbacks(fermeture);
        handler.removeCallbacks(demande);
        if (ouvert()) {
            panneau.setVisibility(View.GONE);
            hote.ferme();
        }
    }

    /** Une touche ou un geste : le panneau reste affiché. */
    public void activite() {
        handler.removeCallbacks(fermeture);
        handler.postDelayed(fermeture, FERMETURE_MS);
    }

    public Programme programme(String url) {
        return programmes.get(url);
    }

    /** À demander à la page : inconnu, terminé, ou vide depuis un moment. */
    public boolean perime(String url) {
        Programme p = programmes.get(url);
        long t = System.currentTimeMillis();
        return p == null || (p.titre.isEmpty() || p.fin <= t) && t - p.recu > REDEMANDE_MS;
    }

    private void demanderVisibles() {
        List<NativePlayerActivity.Channel> voulues = new ArrayList<>();
        int de = Math.max(0, liste.getFirstVisiblePosition() - 4);
        int a = Math.min(chaines.size(), liste.getLastVisiblePosition() + 9);
        for (int i = de; i < a; i++) {
            if (perime(chaines.get(i).url)) {
                voulues.add(chaines.get(i));
            }
        }
        if (!voulues.isEmpty()) {
            hote.demander(voulues);
        }
    }

    public void recevoir(Map<String, Programme> recus) {
        long t = System.currentTimeMillis();
        for (Programme p : recus.values()) {
            p.recu = t;
        }
        programmes.putAll(recus);
        if (ouvert()) {
            adaptateur.notifyDataSetChanged();
        }
    }

    public void detruire() {
        handler.removeCallbacksAndMessages(null);
    }
}
