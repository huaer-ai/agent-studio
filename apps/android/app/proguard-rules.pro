-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class ai.agentstudio.android.data.**$$serializer { *; }
-keepclassmembers class ai.agentstudio.android.data.** {
    *** Companion;
}
-keepclasseswithmembers class ai.agentstudio.android.data.** {
    kotlinx.serialization.KSerializer serializer(...);
}
