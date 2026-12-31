package ai.agentstudio.android

import ai.agentstudio.android.data.ApprovalOpId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Kernel acceptance E40 (I23, I24): Deterministic approval op_id & notification secret redaction. */
class ApprovalOpIdTest {
    @Test
    fun generatesDeterministicIdempotentOpId() {
        val a = ApprovalOpId.forApproval("run-42", "appr-9", "approve")
        val b = ApprovalOpId.forApproval("run-42", "appr-9", "approve")
        val c = ApprovalOpId.forApproval("run-42", "appr-9", "deny")
        assertEquals(a, b)
        assertNotEquals(a, c)
        assertTrue(a.startsWith("android:run-42:appr-9:"))
    }

    @Test
    fun redactsSecretsFromNotificationText() {
        val raw = "curl https://api.example.com/?token=secret123 -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig789012345' sk-proj1234567890abcdef"
        val clean = ApprovalOpId.redactForNotification(raw, 200)
        assertFalse(clean.contains("secret123"))
        assertFalse(clean.contains("sk-proj1234567890abcdef"))
        assertFalse(clean.contains("eyJhbGciOiJIUzI1NiJ9"))
        assertTrue(clean.contains("[REDACTED]"))
    }
}
