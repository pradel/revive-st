import type { ExpoConfig, ConfigContext } from "expo/config";
import {
  withAndroidManifest,
  withAppBuildGradle,
  withAppDelegate,
  withMainApplication,
  type ConfigPlugin,
} from "expo/config-plugins";

import pkg from "./package.json";
import { REDACTIONS } from "./src/lib/crash-report-scrub.ts";

// PostHog's config plugin uploads source maps and native debug symbols from
// every build, which fails without a PostHog key. So it's only added where
// the key is set: the EAS preview and production environments, and not the
// builds contributors make. `hog` uploads them, and a rebuild of the same
// code skips what PostHog already has instead of failing.
const crashSymbolsPlugins: NonNullable<ExpoConfig["plugins"]> = process.env
  .HOG_PERSONAL_API_KEY
  ? [
      [
        "posthog-react-native/expo",
        { uploadNativeSymbols: true, skipOnConflict: true },
      ],
    ]
  : [];

/**
 * expo-location's library manifest declares two location foreground services,
 * for background location the app never uses (it only reads location to scan
 * for Wi-Fi during setup). Removed so the Play Store doesn't ask for a
 * foreground service declaration.
 */
const withoutLocationServices: ConfigPlugin = (config) =>
  withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    manifest.$["xmlns:tools"] = "http://schemas.android.com/tools";
    const application = manifest.application?.[0];
    if (application) {
      application.service = [
        ...(application.service ?? []),
        ...[
          "expo.modules.location.services.LocationTaskService",
          "expo.modules.location.next.locationForegroundService.LocationForegroundService",
        ].map((name) => ({
          // oxlint-disable-next-line eslint/id-length -- xml2js's attributes key
          $: { "android:name": name, "tools:node": "remove" },
        })),
      ];
    }
    return mod;
  });

const COMPRESSED_PACKAGING_MARKER = "// Revive ST: compressed APK packaging";

/**
 * Stores the native libraries and the code compressed in the APK, which an
 * Android 11+ build otherwise stores uncompressed so the phone can map them
 * straight from the file. The GitHub APK (build profile `apk`) is downloaded
 * as is, so this makes it about 21 MB smaller; phones then extract the files
 * at install. Google Play compresses its downloads itself, so the store
 * build keeps the default.
 */
const withCompressedApkPackaging: ConfigPlugin = (config) =>
  withAppBuildGradle(config, (mod) => {
    if (!mod.modResults.contents.includes(COMPRESSED_PACKAGING_MARKER)) {
      mod.modResults.contents += `
${COMPRESSED_PACKAGING_MARKER}
android {
    packagingOptions {
        jniLibs { useLegacyPackaging true }
        dex { useLegacyPackaging true }
    }
}
`;
    }
    return mod;
  });

const NATIVE_SCRUB_MARKER = "Revive ST: native crash report scrub";

/** Inserts `code` before `anchor`, once; fails the build if `anchor` moved. */
function insertBefore(
  contents: string,
  anchor: string,
  code: string,
  file: string,
): string {
  if (!contents.includes(anchor)) {
    throw new Error(
      `${NATIVE_SCRUB_MARKER}: "${anchor}" is no longer in ${file}, so native crash reports wouldn't be scrubbed.`,
    );
  }
  return contents.replace(anchor, `${code}${anchor}`);
}

const ASCII_WORD = "[A-Za-z0-9_]";

/**
 * A JavaScript pattern's source for ICU (iOS) and Java (Android), which treat
 * any Unicode letter or digit as a word character or digit. JavaScript's `\b`
 * and `\d` (without the `u` flag) only see ASCII, so they're spelled out, with
 * case folding off: an id next to non-Latin text is redacted there too.
 */
function nativePattern(pattern: RegExp): string {
  return pattern.source
    .replaceAll(
      String.raw`\b`,
      `(?-i:(?<!${ASCII_WORD})(?=${ASCII_WORD})|(?<=${ASCII_WORD})(?!${ASCII_WORD}))`,
    )
    .replaceAll(String.raw`\d`, "(?-i:[0-9])");
}

/**
 * Native crash reports, captured by the PostHog iOS and Android SDKs, never
 * reach the JavaScript `before_send`. This adds a native `beforeSend` hook,
 * from `@posthog/react-native-plugin`, that redacts their messages with the
 * same patterns. It's added at launch, before React Native starts, so it also
 * sees the crash reported from the previous launch.
 */
