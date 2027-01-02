-keepattributes *Annotation*, InnerClasses, Signature
-dontnote kotlinx.serialization.AnnotationsKt

# Preserve kotlinx.serialization serializers & companions across data and branch util DTO packages.
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class ai.agentstudio.android.data.**$$serializer { *; }
-keep,includedescriptorclasses class ai.agentstudio.android.util.**$$serializer { *; }
-keepclassmembers class ai.agentstudio.android.data.** {
    *** Companion;
}
-keepclassmembers class ai.agentstudio.android.util.** {
    *** Companion;
}
-keepclasseswithmembers class ai.agentstudio.android.data.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keepclasseswithmembers class ai.agentstudio.android.util.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep @kotlinx.serialization.Serializable class ** { *; }
-keepclassmembers class * {
    @kotlinx.serialization.SerialName <fields>;
}

# Preserve WorkManager CoroutineWorker constructor under R8 minification.
-keep class ai.agentstudio.android.service.ApprovalWatchdogWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
}

# OkHttp / Okio & Tink compile-only annotations not packaged at Android runtime
-dontwarn okhttp3.internal.platform.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn javax.annotation.**
-dontwarn org.codehaus.mojo.animal_sniffer.IgnoreJRERequirement
-dontwarn com.google.errorprone.annotations.**
