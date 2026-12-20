package com.laurent.iptvlecteur;

import android.net.Uri;
import androidx.annotation.Nullable;
import androidx.media3.common.C;
import androidx.media3.datasource.BaseDataSource;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import java.io.IOException;

/** Donne à ExoPlayer le direct enregistré par DirectDiffere, depuis un octet. */
public class SourceDifferee extends BaseDataSource {
    static final String SCHEMA = "differe";

    private final DirectDiffere differe;
    private Uri uri;
    private long position;
    private boolean ouverte = false;

    private SourceDifferee(DirectDiffere differe) {
        super(false);
        this.differe = differe;
    }

    static Uri adresse(long octet) {
        return Uri.parse(SCHEMA + "://direct/flux.ts?depart=" + octet);
    }

    static DataSource.Factory fabrique(final DirectDiffere differe) {
        return new DataSource.Factory() {
            @Override
            public DataSource createDataSource() {
                return new SourceDifferee(differe);
            }
        };
    }

    @Override
    public long open(DataSpec spec) throws IOException {
        uri = spec.uri;
        String depart = uri.getQueryParameter("depart");
        position = (depart == null ? 0 : Long.parseLong(depart)) + spec.position;
        transferInitializing(spec);
        ouverte = true;
        transferStarted(spec);
        return C.LENGTH_UNSET;
    }

    @Override
    public int read(byte[] tampon, int decalage, int longueur) throws IOException {
        if (longueur == 0) {
            return 0;
        }
        int n = differe.lire(position, tampon, decalage, longueur);
        if (n > 0) {
            position += n;
            bytesTransferred(n);
        }
        return n;
    }

    @Nullable
    @Override
    public Uri getUri() {
        return uri;
    }

    @Override
    public void close() {
        if (ouverte) {
            ouverte = false;
            transferEnded();
        }
    }
}
