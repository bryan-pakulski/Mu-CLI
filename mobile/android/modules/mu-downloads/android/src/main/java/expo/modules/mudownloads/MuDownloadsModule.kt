package expo.modules.mudownloads

import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.Settings
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val APK_MIME = "application/vnd.android.package-archive"

class DownloadException(message: String) : CodedException(message)

/**
 * Finished downloads go into the phone's Downloads folder (Downloads/Mu) through MediaStore, so
 * they show in Files and stay after the app is removed. Opening one asks Android for the app that
 * handles its type; an APK goes to the system installer once installs from Mu are allowed.
 */
class MuDownloadsModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw DownloadException("The app isn't ready yet.")

  override fun definition() = ModuleDefinition {
    Name("MuDownloads")

    // Streams a file:// copy from the app cache into Downloads/Mu; returns its content:// URI.
    // MediaStore renames on a clash ("name (1).apk").
    AsyncFunction("saveToDownloads") { source: String, name: String, mimeType: String ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        throw DownloadException("Saving to Downloads needs Android 10 or newer.")
      }
      val resolver = context.contentResolver
      val values = ContentValues().apply {
        put(MediaStore.Downloads.DISPLAY_NAME, name)
        put(MediaStore.Downloads.MIME_TYPE, mimeType)
        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Mu")
        put(MediaStore.Downloads.IS_PENDING, 1)
      }
      val target = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: throw DownloadException("Android refused to create the file in Downloads.")
      try {
        val input = resolver.openInputStream(Uri.parse(source))
          ?: throw DownloadException("The downloaded copy is missing.")
        input.use { from ->
          val output = resolver.openOutputStream(target)
            ?: throw DownloadException("Android refused to write to Downloads.")
          output.use { to -> from.copyTo(to) }
        }
        values.clear()
        values.put(MediaStore.Downloads.IS_PENDING, 0)
        resolver.update(target, values, null, null)
      } catch (error: Exception) {
        resolver.delete(target, null, null)
        throw error
      }
      target.toString()
    }

    // "opened", "needs-install-permission" (Android's settings page for it was shown) or "no-app".
    AsyncFunction("open") { uri: String, mimeType: String ->
      val launcher = appContext.currentActivity ?: context
      if (mimeType == APK_MIME && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
        !context.packageManager.canRequestPackageInstalls()
      ) {
        val settings = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + context.packageName))
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        launcher.startActivity(settings)
        return@AsyncFunction "needs-install-permission"
      }
      val view = Intent(Intent.ACTION_VIEW)
        .setDataAndType(Uri.parse(uri), mimeType)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      try {
        launcher.startActivity(view)
        "opened"
      } catch (_: ActivityNotFoundException) {
        "no-app"
      }
    }
  }
}
