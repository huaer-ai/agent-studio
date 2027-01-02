package ai.agentstudio.android

import ai.agentstudio.android.data.ApprovalOpId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Kernel acceptance E40 (I23, I24, Q23): Deterministic SHA-256 approval op_id & notification secret redaction. */
class ApprovalOpIdTest {
    @Test
    fun generatesDeterministicIdempotentOpId() {
        val a = ApprovalOpId.forApproval("run-42", "appr-9", "approve")
        val b = ApprovalOpId.forApproval("run-42", "appr-9", "allow")
        val c = ApprovalOpId.forApproval("run-42", "appr-9", "deny")
        assertEquals(a, b)
        assertNotEquals(a, c)
        assertTrue(a.startsWith("android:"))
        assertEquals(48, a.length)
        assertTrue(a.removePrefix("android:").all { it in '0'..'9' || it in 'a'..'f' })
    }

    @Test
    fun redactsSecretsFromNotificationText() {
        val raw = "curl https://u:pass@api.example.com/?token=secret123 -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig789012345' sk-proj1234567890abcdef glpat-abcdefghijklm"
        val clean = ApprovalOpId.redactForNotification(raw, 240)
        assertFalse(clean.contains("secret123"))
        assertFalse(clean.contains("u:pass"))
        assertFalse(clean.contains("sk-proj1234567890abcdef"))
        assertFalse(clean.contains("glpat-abcdefghijklm"))
        assertFalse(clean.contains("eyJhbGciOiJIUzI1NiJ9"))
        assertTrue(clean.contains("[REDACTED]"))
        assertEquals("", ApprovalOpId.redactForNotification("anything", 0))
    }
}
