package ai.agentstudio.android.util

data class LiveRunSummary(
    val runId: String,
    val sessionId: String?,
    val workspaceId: String?,
    val backend: String,
    val label: String,
    val state: String,
    val pendingApprovalId: String?,
)

data class SharedIntakePayload(
    val text: String = "",
    val subject: String = "",
    val imageUris: List<String> = emptyList(),
)
