import java.util.Properties

plugins {
    id("com.android.application")
}

// 研究版与上游版可同时安装，使用单独的发布签名。
val research = providers.gradleProperty("smartRouterResearch").orNull == "true"
// 密钥库由 scripts/build-apk.mjs 首次构建时生成。
// 丢了它就无法覆盖安装升级，只能卸载重装。
val signing = Properties().apply {
    val f = rootProject.file(if (research) "../../../.cf-android-signing/keystore.properties" else "keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

android {
    namespace = "io.github.smartrouter.mobile"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.smartrouter.mobile"
        if (research) applicationIdSuffix = ".research"
        manifestPlaceholders["appLabel"] = if (research) "@string/app_name_research" else "@string/app_name"
        minSdk = 26
        // 34：不强制全面屏绘制，状态栏和导航栏由系统留出，界面不必处理系统栏遮挡
        targetSdk = 34
        versionCode = 28
        versionName = "2.11.0"
    }

    signingConfigs {
        if (signing.getProperty("storeFile") != null) {
            create("release") {
                storeFile = file(signing.getProperty("storeFile"))
                storePassword = signing.getProperty("storePassword")
                keyAlias = signing.getProperty("keyAlias")
                keyPassword = signing.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
