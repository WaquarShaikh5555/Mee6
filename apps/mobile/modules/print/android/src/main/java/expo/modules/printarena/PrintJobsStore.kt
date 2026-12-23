package expo.modules.printarena

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

/**
 * What the app remembers: printers the person added or accepted (with the
 * last time they worked), which printer was chosen by default, and the log
 * of IPP jobs this app submitted — the Jobs screen reads it back instead of
 * pretending a submission was a success story.
 *
 * Plain SharedPreferences JSON: no database, no permission, cleared with the
 * app's own storage like everything else here.
 */
class PrintJobsStore(context: Context) {

  private val prefs: SharedPreferences =
    context.getSharedPreferences("printarena.printers", Context.MODE_PRIVATE)

  data class JobLogEntry(
    val id: String,          // "$uri#$jobId"
    val jobId: Int,
    val uri: String,
    val printerName: String?,
    val jobName: String,
    val state: String,
    val message: String,
    val updatedAt: Long,
  )

  /* ---------------------------------------------------------- printers --- */

  fun savedPrinters(): List<PrinterRef> = try {
    val array = JSONArray(prefs.getString(KEY_SAVED, "[]") ?: "[]")
    (0 until array.length()).mapNotNull { index ->
      val json = array.optJSONObject(index) ?: return@mapNotNull null
      val uri = json.optString("uri")
      if (uri.isEmpty()) return@mapNotNull null
      PrinterRef(
        name = json.optString("name").ifBlank { uri },
        uri = uri,
        host = json.optString("host"),
        port = json.optInt("port", 631),
        path = json.optString("path").ifBlank { IppClient.DEFAULT_PATH },
        tls = json.optBoolean("tls"),
        source = PrinterRef.SOURCE_SAVED,
        makeModel = json.optString("makeModel").takeIf { it.isNotEmpty() },
        extras = emptyMap(),
      )
    }
  } catch (_: Exception) {
    emptyList()
  }

  fun savePrinter(ref: PrinterRef, makeModel: String? = null) {
    val list = savedPrinters().filter { it.uri != ref.uri }.toMutableList()
    list.add(ref.copy(source = PrinterRef.SOURCE_SAVED, makeModel = makeModel ?: ref.makeModel))
    persist(list)
  }

  fun removePrinter(uri: String) {
    persist(savedPrinters().filter { it.uri != uri })
    if (defaultUri() == uri) prefs.edit().remove(KEY_DEFAULT).apply()
  }

  fun defaultUri(): String? = prefs.getString(KEY_DEFAULT, null)?.takeIf { it.isNotEmpty() }

  fun setDefault(uri: String?) {
    prefs.edit().putString(KEY_DEFAULT, uri ?: "").apply()
  }

  fun markUsed(uri: String) {
    prefs.edit().putLong("lastUsed.$uri", System.currentTimeMillis()).apply()
  }

  private fun persist(list: List<PrinterRef>) {
    val array = JSONArray()
    for (ref in list) {
      array.put(
        JSONObject()
          .put("name", ref.name)
          .put("uri", ref.uri)
          .put("host", ref.host)
          .put("port", ref.port)
          .put("path", ref.path)
          .put("tls", ref.tls)
          .putOpt("makeModel", ref.makeModel),
      )
    }
    prefs.edit().putString(KEY_SAVED, array.toString()).apply()
  }

  /* ---------------------------------------------------------- job log --- */

  fun jobLog(): List<JobLogEntry> = try {
    val array = JSONArray(prefs.getString(KEY_JOBS, "[]") ?: "[]")
    (0 until array.length()).mapNotNull { index ->
      val json = array.optJSONObject(index) ?: return@mapNotNull null
      JobLogEntry(
        id = json.optString("id"),
        jobId = json.optInt("jobId"),
        uri = json.optString("uri"),
        printerName = json.optString("printerName").takeIf { it.isNotEmpty() },
        jobName = json.optString("jobName"),
        state = json.optString("state"),
        message = json.optString("message"),
        updatedAt = json.optLong("updatedAt"),
      )
    }
  } catch (_: Exception) {
    emptyList()
  }

  fun recordJob(entry: JobLogEntry) {
    val rest = jobLog().filter { it.id != entry.id }
    val next = (listOf(entry) + rest).take(50)
    val array = JSONArray()
    for (job in next) {
      array.put(
        JSONObject()
          .put("id", job.id)
          .put("jobId", job.jobId)
          .put("uri", job.uri)
          .putOpt("printerName", job.printerName)
          .put("jobName", job.jobName)
          .put("state", job.state)
          .put("message", job.message)
          .put("updatedAt", job.updatedAt),
      )
    }
    prefs.edit().putString(KEY_JOBS, array.toString()).apply()
  }

  fun clearJobLog() {
    prefs.edit().remove(KEY_JOBS).apply()
  }

  companion object {
    private const val KEY_SAVED = "saved"
    private const val KEY_DEFAULT = "default"
    private const val KEY_JOBS = "jobs"
  }
}