const withNativeCrashReportScrub: ConfigPlugin = (config) => {
  const swiftRedactions = REDACTIONS.map(
    ([pattern, replacement]) =>
      `    (#"${nativePattern(pattern)}"#, ${pattern.ignoreCase ? "[.caseInsensitive]" : "[]"}, "${replacement}"),`,
  ).join("\n");
  const kotlinRedactions = REDACTIONS.map(
    ([pattern, replacement]) =>
      `  Regex("""${nativePattern(pattern)}"""${pattern.ignoreCase ? ", RegexOption.IGNORE_CASE" : ""}) to "${replacement}",`,
  ).join("\n");

  const withScrubbedIos = withAppDelegate(config, (mod) => {
    if (mod.modResults.contents.includes(NATIVE_SCRUB_MARKER)) {
      return mod;
    }
    const file = "AppDelegate.swift";
    let contents = insertBefore(
      mod.modResults.contents,
      "import React\n",
      "import posthog_react_native_plugin\n",
      file,
    );
    contents = insertBefore(
      contents,
      "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
      `    // ${NATIVE_SCRUB_MARKER}
    PosthogReactNativePlugin.addBeforeSend { event in
      guard event.event == "$exception",
            let exceptions = event.properties["$exception_list"] as? [[String: Any]]
      else { return event }
      event.properties["$exception_list"] = exceptions.map { exception in
        var exception = exception
        if let value = exception["value"] as? String {
          exception["value"] = redactCrashReport(value)
        }
        // A Swift runtime trap's message, also kept in the signal's metadata.
        if var mechanism = exception["mechanism"] as? [String: Any],
           var meta = mechanism["meta"] as? [String: Any],
           var signal = meta["signal"] as? [String: Any],
           let message = signal["crash_info_message"] as? String
        {
          signal["crash_info_message"] = redactCrashReport(message)
          meta["signal"] = signal
          mechanism["meta"] = meta
          exception["mechanism"] = mechanism
        }
        return exception
      }
      return event
    }

`,
      file,
    );
    mod.modResults.contents = `${contents}
// ${NATIVE_SCRUB_MARKER}: the patterns of \`src/lib/crash-report-scrub.ts\`.
private func redactCrashReport(_ text: String) -> String {
  let redactions: [(String, NSRegularExpression.Options, String)] = [
${swiftRedactions}
  ]
  return redactions.reduce(text) { text, redaction in
    guard let pattern = try? NSRegularExpression(pattern: redaction.0, options: redaction.1)
    else { return text }
    return pattern.stringByReplacingMatches(
      in: text,
      range: NSRange(text.startIndex..., in: text),
      withTemplate: NSRegularExpression.escapedTemplate(for: redaction.2)
    )
  }
}
`;
    return mod;
  });

  return withMainApplication(withScrubbedIos, (mod) => {
    if (mod.modResults.contents.includes(NATIVE_SCRUB_MARKER)) {
      return mod;
    }
    const file = "MainApplication.kt";
    let contents = insertBefore(
      mod.modResults.contents,
      "import expo.modules.ApplicationLifecycleDispatcher\n",
      "import com.posthogreactnativeplugin.PosthogReactNativePlugin\n",
      file,
    );
    contents = insertBefore(
      contents,
      "    loadReactNative(this)",
      `    // ${NATIVE_SCRUB_MARKER}
    PosthogReactNativePlugin.addBeforeSend { event ->
      val properties = event.properties
      val exceptions = properties?.get("\\$exception_list") as? List<*>
      if (event.event == "\\$exception" && properties != null && exceptions != null) {
        properties["\\$exception_list"] = exceptions.map { exception ->
          if (exception is Map<*, *>) {
            exception.mapValues { (key, value) ->
              if (key == "value" && value is String) redactCrashReport(value) else value
            }
          } else {
            exception
          }
        }
      }
      event
    }
`,
      file,
    );
    mod.modResults.contents = `${contents}
// ${NATIVE_SCRUB_MARKER}: the patterns of \`src/lib/crash-report-scrub.ts\`.
private val crashReportRedactions = listOf(
${kotlinRedactions}
)

private fun redactCrashReport(text: String): String =
  crashReportRedactions.fold(text) { redacted, (pattern, replacement) ->
    pattern.replace(redacted, Regex.escapeReplacement(replacement))
  }
`;
    return mod;
  });
};

export default ({ config }: ConfigContext): ExpoConfig => {
  const appConfig = withNativeCrashReportScrub(
    withoutLocationServices({
      ...config,
      name: "Revive ST",
      slug: "revive-st",
      owner: "incognito-labs",
      version: pkg.version,
      plugins: [...(config.plugins ?? []), ...crashSymbolsPlugins],
    }),
  );
  // EAS Build sets EAS_BUILD_PROFILE to the profile it builds. The GitHub
  // APK also says so in `extra`, so it looks for its own updates.
  return process.env.EAS_BUILD_PROFILE === "apk"
    ? withCompressedApkPackaging({
        ...appConfig,
        extra: { ...appConfig.extra, distribution: "github" },
      })
    : appConfig;
};
