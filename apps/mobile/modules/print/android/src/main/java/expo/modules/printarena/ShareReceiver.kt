package expo.modules.printarena

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import android.provider.OpenableColumns
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

/**
 * Incoming shares: ACTION_SEND / ACTION_SEND_MULTIPLE landing on the app.
 *
 * Why this exists instead of a library: the share intent arrives as an
 * Activity intent, React Native's Linking never sees SEND actions, and the
 * expo-sharing module's incoming path reads EXTRA_STREAM only (missing
 * ClipData, swallowing copy failures, no size guards). Here every URI is
 * copied into the app's own cache with the grant the system gave us, in the
 * order the sender listed, and any failure becomes a visible, specific
 * message — never a silent drop and never a home-screen detour.
 *
 * The queue lives in a file so a cold-start share survives until the JS
 * bundle is up and asks for it.
 */
object ShareReceiver {

  const val MAX_FILE_BYTES = 512L * 1024 * 1024
  private const val QUEUE = "print-share-queue.json"
  private const val INCOMING_DIR = "printarena-incoming"
  /** Stamped on an intent once its payload is queued — cold and warm paths race. */
  private const val EXTRA_CONSUMED = "printarena.shareConsumed"

  /** One queued item: a copied file, a text share, or a visible failure. */
  data class Entry(
    val id: String,
    val kind: String,          // "file" | "text" | "error"
    val path: String? = null,
    val name: String? = null,
    val mime: String? = null,
    val size: Long? = null,
    val text: String? = null,
    val reason: String? = null,     // error kind: unsupported | unreadable | too-large | legacy
    val message: String? = null,    // error words for the screen
  ) {
    fun toJson(): JSONObject = JSONObject()
      .put("id", id)
      .put("kind", kind)
      .putOpt("path", path)
      .putOpt("name", name)
      .putOpt("mime", mime)
      .putOpt("size", size)
      .putOpt("text", text)
      .putOpt("reason", reason)
      .putOpt("message", message)

    companion object {
      fun from(json: JSONObject): Entry = Entry(
        id = json.optString("id"),
        kind = json.optString("kind"),
        path = json.optString("path").takeIf { it.isNotEmpty() },
        name = json.optString("name").takeIf { it.isNotEmpty() },
        mime = json.optString("mime").takeIf { it.isNotEmpty() },
        size = if (json.has("size") && !json.isNull("size")) json.optLong("size") else null,
        text = json.optString("text").takeIf { it.isNotEmpty() },
        reason = json.optString("reason").takeIf { it.isNotEmpty() },
        message = json.optString("message").takeIf { it.isNotEmpty() },
      )
    }
  }

  private val allowedMimePrefixes = listOf("image/", "text/")
  private val allowedMimeExact = setOf(
    "application/pdf",
    "application/octet-stream",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  )
  private val legacyMime = setOf(
    "application/msword" to "doc",
    "application/vnd.ms-excel" to "xls",
    "application/vnd.ms-powerpoint" to "ppt",
    "application/rtf" to "rtf",
  )
  private val extensionMime = mapOf(
    "pdf" to "application/pdf",
    "png" to "image/png",
    "jpg" to "image/jpeg",
    "jpeg" to "image/jpeg",
    "gif" to "image/gif",
    "webp" to "image/webp",
    "bmp" to "image/bmp",
    "txt" to "text/plain",
    "csv" to "text/csv",
    "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "doc" to "application/msword",
    "xls" to "application/vnd.ms-excel",
    "ppt" to "application/vnd.ms-powerpoint",
  )

  /**
   * Read a share intent and append its payload to the queue. Safe to call
   * more than once for the same intent — entries already queued for this
   * intent's data are skipped by URI.
   */
  fun intake(context: Context, intent: Intent?): Int {
    val action = intent?.action ?: return 0
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return 0
    if (intent.getBooleanExtra(EXTRA_CONSUMED, false)) return 0
    intent.putExtra(EXTRA_CONSUMED, true)

    val entries = ArrayList<Entry>()
    val seen = HashSet<String>()

    val streams = ArrayList<Uri>()
    intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)?.let { streams += it }
    if (streams.isEmpty()) {
      intent.clipData?.let { clip: ClipData ->
        for (index in 0 until clip.itemCount) {
          clip.getItemAt(index)?.uri?.let { streams += it }
        }
    }
    }

    for (uri in streams) {
      val key = uri.toString()
      if (key in seen) continue
      seen += key
      entries += copyUri(context, uri)
    }

    // A text share carries no stream; only queue it when nothing else came.
    if (entries.isEmpty()) {
      val text = intent.getStringExtra(Intent.EXTRA_TEXT)
        ?: intent.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString()
      if (!text.isNullOrBlank()) {
        entries += Entry(id = newId(), kind = "text", text = text, mime = "text/plain")
      }
    }

