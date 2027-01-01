package ai.agentstudio.android.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

object StudioColors {
    val Accent = Color(0xFF3B82F6)
    val AccentDark = Color(0xFF60A5FA)
    val Ok = Color(0xFF10B981)
    val Warn = Color(0xFFF59E0B)
    val Danger = Color(0xFFEF4444)
    val DiffAddBgDark = Color(0xFF143524)
    val DiffAddBgLight = Color(0xFFE6F8EE)
    val DiffDelBgDark = Color(0xFF3B191C)
    val DiffDelBgLight = Color(0xFFFDECEC)
}

private val StudioShapes = Shapes(
    extraSmall = RoundedCornerShape(6.dp),
    small = RoundedCornerShape(10.dp),
    medium = RoundedCornerShape(14.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(26.dp),
)

private val StudioTypography = Typography(
    titleLarge = TextStyle(
        fontSize = 20.sp,
        lineHeight = 27.sp,
        fontWeight = FontWeight.SemiBold,
        letterSpacing = (-0.2).sp,
    ),
    titleMedium = TextStyle(
        fontSize = 17.sp,
        lineHeight = 23.sp,
        fontWeight = FontWeight.SemiBold,
        letterSpacing = (-0.1).sp,
    ),
    titleSmall = TextStyle(
        fontSize = 15.sp,
        lineHeight = 21.sp,
        fontWeight = FontWeight.SemiBold,
    ),
    bodyLarge = TextStyle(
        fontSize = 15.5.sp,
        lineHeight = 23.sp,
    ),
    bodyMedium = TextStyle(
        fontSize = 14.5.sp,
        lineHeight = 21.5.sp,
    ),
    bodySmall = TextStyle(
        fontSize = 13.sp,
        lineHeight = 18.5.sp,
    ),
    labelLarge = TextStyle(
        fontSize = 13.5.sp,
        lineHeight = 18.sp,
        fontWeight = FontWeight.Medium,
    ),
    labelMedium = TextStyle(
        fontSize = 12.sp,
        lineHeight = 16.sp,
        fontWeight = FontWeight.Medium,
    ),
    labelSmall = TextStyle(
        fontSize = 11.sp,
        lineHeight = 15.sp,
        fontWeight = FontWeight.Medium,
    ),
)

private val DarkPalette = darkColorScheme(
    primary = StudioColors.AccentDark,
    onPrimary = Color(0xFF0A1426),
    primaryContainer = Color(0xFF1E3254),
    onPrimaryContainer = Color(0xFFDBEAFE),
    secondary = StudioColors.Ok,
    background = Color(0xFF151517),
    onBackground = Color(0xFFF3F4F6),
    surface = Color(0xFF151517),
    onSurface = Color(0xFFF3F4F6),
    surfaceVariant = Color(0xFF1F2024),
    onSurfaceVariant = Color(0xFF9CA3AF),
    surfaceContainerLowest = Color(0xFF111113),
    surfaceContainerLow = Color(0xFF1B1C20),
    surfaceContainer = Color(0xFF212228),
    surfaceContainerHigh = Color(0xFF282A31),
    outline = Color(0xFF343640),
    outlineVariant = Color(0xFF292B33),
    error = StudioColors.Danger,
)

private val LightPalette = lightColorScheme(
    primary = StudioColors.Accent,
    onPrimary = Color.White,
    primaryContainer = Color(0xFFDBEAFE),
    onPrimaryContainer = Color(0xFF1E3A8A),
    secondary = StudioColors.Ok,
    background = Color(0xFFFFFFFF),
    onBackground = Color(0xFF111827),
    surface = Color(0xFFFFFFFF),
    onSurface = Color(0xFF111827),
    surfaceVariant = Color(0xFFF3F4F6),
    onSurfaceVariant = Color(0xFF6B7280),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFF8F9FA),
    surfaceContainer = Color(0xFFF3F4F6),
    surfaceContainerHigh = Color(0xFFEAECEF),
    outline = Color(0xFFD1D5DB),
    outlineVariant = Color(0xFFE5E7EB),
    error = StudioColors.Danger,
)

@Composable
fun StudioTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    MaterialTheme(
        colorScheme = if (darkTheme) DarkPalette else LightPalette,
        shapes = StudioShapes,
        typography = StudioTypography,
        content = content,
    )
}
