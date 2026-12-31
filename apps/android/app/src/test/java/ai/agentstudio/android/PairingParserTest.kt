package ai.agentstudio.android

import ai.agentstudio.android.data.PairingParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Kernel acceptance E39 (I22, I23): Pairing URI/URL parsing, scheme validation & token redaction. */
class PairingParserTest {
    @Test
    fun parsesDirectLoginUrlWithLanHttp() {
        val res = PairingParser.parseInput("http://10.147.18.30:3091/?token=abc_123456").getOrThrow()
        assertEquals("http://10.147.18.30:3091", res.origin)
        assertEquals("abc_123456", res.token)
        assertEquals("10.147.18.30", res.suggestedName)
        assertTrue(res.isCleartext)
    }

    @Test
    fun parsesDeepLinkPairUri() {
        val uri = "agentstudio://pair?url=https%3A%2F%2Fstudio.example.com%2F%3Ftoken%3Dsec999&name=HomeLab"
        val res = PairingParser.parseInput(uri).getOrThrow()
        assertEquals("https://studio.example.com", res.origin)
        assertEquals("sec999", res.token)
        assertEquals("HomeLab", res.suggestedName)
        assertFalse(res.isCleartext)
    }

    @Test
    fun infersHttpForPrivateIpAndHttpsForPublicDomain() {
        val lan = PairingParser.parseInput("192.168.1.50:3091", fallbackToken = "tok1").getOrThrow()
        assertEquals("http://192.168.1.50:3091", lan.origin)
        assertTrue(lan.isCleartext)

        val pub = PairingParser.parseInput("console.example.org", fallbackToken = "tok2").getOrThrow()
        assertEquals("https://console.example.org", pub.origin)
        assertFalse(pub.isCleartext)
    }

    @Test
    fun rejectsUnsafeSchemesUserInfoAndMissingToken() {
        assertTrue(PairingParser.parseInput("javascript:alert(1)", fallbackToken = "t").isFailure)
        assertTrue(PairingParser.parseInput("https://user:pass@example.com/?token=t").isFailure)
        assertTrue(PairingParser.parseInput("http://10.147.18.30:3091/").isFailure)
    }

    @Test
    fun redactsTokenFromUrl() {
        assertEquals(
            "http://10.147.18.30:3091/?token=REDACTED&tab=inbox",
            PairingParser.redactUrl("http://10.147.18.30:3091/?token=supersecret&tab=inbox"),
        )
    }
}