    if (entries.isNotEmpty()) appendQueue(context, entries)
    return entries.size
  }

  /** Drain the queue (files stay on disk; the caller owns them until done). */
  fun take(context: Context): List<Entry> {
    val file = File(context.filesDir, QUEUE)
    if (!file.exists()) return emptyList()
    return try {
      val array = JSONArray(file.readText())
      val entries = (0 until array.length()).map { Entry.from(array.getJSONObject(it)) }
      file.delete()
      entries
    } catch (_: Exception) {
      file.delete()
      emptyList()
    }
  }

  /** Drop queued items and their copied files. */
  fun clear(context: Context) {
    File(context.filesDir, QUEUE).delete()
    incomingDir(context).deleteRecursively()
  }

  private fun incomingDir(context: Context): File =
    File(context.cacheDir, INCOMING_DIR).apply { mkdirs() }

  private fun copyUri(context: Context, uri: Uri): Entry {
    val resolver = context.contentResolver
    val mime = resolver.getType(uri) ?: mimeFromName(displayName(context, uri))
    val name = displayName(context, uri)
    val extension = name.substringAfterLast('.', "").lowercase()

    val effectiveMime = when {
      mime != null && mime != "application/octet-stream" -> mime
      else -> extensionMime[extension] ?: mime ?: "application/octet-stream"
    }

    if (legacyMime.any { it.first.equals(effectiveMime, true) } ||
      extension in setOf("doc", "xls", "ppt", "rtf")
    ) {
      return Entry(
        id = newId(),
        kind = "error",
        name = name,
        mime = effectiveMime,
        reason = "legacy",
        message = "“$name” is an old Office format. Open it and save as DOCX, XLSX, PPTX or PDF, then share it again.",
      )
    }

    val supported = allowedMimePrefixes.any { effectiveMime.startsWith(it) } ||
      effectiveMime in allowedMimeExact
    if (!supported) {
      return Entry(
        id = newId(),
        kind = "error",
        name = name,
        mime = effectiveMime,
        reason = "unsupported",
        message = "“$name” ($effectiveMime) is not a format this app can print.",
      )
    }

    val declaredSize = querySize(context, uri)
    if (declaredSize != null && declaredSize > MAX_FILE_BYTES) {
      return Entry(
        id = newId(),
        kind = "error",
        name = name,
        mime = effectiveMime,
        reason = "too-large",
        message = "“$name” is ${megabytes(declaredSize)} MB — over the ${megabytes(MAX_FILE_BYTES)} MB limit for sharing into the app.",
      )
    }

    val target = File(incomingDir(context), "${newId()}-${sanitize(name)}")
    return try {
      val input = resolver.openInputStream(uri)
        ?: return Entry(id = newId(), kind = "error", name = name, mime = effectiveMime,
          reason = "unreadable", message = "“$name” could not be opened.")
      var copied = 0L
      input.use { source ->
        FileOutputStream(target).use { sink ->
          val buffer = ByteArray(64 * 1024)
          while (true) {
            val read = source.read(buffer)
            if (read < 0) break
            copied += read
            if (copied > MAX_FILE_BYTES) {
              sink.close()
              target.delete()
              return Entry(id = newId(), kind = "error", name = name, mime = effectiveMime,
                reason = "too-large",
                message = "“$name” passed ${megabytes(MAX_FILE_BYTES)} MB while sharing — it was not imported.")
            }
            sink.write(buffer, 0, read)
          }
        }
      }
      if (copied == 0L) {
        target.delete()
        return Entry(id = newId(), kind = "error", name = name, mime = effectiveMime,
          reason = "unreadable", message = "“$name” is empty.")
      }
      Entry(
        id = newId(),
        kind = "file",
        path = target.absolutePath,
        name = name,
        mime = effectiveMime,
        size = copied,
      )
    } catch (error: Exception) {
      target.delete()
      Entry(
        id = newId(),
        kind = "error",
        name = name,
        mime = effectiveMime,
        reason = "unreadable",
        message = "“$name” could not be read (${error.message ?: "unknown error"}).",
      )
    }
  }

  private fun displayName(context: Context, uri: Uri): String {
    var name: String? = null
    try {
      context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
        ?.use { cursor: Cursor ->
          if (cursor.moveToFirst()) {
            val column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (column >= 0) name = cursor.getString(column)
          }
        }
    } catch (_: Exception) {
      // fall through to the URI's own last segment
    }
    return name ?: uri.lastPathSegment ?: "shared file"
  }

  private fun querySize(context: Context, uri: Uri): Long? = try {
    context.contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)
      ?.use { cursor ->
        if (cursor.moveToFirst()) {
          val column = cursor.getColumnIndex(OpenableColumns.SIZE)
          if (column >= 0 && !cursor.isNull(column)) cursor.getLong(column) else null
        } else null
      }
  } catch (_: Exception) {
    null
  }

  private fun mimeFromName(name: String): String? {
    val extension = name.substringAfterLast('.', "").lowercase()
    return extensionMime[extension]
  }

  private fun sanitize(name: String): String =
    name.replace(Regex("[^A-Za-z0-9._-]"), "_").take(80).ifBlank { "shared" }

  private fun megabytes(bytes: Long): Long = bytes / (1024 * 1024)

  private fun newId(): String = System.nanoTime().toString(36) + "-" + (0..9999).random()

  private fun appendQueue(context: Context, entries: List<Entry>) {
    val file = File(context.filesDir, QUEUE)
    val existing = try {
      if (file.exists()) JSONArray(file.readText()) else JSONArray()
    } catch (_: Exception) {
      JSONArray()
    }
    for (entry in entries) existing.put(entry.toJson())
    file.writeText(existing.toString())
  }
}
