package ai.agentstudio.android.util

import android.content.Context
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.Locale

/**
 * Zero-GMS native Android TextToSpeech controller for hands-free voice read-aloud of Muse replies
 * and morning digest briefings (Wave AA2-B / I23).
 */
class VoiceTtsController(context: Context) {
    private val appContext = context.applicationContext
    private val _speakingKey = MutableStateFlow<String?>(null)
    val speakingKey: StateFlow<String?> = _speakingKey.asStateFlow()

    @Volatile
    private var tts: TextToSpeech? = null
    @Volatile
    private var ready: Boolean = false
    @Volatile
    private var pendingSpeak: Pair<String, String>? = null

    private fun ensureInit() {
        if (tts != null) return
        tts = TextToSpeech(appContext) { status ->
            if (status == TextToSpeech.SUCCESS) {
                ready = true
                tts?.setOnUtteranceProgressListener(
                    object : UtteranceProgressListener() {
                        override fun onStart(utteranceId: String?) {
                            if (!utteranceId.isNullOrBlank()) _speakingKey.value = utteranceId
                        }

                        override fun onDone(utteranceId: String?) {
                            if (_speakingKey.value == utteranceId) _speakingKey.value = null
                        }

                        @Deprecated("Deprecated in Java")
                        override fun onError(utteranceId: String?) {
                            if (_speakingKey.value == utteranceId) _speakingKey.value = null
                        }

                        override fun onError(utteranceId: String?, errorCode: Int) {
                            if (_speakingKey.value == utteranceId) _speakingKey.value = null
                        }
                    },
                )
                val queued = pendingSpeak
                pendingSpeak = null
                if (queued != null) speakNow(queued.first, queued.second)
            } else {
                ready = false
                pendingSpeak = null
                _speakingKey.value = null
            }
        }
    }

    fun toggleSpeak(key: String, rawMarkdown: String) {
        if (_speakingKey.value == key) {
            stop()
            return
        }
        val clean = prepareSpeechText(rawMarkdown)
        if (clean.isBlank()) return
        if (ready && tts != null) {
            speakNow(key, clean)
        } else {
            pendingSpeak = key to clean
            _speakingKey.value = key
            ensureInit()
        }
    }

    private fun speakNow(key: String, cleanText: String) {
        val engine = tts ?: return
        val locale = if (containsCjk(cleanText)) Locale.SIMPLIFIED_CHINESE else Locale.US
        runCatching { engine.language = locale }
        _speakingKey.value = key
        val res = runCatching { engine.speak(cleanText, TextToSpeech.QUEUE_FLUSH, null, key) }.getOrDefault(TextToSpeech.ERROR)
        if (res != TextToSpeech.SUCCESS) {
            _speakingKey.value = null
        }
    }

    fun stop() {
        pendingSpeak = null
        _speakingKey.value = null
        runCatching { tts?.stop() }
    }

    fun shutdown() {
        pendingSpeak = null
        _speakingKey.value = null
        val engine = tts
        tts = null
        ready = false
        runCatching {
            engine?.stop()
            engine?.shutdown()
        }
    }

    companion object {
        private val CODE_BLOCK_RE = Regex("```[\\s\\S]*?```")
        private val MD_LINK_RE = Regex("\\[([^\\]]+)]\\([^)]+\\)")
        private val URL_RE = Regex("(?i)\\b(?:https?|wss?|agentstudio|ssh)://\\S+")
        private val MD_HEADING_QUOTE_RE = Regex("(?m)^(?:\\s*#{1,6}\\s+|\\s*>\\s*)")
        private val MD_SYNTAX_RE = Regex("[`*_~|]+")

        fun containsCjk(text: String): Boolean = text.any { ch ->
            val code = ch.code
            code in 0x4E00..0x9FFF || code in 0x3400..0x4DBF
        }

        /** Strip code fences, markdown markers, URLs, and any secret tokens before spoken playback (I23). */
        fun prepareSpeechText(markdown: String, maxChars: Int = 1800): String {
            if (markdown.isBlank()) return ""
            var s = CODE_BLOCK_RE.replace(markdown, "，代码片段已略，")
            s = MD_LINK_RE.replace(s) { it.groupValues[1] }
            s = URL_RE.replace(s, "")
            s = MD_HEADING_QUOTE_RE.replace(s, "")
            s = MD_SYNTAX_RE.replace(s, " ")
            s = MobileWireOps.redactSecrets(s, maxChars)
            return s.replace(Regex("\\s+"), " ").trim()
        }
    }
}
