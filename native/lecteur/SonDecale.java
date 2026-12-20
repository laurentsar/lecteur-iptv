package com.laurent.iptvlecteur;

import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.audio.ForwardingAudioSink;

/** Réglage « Décalage du son ». L'image suit l'horloge du son : on annonce une
 * position décalée, et c'est l'image qui attend ou se presse. Le son lui-même
 * n'est pas touché, le réglage vaut donc aussi pour un son Dolby envoyé tel quel. */
final class SonDecale extends ForwardingAudioSink {
    private volatile long decalageUs = 0;

    SonDecale(AudioSink sortie) {
        super(sortie);
    }

    /** Positif : son retardé par rapport à l'image. Négatif : son avancé. */
    void regler(int ms) {
        decalageUs = ms * 1000L;
    }

    @Override
    public long getCurrentPositionUs(boolean sourceEnded) {
        long p = super.getCurrentPositionUs(sourceEnded);
        return p == CURRENT_POSITION_NOT_SET ? p : p + decalageUs;
    }
}
