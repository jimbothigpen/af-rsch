# Keep kotlinx.serialization & OkHttp classes
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class com.afrsch.android.data.**$$serializer { *; }
-keepclassmembers class com.afrsch.android.data.** {
    *** Companion;
}
