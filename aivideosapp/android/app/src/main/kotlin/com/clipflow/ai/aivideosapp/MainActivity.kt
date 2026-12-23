package com.clipflow.ai.aivideosapp

import android.content.ContentValues
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.Executors

class MainActivity : FlutterActivity() {
    private val channelName = "com.clipflow.ai/storage"
    private val ioExecutor = Executors.newCachedThreadPool()
    private val mainHandler = Handler(Looper.getMainLooper())

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, channelName).setMethodCallHandler { call, result ->
            when (call.method) {
                "saveToPublicDownloads" -> {
                    val sourcePath = call.argument<String>("sourcePath")
                    val fileName = call.argument<String>("fileName")
                    val mimeType = call.argument<String>("mimeType") ?: "video/mp4"
                    val subFolder = call.argument<String>("subFolder") ?: "ClipFlow_Videos"

                    if (sourcePath.isNullOrBlank() || fileName.isNullOrBlank()) {
                        result.error("INVALID_ARGS", "sourcePath and fileName are required", null)
                        return@setMethodCallHandler
                    }

                    ioExecutor.execute {
                        try {
                            val saved = saveFileToDeviceDownloads(File(sourcePath), fileName, mimeType, subFolder)
                            mainHandler.post { result.success(saved) }
                        } catch (e: Exception) {
                            mainHandler.post { result.error("SAVE_FAILED", e.message ?: "Save failed", null) }
                        }
                    }
                }
                "deleteMediaFile" -> {
                    val filePath = call.argument<String>("filePath")
                    val contentUriStr = call.argument<String>("contentUri")
                    ioExecutor.execute {
                        try {
                            if (!contentUriStr.isNullOrBlank()) {
                                applicationContext.contentResolver.delete(Uri.parse(contentUriStr), null, null)
                            } else if (!filePath.isNullOrBlank() && filePath.startsWith("content://")) {
                                applicationContext.contentResolver.delete(Uri.parse(filePath), null, null)
                            } else if (!filePath.isNullOrBlank()) {
                                File(filePath).delete()
                            }
                            mainHandler.post { result.success(true) }
                        } catch (_: Exception) {
                            mainHandler.post { result.success(false) }
                        }
                    }
                }
                "resolveShareableFile" -> {
                    val contentUriStr = call.argument<String>("contentUri")
                    val suggestedName = call.argument<String>("fileName") ?: "clipflow_video.mp4"
                    if (contentUriStr.isNullOrBlank()) {
                        result.error("INVALID_ARGS", "contentUri is required", null)
                        return@setMethodCallHandler
                    }
                    ioExecutor.execute {
                        try {
                            val uri = Uri.parse(contentUriStr)
                            val shareCacheDir = File(cacheDir, "share_tmp")
                            if (!shareCacheDir.exists()) shareCacheDir.mkdirs()
                            val outFile = File(shareCacheDir, suggestedName)
                            contentResolver.openInputStream(uri)?.use { input ->
                                FileOutputStream(outFile).use { output ->
                                    val buffer = ByteArray(262144)
                                    while (true) {
                                        val read = input.read(buffer)
                                        if (read == -1) break
                                        output.write(buffer, 0, read)
                                    }
                                    output.flush()
                                }
                            } ?: throw IllegalStateException("Could not open content URI stream")
                            mainHandler.post { result.success(outFile.absolutePath) }
                        } catch (e: Exception) {
                            mainHandler.post { result.error("RESOLVE_FAILED", e.message ?: "Failed", null) }
                        }
                    }
                }
                else -> result.notImplemented()
            }
        }
    }

    private fun copyAndDigest(srcFile: File, outStream: java.io.OutputStream): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(262144) // 256 KB native copy + SHA-256 pass (no second disk read needed)
        FileInputStream(srcFile).use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read == -1) break
                digest.update(buffer, 0, read)
                outStream.write(buffer, 0, read)
            }
            outStream.flush()
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun saveFileToDeviceDownloads(
        srcFile: File,
        fileName: String,
        mimeType: String,
        subFolder: String,
    ): Map<String, String?> {
        if (!srcFile.exists()) {
            throw IllegalStateException("Temp downloaded file missing: ${srcFile.absolutePath}")
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = applicationContext.contentResolver
            val relPath = "${Environment.DIRECTORY_DOWNLOADS}/$subFolder"
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
                put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                put(MediaStore.MediaColumns.RELATIVE_PATH, relPath)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }

            val itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("MediaStore.Downloads insert failed")

            try {
                val sha256Hex = resolver.openOutputStream(itemUri)?.use { out ->
                    copyAndDigest(srcFile, out)
                } ?: throw IllegalStateException("Could not open MediaStore output stream")

                val doneValues = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                }
                resolver.update(itemUri, doneValues, null, null)

                var resolvedPath: String? = null
                var actualName: String? = fileName
                resolver.query(
                    itemUri,
                    arrayOf(MediaStore.MediaColumns.DATA, MediaStore.MediaColumns.DISPLAY_NAME),
                    null,
                    null,
                    null,
                )?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val dataIdx = cursor.getColumnIndex(MediaStore.MediaColumns.DATA)
                        if (dataIdx >= 0) resolvedPath = cursor.getString(dataIdx)
                        val nameIdx = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                        if (nameIdx >= 0) actualName = cursor.getString(nameIdx) ?: fileName
                    }
                }

                if (!resolvedPath.isNullOrBlank()) {
                    MediaScannerConnection.scanFile(applicationContext, arrayOf(resolvedPath), arrayOf(mimeType), null)
                }

                srcFile.delete()
                val directReadable = !resolvedPath.isNullOrBlank() && File(resolvedPath!!).canRead()
                return mapOf(
                    "filePath" to (if (directReadable) resolvedPath else itemUri.toString()),
                    "contentUri" to itemUri.toString(),
                    "fileName" to actualName,
                    "sha256" to sha256Hex,
                    "displayFolder" to "Internal Storage / Download / $subFolder",
                )
            } catch (e: Exception) {
                resolver.delete(itemUri, null, null)
                throw e
            }
        } else {
            @Suppress("DEPRECATION")
            val downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
            val targetDir = File(downloadsDir, subFolder)
            if (!targetDir.exists()) targetDir.mkdirs()

            val destFile = File(targetDir, fileName)
            val sha256Hex = FileOutputStream(destFile).use { out ->
                copyAndDigest(srcFile, out)
            }
            srcFile.delete()
            MediaScannerConnection.scanFile(applicationContext, arrayOf(destFile.absolutePath), arrayOf(mimeType), null)
            return mapOf(
                "filePath" to destFile.absolutePath,
                "contentUri" to null,
                "fileName" to destFile.name,
                "sha256" to sha256Hex,
                "displayFolder" to "Internal Storage / Download / $subFolder",
            )
        }
    }
}
