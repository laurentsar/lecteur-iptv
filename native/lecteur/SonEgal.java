package com.laurent.iptvlecteur;

import androidx.media3.common.C;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.audio.BaseAudioProcessor;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/** Branche Nivellement sur le son décodé par ExoPlayer (PCM 16 bits). */
final class SonEgal extends BaseAudioProcessor {
    private final Nivellement nivellement = new Nivellement();
    private short[] tampon = new short[0];

    @Override
    protected AudioProcessor.AudioFormat onConfigure(AudioProcessor.AudioFormat format)
            throws AudioProcessor.UnhandledAudioFormatException {
        if (format.encoding != C.ENCODING_PCM_16BIT) {
            throw new AudioProcessor.UnhandledAudioFormatException(format);
        }
        return format;
    }

    @Override
    protected void onFlush() {
        // Nouvelle chaîne ou saut : le niveau est à mesurer de nouveau.
        nivellement.configurer(inputAudioFormat.sampleRate, inputAudioFormat.channelCount);
    }

    @Override
    public void queueInput(ByteBuffer entree) {
        int n = entree.remaining() / 2;
        if (n == 0) {
            return;
        }
        if (tampon.length < n) {
            tampon = new short[n];
        }
        entree.order(ByteOrder.nativeOrder()).asShortBuffer().get(tampon, 0, n);
        entree.position(entree.limit());
        nivellement.traiter(tampon, n);
        ByteBuffer sortie = replaceOutputBuffer(n * 2);
        sortie.asShortBuffer().put(tampon, 0, n);
        sortie.position(0);
        sortie.limit(n * 2);
    }
}
