package com.afrsch.android.audio

import android.content.Context
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.os.Build
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.io.File
import java.util.Locale
import java.util.UUID

/**
 * Handles Android microphone recording (M4A/AAC for `/api/transcriptions`) and audio playback
 * (`/api/tts` via MediaPlayer with automatic fallback to on-device Android TextToSpeech).
 */
class VoiceAudioHelper(private val context: Context) {
    private var recorder: MediaRecorder? = null
    private var recordingFile: File? = null
    private var mediaPlayer: MediaPlayer? = null
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var pendingTtsText: Pair<String, () -> Unit>? = null

    fun startRecording(): File {
        stopRecording()
        val outFile = File(context.cacheDir, "af_rsch_stt_${System.currentTimeMillis()}.m4a")
        val rec = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            MediaRecorder(context)
        } else {
            @Suppress("DEPRECATION")
            MediaRecorder()
        }
        rec.apply {
            setAudioSource(MediaRecorder.AudioSource.MIC)
            setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            setAudioEncodingBitRate(64_000)
            setAudioSamplingRate(16_000)
            setOutputFile(outFile.absolutePath)
            prepare()
            start()
        }
        recorder = rec
        recordingFile = outFile
        return outFile
    }

    fun stopRecording(): File? {
        val file = recordingFile
        try {
            recorder?.stop()
        } catch (_: Throwable) {
            // Short tap / stop error
        }
        try {
            recorder?.release()
        } catch (_: Throwable) {}
        recorder = null
        recordingFile = null
        return if (file != null && file.exists() && file.length() > 0L) file else null
    }

    fun playAudioBytes(bytes: ByteArray, contentType: String, onFinished: () -> Unit) {
        stopPlayback()
        val ext = when {
            contentType.contains("wav") -> "wav"
            contentType.contains("ogg") || contentType.contains("opus") -> "ogg"
            contentType.contains("mp4") || contentType.contains("m4a") -> "m4a"
            else -> "mp3"
        }
        val tmp = File(context.cacheDir, "af_rsch_tts_${System.currentTimeMillis()}.$ext")
        tmp.writeBytes(bytes)

        val mp = MediaPlayer()
        mediaPlayer = mp
        mp.setDataSource(tmp.absolutePath)
        mp.setOnCompletionListener {
            stopPlayback()
            tmp.delete()
            onFinished()
        }
        mp.setOnErrorListener { _, _, _ ->
            stopPlayback()
            tmp.delete()
            onFinished()
            true
        }
        mp.prepare()
        mp.start()
    }

    fun speakLocalFallback(text: String, onFinished: () -> Unit) {
        stopPlayback()
        val clean = sanitizeForSpeech(text)
        if (clean.isBlank()) {
            onFinished()
            return
        }
        if (tts == null) {
            pendingTtsText = clean to onFinished
            tts = TextToSpeech(context) { status ->
                if (status == TextToSpeech.SUCCESS) {
                    tts?.language = Locale.US
                    ttsReady = true
                    pendingTtsText?.let { (txt, cb) ->
                        pendingTtsText = null
                        speakNow(txt, cb)
                    }
                } else {
                    pendingTtsText?.second?.invoke()
                    pendingTtsText = null
                }
            }
        } else if (ttsReady) {
            speakNow(clean, onFinished)
        } else {
            pendingTtsText = clean to onFinished
        }
    }

    private fun speakNow(text: String, onFinished: () -> Unit) {
        val engine = tts ?: run {
            onFinished()
            return
        }
        val uttId = UUID.randomUUID().toString()
        engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}
            override fun onDone(utteranceId: String?) {
                onFinished()
            }

            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) {
                onFinished()
            }
        })
        engine.speak(text.take(3800), TextToSpeech.QUEUE_FLUSH, null, uttId)
    }

    fun stopPlayback() {
        try {
            mediaPlayer?.stop()
        } catch (_: Throwable) {}
        try {
            mediaPlayer?.release()
        } catch (_: Throwable) {}
        mediaPlayer = null
        try {
            tts?.stop()
        } catch (_: Throwable) {}
    }

    fun release() {
        stopRecording()
        stopPlayback()
        try {
            tts?.shutdown()
        } catch (_: Throwable) {}
        tts = null
        ttsReady = false
    }

    companion object {
        fun sanitizeForSpeech(markdown: String): String {
            return markdown
                .replace(Regex("```[\\s\\S]*?```"), " ")
                .replace(Regex("<uiblock[^>]*>.*?</uiblock>"), " ")
                .replace(Regex("\\[\\d+]"), "")
                .replace(Regex("\\[([^\\]]+)]\\([^)]+\\)"), "$1")
                .replace(Regex("[#*_`>~|]"), " ")
                .replace(Regex("\\s+"), " ")
                .trim()
        }
    }
}
